import { execFile } from "node:child_process";
import { openPluginExecution } from "../../tui/src/plugin-execution.ts";
import { parseManualCommand } from "../../tui/src/manual-command.ts";
import { Runtime, type RuntimeOptions } from "../../runtime/src/index.ts";
import type { EndpointCapabilities } from "../../core/src/types.ts";
import { SessionWorkspace, type WorkspaceHandle } from "./session-workspace.ts";
import { backgroundWorkSettled } from "./session-monitor.ts";

type StartupFlags = {
  session?: string;
  continue?: boolean;
  new?: boolean;
  demo?: boolean;
  provider?: string;
  model?: string;
  "base-url"?: string;
};
/** Why /changes offers no rollback while a run is going. */
const CHANGES_LOCKED =
  "Read-only while this run is going · rollback is available after it.";

export async function nativeTui(
  options: Omit<RuntimeOptions, "approve">,
  values: StartupFlags,
  endpointCapabilities?: EndpointCapabilities,
) {
  let workspace: SessionWorkspace;
  let exiting = false;
  let removeWorkspaceInput = () => {};
  const { loadPermissionMode, permissionOptions } =
    await import("../../../packages/runtime/src/permissions.ts");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const permissionMode = await loadPermissionMode(
    options.home ?? join(homedir(), ".ogma"),
    options.cwd,
  );
  const { openInteractive } = await import("./interactive-startup.ts");
  // Start the storage worker before evaluating the TUI's synchronous module
  // graph, so schema initialization can progress while the main thread loads UI.
  const { SQLiteStore } =
    await import("../../../packages/storage/src/index.ts");
  const startupStore = await SQLiteStore.open(
    join(options.home ?? join(homedir(), ".ogma"), "sessions.sqlite"),
  );
  let runtime: Runtime;
  const opened = await openInteractive(
    import("../../../packages/tui/src/index.ts"),
    Runtime.open(
      {
        ...options,
        permissionMode,
        approve: async (r, signal) => {
          const id = runtime.approvalAuthority(r.sessionId);
          const handle = workspace.get(id) ?? (await workspace.open(id, false));
          if (exiting || signal.aborted) return false;
          return handle.view.approve(r, signal);
        },
        askUser: (questions, signal, executionSessionId, scope) =>
          localQuestions.ask(questions, signal, executionSessionId, scope),
      },
      startupStore,
    ).catch(async (error) => {
      await startupStore.close();
      throw error;
    }),
  );
  runtime = opened.runtime;
  const ui = opened.view;
  const { createTerminal, OgmaView } = ui;
  const tui = createTerminal();
  const { LocalQuestions } = await import("./local-questions.ts");
  const localQuestions = new LocalQuestions(
    runtime,
    () => workspace.current!.view,
  );
  const { loadTuiPreferences, saveTuiPreferences } =
    await import("../../../packages/tui/src/preferences.ts");
  let preferences = await loadTuiPreferences(runtime.options.home!);
  const { loadKeybindingsFile } =
    await import("../../../packages/tui/src/keybindings-file.ts");
  const keyNotice = await loadKeybindingsFile(runtime.options.home!);
  const { selectInitialSession } = await import("./startup.ts");
  let initialSession: Awaited<ReturnType<typeof runtime.session>>;
  try {
    initialSession = await selectInitialSession(
      runtime,
      {
        session: values.session,
        continue: values.continue,
        new: values.new,
        demo: values.demo,
        provider: values.provider,
        model: values.model,
        baseUrl: values["base-url"],
        endpointCapabilities,
      },
      preferences,
    );
  } catch (error) {
    await runtime.close();
    throw error;
  }
  const projectRuntimes = new Map([[options.cwd, runtime]]);
  const projectQuestions = new Map([[options.cwd, localQuestions]]);
  const pendingProjects = new Map<string, Promise<Runtime>>();
  /** Which runtime owns each open session, so exit and close never reopen one. */
  const handleRuntimes = new Map<string, Runtime>();
  const primary = runtime;
  /** Close another project's runtime once its last open session closes. */
  const releaseProject = async (id: string) => {
    const project = handleRuntimes.get(id);
    handleRuntimes.delete(id);
    if (!project || project === primary || exiting) return;
    if ([...handleRuntimes.values()].includes(project)) return;
    const cwd = project.options.cwd;
    const questions = projectQuestions.get(cwd);
    projectRuntimes.delete(cwd);
    projectQuestions.delete(cwd);
    questions?.close();
    await project.close(() => questions?.ready() ?? Promise.resolve());
  };
  const runtimeFor = async (id: string) => {
    const session = await runtime.store.session(id);
    if (!session) throw Error("Session not found");
    const existing = projectRuntimes.get(session.cwd);
    if (existing) return existing;
    let pending = pendingProjects.get(session.cwd);
    if (!pending) {
      pending = (async () => {
        let project: Runtime;
        project = await Runtime.open({
          ...options,
          cwd: session.cwd,
          permissionMode: await loadPermissionMode(
            runtime.options.home!,
            session.cwd,
          ),
          approve: async (request, signal) => {
            const handle =
              workspace.get(project.approvalAuthority(request.sessionId)) ??
              (await workspace.open(
                project.approvalAuthority(request.sessionId),
                false,
              ));
            return exiting || signal.aborted
              ? false
              : handle.view.approve(request, signal);
          },
          askUser: (questions, signal, sessionId, scope) =>
            projectQuestions
              .get(session.cwd)!
              .ask(questions, signal, sessionId, scope),
        });
        projectRuntimes.set(session.cwd, project);
        projectQuestions.set(
          session.cwd,
          new LocalQuestions(project, () => workspace.current!.view),
        );
        project.startJobs();
        return project;
      })();
      pendingProjects.set(session.cwd, pending);
      void pending
        .finally(() => pendingProjects.delete(session.cwd))
        .catch(() => {});
    }
    return pending;
  };
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    removeWorkspaceInput();
    // A project still opening must be closed with the others.
    await Promise.allSettled(pendingProjects.values());
    for (const questions of projectQuestions.values()) questions.close();
    for (const handle of workspace.values()) {
      const project = handleRuntimes.get(handle.id);
      if (project)
        (await project.agent(await project.session(handle.id))).cancel(true);
    }
    const { stopTerminal } = await import("./release-terminal.ts");
    await stopTerminal(tui);
    process.off("SIGTERM", exit);
    process.off("SIGHUP", exit);
    try {
      await workspace.dispose();
    } finally {
      await Promise.all(
        [...projectRuntimes].map(([cwd, project]) =>
          project.close(() => projectQuestions.get(cwd)!.ready()),
        ),
      );
    }
    console.log(
      `\nContinue: ${commandName()} · New session: ${commandName()} --new`,
    );
  };
  const exit = () => {
    void shutdown().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  workspace = new SessionWorkspace(
    createSession,
    (view) => {
      for (const questions of projectQuestions.values()) questions.invalidate();
      tui.setLayoutRoot(view.layout);
      tui.requestRender(true);
    },
    async (id) => {
      if (exiting) return;
      await runtime.store.rememberSession(id);
      if (!exiting) {
        const project = await runtimeFor(id);
        await projectQuestions.get(project.options.cwd)!.select(id);
      }
    },
  );
  const { matchesKey } = await import("../../tui/src/primitives.ts");
  removeWorkspaceInput = tui.addInputListener((data) => {
    if (workspace.switching && matchesKey(data, "ctrl+d")) {
      exit();
      return { consume: true };
    }
    return undefined;
  });
  async function createSession(id: string): Promise<WorkspaceHandle> {
    const runtime = await runtimeFor(id);
    handleRuntimes.set(id, runtime);
    const options = runtime.options;
    const localQuestions = projectQuestions.get(options.cwd)!;
    let view: import("../../tui/src/index.ts").OgmaView;
    let session = await runtime.session(id);
    let disposed = false;
    let agent = await runtime.agent(session);
    let promptWork: Promise<void> | undefined;
    const { DraftSaver } = await import("../../../packages/tui/src/drafts.ts");
    const draftSessionId = session.id;
    const drafts = new DraftSaver(
      (id, text) => runtime.store.saveDraft(id, text),
      (error) => view.setError(`Draft autosave failed: ${String(error)}`),
    );
    let historyPage = await runtime.store.messagePage(session.id, {
      limit: 20,
    });
    const history = async (
      direction: "older" | "newer" | "latest",
      anchor?: number,
    ) => {
      historyPage = await runtime.store.messagePage(session.id, {
        limit: 20,
        ...(direction === "older"
          ? { before: anchor ?? historyPage.items[0]?.seq }
          : direction === "newer"
            ? { after: anchor ?? historyPage.items.at(-1)?.seq }
            : {}),
      });
      return {
        messages: historyPage.items.map((i) => i.message),
        seqs: historyPage.items.map((i) => i.seq),
        hasOlder: historyPage.hasOlder,
        hasNewer: historyPage.hasNewer,
      };
    };
    let removeStatus = () => {};
    let gitBranch = "";
    const readGit = (args: string[]) =>
      new Promise<string>((resolve) =>
        execFile(
          "git",
          args,
          { cwd: options.cwd, timeout: 1000, maxBuffer: 32000 },
          (error, stdout) => resolve(error ? "" : stdout.trim()),
        ),
      );
    const updateStatus = () => {
      view.setPermissionLabel(
        permissionOptions.find(
          (option) => option.value === runtime.permissionMode,
        )!.label +
          (runtime.planning.get(session.id).active ? " · Plan read-only" : ""),
      );
      const preferences = agent.options.session.modelSelection?.settings ?? {};
      const usage = agent.usage;
      view.setStatus({
        cwd: options.cwd,
        branch: gitBranch,
        usage: { ...usage },
        contextWindow: agent.options.provider.contextWindow,
        reasoning: preferences.reasoning ?? "auto",
        speed: preferences.speed,
      });
    };
    const reviewCurrentPlan = async () => {
      while (!agent.busy) {
        await runtime.planning.load(session.id, true);
        const state = runtime.planning.get(session.id);
        if (!state.active || !state.plan) return;
        const { reviewPlan } =
          await import("../../../packages/tui/src/planning.ts");
        const result = await reviewPlan(view, state.plan);
        if (result.action === "keep") {
          view.notice("Plan kept read-only. Use /plan to review again.");
          return;
        }
        if (result.action === "revise") {
          await runtime.setPlanning(session, true);
          await agent.prompt(`Revise the plan: ${result.text}`);
          continue;
        }
        const approved = await runtime.approvePlan(session, result.id);
        updateStatus();
        const { planExecutionPrompt } =
          await import("../../../packages/runtime/src/planning.ts");
        view.notice(
          "Plan approved. Starting execution under the current permissions.",
        );
        await agent.prompt(planExecutionPrompt(approved));
        return;
      }
    };
    const executionReaders = new Set<AbortController>();
    let sessionTransitions = 0;
    const bind = async (next: typeof session) => {
      if (next.id !== session.id) {
        await workspace.open(next.id);
        return;
      }
      if (agent.busy) throw Error("Cancel the active run first");
      sessionTransitions++;
      for (const reader of executionReaders) reader.abort();
      try {
        // Fence slow /questions reads before any part of the visible session changes.
        if (view.active) localQuestions.invalidate();
        if (await runtime.store.session(draftSessionId))
          drafts.update(draftSessionId, view.canonicalDraft());
        await drafts.flush();
        session = next;
        await runtime.store.rememberSession(next.id);
        agent = await runtime.agent(next);
        view.bind(agent);
        view.setModel(
          agent.options.provider.id + "/" + agent.options.provider.model,
        );
        removeStatus();
        removeStatus = agent.subscribe((event) => {
          if (event.type === "run.end") updateStatus();
        });
        updateStatus();
        const page = await history("latest");
        view.showMessages(page.messages, page);
        await drafts.flush();
        if (view.active) await localQuestions.select(next.id);
      } finally {
        sessionTransitions--;
      }
    };
    const applyPreferences = async (next: typeof preferences) => {
      preferences = await saveTuiPreferences(runtime.options.home!, next);
      for (const handle of workspace.values())
        handle.view.setPreferences(preferences);
      if (!agent.busy) {
        historyPage = await runtime.store.messagePage(session.id, {
          limit: 20,
          ...(historyPage.hasNewer && historyPage.items.length
            ? { before: historyPage.items.at(-1)!.seq + 1 }
            : {}),
        });
        view.showMessages(
          historyPage.items.map((i) => i.message),
          historyPage,
        );
      }
      updateStatus();
    };
    const { promptCompletions, expandPromptCommand } =
      await import("./prompt-commands.ts");
    const prompts = await promptCompletions(options.home, options.cwd);
    const { commandNames } = await import("../../tui/src/commands.ts");
    const nativeCommands = new Set(commandNames("native"));
    view = new OgmaView(tui, {
      active: false,
      cwd: options.cwd,
      model: `${agent.options.provider.id}/${agent.options.provider.model}`,
      onPreferences: (patch) => applyPreferences({ ...preferences, ...patch }),
      onDraftChange: (text) => drafts.update(draftSessionId, text),
      previewAttachment: async (path, signal) => {
        const { previewWithApproval } = await import("./composer-commands.ts");
        return previewWithApproval(
          view,
          { cwd: options.cwd, sessionId: session.id, model: "the model" },
          path,
          signal,
        );
      },
      commandMode: "native",
      // Skills, templates and plugins can change after /resources reload.
      isCommand: (name) =>
        nativeCommands.has(name) ||
        runtime.resources.skills.some((s) => "skill:" + s.name === name) ||
        runtime.plugins.commands.has(name) ||
        runtime.plugins.views.has(name) ||
        expandPromptCommand(options.home, options.cwd, name, "").then(
          (text) => text !== undefined,
        ),
      commands: [
        ...prompts.commands,
        ...runtime.resources.skills.map((skill) => ({
          name: "skill:" + skill.name,
          description: skill.description.slice(0, 120),
        })),
        ...[...runtime.plugins.commands.keys()].map((name) => ({
          name,
          description: "Plugin command",
        })),
        ...[...runtime.plugins.views.keys()]
          .filter((name) => !runtime.plugins.commands.has(name))
          .map((name) => ({ name, description: "Plugin view" })),
      ],
      preparePrompt: (text, signal) =>
        text.startsWith("!")
          ? Promise.resolve({ text })
          : runtime.preparePrompt(session, text, signal),
      onPrompt: async (text, images, files) => {
        const queued = agent.busy;
        await drafts.flush();
        if (text.startsWith("!")) {
          await agent.executeTool("shell", parseManualCommand(text), text);
          return;
        }
        const { completion: work } = await agent.enqueuePrompt(
          text,
          images,
          undefined,
          files,
        );
        promptWork = work;
        const pending = agent.pendingPrompts().length;
        if (queued && pending)
          view.notice(
            `Message queued · ${pending} pending. Open Activity to manage.`,
          );
        try {
          await work;
        } catch {
          // The prompt is already in the session. Its failure or cancellation
          // is shown by run events; it is not a failed send to restore.
          return;
        } finally {
          if (promptWork === work) promptWork = undefined;
        }
        if (!exiting && !disposed) await reviewCurrentPlan();
      },
      onExit: exit,
      exitConfirmation: () => {
        const running = workspace
          .values()
          .filter((handle) => handle.view.isBusy).length;
        return running
          ? `Exiting stops ${running} running task${running === 1 ? "" : "s"}`
          : undefined;
      },
      onSelectSession: async (id) => {
        await workspace.open(id);
      },
      onStateChange: () => workspace?.refresh(),
      onSteer: async (text, expectedRunId) => {
        if (!expectedRunId)
          throw Error("No active run to intervene in; draft retained");
        await drafts.flush();
        return agent.steer(text, undefined, expectedRunId);
      },
      onCancelRun: (runId) => agent.cancelRun(runId),
      onHistory: history,
      onCommand: async (text) => {
        const { parseCommand } =
          await import("../../../packages/tui/src/commands.ts");
        const { name: command, arg } = parseCommand(text);
        const reviewChanges = async (
          filter: import("../../../packages/runtime/src/change-review.ts").ReviewFilter = {},
        ) => {
          const { openChangeReview } =
            await import("../../../packages/tui/src/change-review.ts");
          let reviewRows: import("../../../packages/runtime/src/change-review.ts").ReviewEntry[] =
            [];
          let warnings: string[] = [];
          await openChangeReview(view, {
            cwd: session.cwd,
            list: async () => {
              const page = await runtime.review.list(session.id, filter);
              reviewRows = page.items;
              warnings = page.warnings;
              return reviewRows;
            },
            warnings: () => warnings,
            detail: (id) => {
              const row = reviewRows.find((row) => row.id === id);
              if (!row) throw Error("Change not found; refresh the list");
              return runtime.review.detail(session.id, row);
            },
            rollback: (id, signal) =>
              runtime.rollbackChange(session, id, signal),
            redo: (id, signal) => runtime.redoChange(session, id, signal),
            locked: () => (agent.busy ? CHANGES_LOCKED : undefined),
          });
        };
        const applyActiveModel = async (
          settings: import("../../../packages/core/src/types.ts").ModelSettings,
        ) => {
          await bind(
            await runtime.setModel(
              session,
              agent.options.provider.id,
              agent.options.provider.model,
              settings,
            ),
          );
        };
        const configureSettings = async () => {
          const { openGeneralSettings } =
            await import("../../../packages/tui/src/general-settings.ts");
          await openGeneralSettings(view, preferences, applyPreferences);
        };
        const configureControl = async (
          field: "context-window" | "thinking" | "speed",
        ) => {
          if (agent.busy)
            throw Error(
              "Finish or cancel the run before changing model settings.",
            );
          const { openModelControl } =
            await import("../../../packages/tui/src/model-settings.ts");
          const active = agent.options.session.modelSelection!;
          const defaults =
            (await runtime.providerCatalog().readDefault()) ??
            runtime.defaultSelection();
          await openModelControl(
            view,
            runtime.providerCatalog(),
            field,
            active,
            defaults,
            applyActiveModel,
            (next) => runtime.saveDefaultSelection(next),
            arg,
          );
        };
        const configureModelSettings = async () => {
          if (agent.busy)
            throw Error(
              "Finish or cancel the run before changing model settings.",
            );
          const { openModelSettings } =
            await import("../../../packages/tui/src/model-settings.ts");
          await openModelSettings(
            view,
            runtime.providerCatalog(),
            async () => ({
              active: agent.options.session.modelSelection!,
              defaults:
                (await runtime.providerCatalog().readDefault()) ??
                runtime.defaultSelection(),
            }),
            applyActiveModel,
            (next) => runtime.saveDefaultSelection(next),
          );
        };
        switch (command) {
          case "questions": {
            await localQuestions.open();
            return;
          }
          case "search": {
            const { openMessageSearch } =
              await import("../../../packages/tui/src/message-search.ts");
            const { libraryRequest } = await import("./rpc-library.ts");
            const id = session.id;
            await openMessageSearch(
              view,
              arg,
              (query, before) =>
                runtime.store.searchMessages(id, query, before),
              async (request) =>
                (await libraryRequest(
                  runtime,
                  "messages.content",
                  request,
                  () => runtime.session(id),
                )) as import("../../../packages/tui/src/message-search.ts").SearchContent,
            );
            return;
          }
          case "plan": {
            if (arg.trim() === "progress") {
              const id = session.id;
              const { browsePlanProgress } =
                await import("../../../packages/tui/src/planning.ts");
              await browsePlanProgress(
                view,
                async () => {
                  await runtime.planning.load(id, true);
                  return runtime.planProgress(id);
                },
                {
                  changes: (planId, step) => reviewChanges({ planId, step }),
                  tool: async (planId, tool, offset, limit) => {
                    if (!(await runtime.review.owners(id)).has(tool.sessionId))
                      throw Error("Task tree changed");
                    return runtime.store.planEvidenceContent(
                      tool.sessionId,
                      id,
                      planId,
                      tool.seq,
                      offset,
                      limit,
                    );
                  },
                },
              );
              return;
            }
            if (arg.trim() === "history") {
              const id = session.id;
              const { browsePlanHistory } =
                await import("../../../packages/tui/src/planning.ts");
              await browsePlanHistory(view, {
                list: async (before) => {
                  await runtime.planning.load(id, true);
                  return runtime.planning.history(id, before);
                },
                detail: (version) => runtime.planning.version(id, version),
              });
              return;
            }
            if (agent.busy)
              throw Error(
                "Finish or cancel the current run and queued messages before opening Plan mode",
              );
            await runtime.planning.load(session.id, true);
            if (arg.trim() === "cancel") {
              const { confirmLeavePlan } =
                await import("../../../packages/tui/src/planning.ts");
              await confirmLeavePlan(view, async () => {
                await runtime.setPlanning(session, false);
                updateStatus();
                view.notice("Plan cancelled; no execution started.");
              });
              return;
            }
            if (!runtime.planning.get(session.id).active)
              await runtime.setPlanning(session, true);
            updateStatus();
            view.notice(
              "Plan mode · read-only. Describe the task; use /plan to review, /plan cancel to leave.",
            );
            if (arg.trim()) await agent.prompt(arg);
            await reviewCurrentPlan();
            return;
          }
          case "tasks": {
            if (sessionTransitions)
              throw Error(
                "Session is changing; reopen the execution reader when it finishes.",
              );
            // Register before dynamic imports: a concurrent bind must invalidate
            // both an open panel and a reader that has not opened its panel yet.
            const reader = new AbortController();
            executionReaders.add(reader);
            try {
              const history = /^history(?:\s+(.+))?$/u.exec(arg.trim());
              if (history) {
                const { browseExecutionHistory } =
                  await import("../../../packages/tui/src/execution-history.ts");
                const id = session.id;
                await browseExecutionHistory(
                  view,
                  {
                    list: (cursor) => runtime.executionHistoryPage(id, cursor),
                    detail: (runId, snapshot) =>
                      runtime.executionHistoryDetail(id, runId, snapshot),
                  },
                  history[1],
                  reader.signal,
                );
                return;
              }
              const { openExecutionControl } =
                await import("../../../packages/tui/src/execution-control.ts");
              await openExecutionControl(
                view,
                {
                  agent,
                  runtime,
                  session: session.id,
                },
                reader.signal,
              );
              return;
            } finally {
              executionReaders.delete(reader);
            }
          }
          case "changes": {
            // run.end reaches the view before lease release and queue cleanup.
            if (
              agent.busy &&
              agent.snapshot().runStatus !== "running" &&
              promptWork
            )
              await promptWork;
            // While running, the review is read-only; rollback waits.
            await reviewChanges();
            return;
          }
          case "permissions": {
            if (agent.busy)
              throw Error(
                "Finish or cancel the run before changing permissions.",
              );
            const { openPermissions } =
              await import("../../../packages/tui/src/permissions.ts");
            const { permissionModeSchema, permissionOptions } =
              await import("../../../packages/runtime/src/permissions.ts");
            const apply = async (
              mode: import("../../../packages/runtime/src/permissions.ts").PermissionMode,
            ) => {
              await runtime.setPermissionMode(mode);
              updateStatus();
              for (const handle of workspace.values())
                handle.view.setPermissionLabel(
                  permissionOptions.find((option) => option.value === mode)!
                    .label +
                    (runtime.planning.get(handle.id).active
                      ? " · Plan read-only"
                      : ""),
                );
              view.notice(
                `Permissions: ${permissionOptions.find((option) => option.value === mode)!.label} · saved for this workspace.`,
              );
            };
            if (arg) await apply(permissionModeSchema.parse(arg));
            else
              await openPermissions(view, runtime.permissionMode, apply, {
                list: async () => runtime.sessionGrants(session.id),
                revoke: async (key) => {
                  runtime.revokeSessionGrants(session.id, key);
                },
              });
            return;
          }
          case "settings":
            // Display preferences do not touch the run, so they stay open.
            if (arg)
              throw Error(
                "Use /context-window [default], /thinking [default], or /speed [default] for model settings.",
              );
            await configureSettings();
            return;
          case "context":
            if (arg)
              throw Error("Use /context-window to change the window size");
            await view.showContextUsage(await agent.contextUsage());
            return;
          case "context-window":
          case "thinking":
          case "speed":
            await configureControl(command);
            return;
          case "storage": {
            const { storageCommand } =
              await import("../../../packages/tui/src/storage.ts");
            const id = session.id;
            return storageCommand(arg, {
              preview: () => runtime.previewCleanup(id),
              clean: (token) => runtime.cleanupStorage(id, token),
            });
          }
          case "market": {
            const { marketCommand } =
              await import("../../../packages/tui/src/resources.ts");
            return marketCommand(arg, (request) => runtime.market(request));
          }
          case "resources": {
            const { resourceCommand } =
              await import("../../../packages/tui/src/resources.ts");
            const result = await resourceCommand(arg, {
              reload: () => runtime.reloadResources(),
              install: (request) => runtime.installResource(request),
            });
            return (
              result ??
              `Skills (${runtime.resources.skills.length}):\n${runtime.resources.skills.map((s) => s.name + " · " + s.path).join("\n")}\n\nInstructions:\n${runtime.resources.instructions.join("\n") || "None"}\n\n/resources reload · Refresh skills and instructions\n/resources install skill|plugin PATH --trusted · Register a local source in place; plugins require host restart`
            );
          }
          case "status": {
            const { sandboxStatus, resolveSandboxPolicy } =
              await import("../../tools/src/sandbox-policy.ts");
            return `Model (active): ${agent.options.provider.id}/${agent.options.provider.model}\nContext budget: ${agent.options.provider.contextWindow}\nReasoning: ${agent.options.session.modelSelection?.settings.reasoning ?? "auto"}\nSpeed: ${agent.options.session.modelSelection?.settings.speed ?? "default"}\nPermissions: ${runtime.permissionMode}\nSession: ${session.id}\nWorkspace: ${session.cwd}\nSkills: ${runtime.resources.skills.length}\nInput/output: ${agent.usage.input}/${agent.usage.output}\nEstimated API cost: $${agent.usage.cost.toFixed(4)}\nAgent budget: $${agent.budget.maxCost}; ${agent.budget.modelCallsLeft} model calls remain (this Agent only).\nFallback models: ${runtime.fallbackModels.join(", ") || "none"}\nSandbox: ${sandboxStatus(runtime.sandboxPolicy ?? resolveSandboxPolicy({}, { ogmaHome: runtime.options.home! }))}\n${await runtime.spend.describe().catch(() => "Spend ledger unavailable")}`;
          }
          case "quit":
          case "exit":
            exit();
            return;
          case "paste-image": {
            const target = session.id;
            const { pasteClipboardImage } =
              await import("./composer-commands.ts");
            const result = await pasteClipboardImage(
              view,
              () => !exiting && session.id === target,
            );
            return exiting ? undefined : result;
          }
          case "attach": {
            const { attachPath } = await import("./composer-commands.ts");
            return attachPath(view, arg);
          }
          case "help": {
            const { commandHelp } =
              await import("../../../packages/tui/src/commands.ts");
            return commandHelp("native");
          }
          case "close":
            await workspace.close(session.id);
            return;
          case "new":
            workspace.assertCapacity();
            await bind(await runtime.session());
            return;
          case "worktree": {
            const { worktreeCommand } =
              await import("../../../packages/runtime/src/worktree.ts");
            return await worktreeCommand(session.cwd, arg);
          }
          case "rename":
            if (!arg.trim()) throw Error("Use /rename TITLE");
            session = await runtime.renameSession(session.id, arg);
            return "Session renamed.";
          case "export":
            return `Exported: ${await runtime.exportSession(session.id, preferences.showThinking)}\nIf an .assets folder is present beside the Markdown, copy it together with the file.`;
          case "resume":
          case "delete":
          case "sessions": {
            let replacementPrepared = false;
            const { sessionCommand } =
              await import("../../../packages/tui/src/sessions.ts");
            await sessionCommand(view, command, arg, {
              current: () => session.id,
              listAll: (offset, limit, query) =>
                runtime.store.sessions(offset, limit, undefined, query),
              list: (offset, limit, query) =>
                runtime.store.sessions(
                  offset,
                  limit,
                  runtime.options.cwd,
                  query,
                ),
              flush: () => drafts.flush(),
              open: async (id) => {
                await workspace.open(id);
              },
              create: async () => {
                if (!replacementPrepared) await bind(await runtime.session());
              },
              remove: async (id) => {
                if (workspace.current?.id === id) {
                  const replacement = workspace
                    .values()
                    .find((handle) => handle.id !== id);
                  await workspace.open(
                    replacement?.id ?? (await runtime.session()).id,
                  );
                  replacementPrepared = true;
                }
                const result = await (await runtimeFor(id)).deleteSession(id);
                await workspace.forget(id);
                return result.cleanupError;
              },
              rename: async (id, title) => {
                const next = await (
                  await runtimeFor(id)
                ).renameSession(id, title);
                if (id === session.id) session = next;
              },
            });
            return;
          }
          case "init":
          case "review": {
            const { initPrompt, reviewPrompt, checkGitRef } =
              await import("../../../packages/tui/src/work-prompts.ts");
            const base = arg.trim();
            if (command === "init" && base) throw Error("Use /init");
            await agent.prompt(
              command === "init"
                ? initPrompt()
                : reviewPrompt(base ? checkGitRef(base) : undefined),
            );
            return;
          }
          case "compact":
            await bind(
              await runtime.compact(session, undefined, { focus: arg }),
            );
            return;
          case "fork": {
            const { chooseForkPoint, parseForkArgument } =
              await import("../../../packages/tui/src/fork-picker.ts");
            const choice =
              parseForkArgument(arg) === "all"
                ? {}
                : await chooseForkPoint(
                    view,
                    await runtime.forkPoints(session),
                  );
            if (!choice) return;
            if (agent.busy) throw Error("Cancel the active run first");
            const next = await runtime.fork(session, choice.beforeSeq);
            // The message the branch starts before goes back in its composer.
            // The full text comes from storage: the picker shows a preview.
            if (choice.beforeSeq !== undefined) {
              const page = await runtime.store.messagePage(session.id, {
                after: choice.beforeSeq - 1,
                limit: 1,
              });
              const retry = page.items[0]?.message.text ?? choice.retry ?? "";
              await runtime.store.saveDraft(next.id, retry);
            }
            await bind(next);
            return;
          }
          case "steer":
            await agent.steer(arg);
            return "Instructions queued for the next model turn.";
          case "login":
          case "logout":
          case "model": {
            if (!arg || command !== "model") {
              const { openModelPicker } =
                await import("../../../packages/tui/src/model-picker.ts");
              await openModelPicker(
                view,
                runtime.providerCatalog(),
                async (provider, model, makeDefault) => {
                  const updated = await runtime.setModel(
                    session,
                    provider,
                    model,
                  );
                  await bind(updated);
                  if (makeDefault)
                    await runtime.saveDefaultSelection(updated.modelSelection!);
                },
                {
                  mode: command === "model" ? "models" : command,
                  ...(arg && command !== "model"
                    ? { provider: arg.trim() }
                    : {}),
                  current: session.modelSelection,
                  ownerLabel: "Local Keychain · Ogma",
                  switchBlockedReason: () =>
                    agent.busy
                      ? "Finish or cancel this session's run before switching models."
                      : undefined,
                  credentialChangeBlockedReason: (provider) =>
                    workspace
                      .values()
                      .some(
                        (handle) =>
                          handle.provider?.() === provider &&
                          handle.view.isBusy,
                      )
                      ? "A monitored session is using this provider. Finish or cancel its run before changing credentials."
                      : undefined,
                  affectedSessions: (provider) =>
                    workspace
                      .values()
                      .filter((handle) => handle.provider?.() === provider)
                      .map((handle) => handle.title()),
                  onCredentialsChanged: () => {
                    runtime.reloadProviderCatalog();
                    for (const handle of workspace.values())
                      handle.view.refreshWorkspace("Context");
                  },
                },
                configureModelSettings,
              );
              return;
            }

            const slash = arg.indexOf("/");
            if (slash < 1) throw Error("Use /model provider/model");
            const updated = await runtime.setModel(
              session,
              arg.slice(0, slash),
              arg.slice(slash + 1),
            );
            await bind(updated);
            // Typing a model applies it here only, like Enter in /model.
            return `Active model for this session: ${arg} · Ctrl+S in /model also saves it as the default`;
          }
          default:
            {
              const templated = command?.includes(":")
                ? undefined
                : await expandPromptCommand(
                    options.home,
                    options.cwd,
                    command!,
                    arg,
                  );
              if (templated !== undefined) {
                await agent.prompt(templated);
                return;
              }
            }
            if (command?.startsWith("skill:")) {
              const skill = runtime.resources.skills.find(
                (skill) => skill.name === command.slice(6),
              );
              if (!skill)
                throw Error(
                  "Skill not found. Use /resources to list loaded skills.",
                );
              await agent.prompt(
                `Use the ${skill.name} skill. Read ${JSON.stringify(skill.path)} before working.\n\n${arg || "Apply the skill to the current task."}`,
              );
              return;
            }
            await runtime.planning.load(session.id, true);
            if (runtime.planning.get(session.id).active)
              throw Error(
                "Plugin commands and views are unavailable in read-only Plan mode",
              );
            if (command === "plugin-stop") {
              runtime.pluginRuns.cancel(session.id, arg.trim());
              return "Plugin cancellation requested; wait for execution to settle.";
            }
            if (
              runtime.plugins.commands.has(command!) ||
              runtime.plugins.views.has(command!)
            ) {
              return openPluginExecution(
                view,
                command!,
                (invocationId) =>
                  runtime.invokePlugin(
                    session,
                    command!,
                    runtime.plugins.commands.has(command!) ? "command" : "view",
                    arg,
                    { invocationId },
                  ),
                async (invocationId) =>
                  runtime.pluginRuns.cancel(session.id, invocationId),
              );
            }
            throw Error(`Unknown command: /${command}`);
        }
      },
    });
    view.warmWhenIdle();
    removeStatus = agent.subscribe((event) => {
      if (event.type === "run.end") updateStatus();
    });
    updateStatus();
    const refreshGitStatus = () => {
      if (exiting || disposed || runtime.planning.get(session.id).active)
        return;
      void Promise.all([
        readGit(["symbolic-ref", "--quiet", "--short", "HEAD"]),
        readGit([
          "-c",
          "core.fsmonitor=false",
          "--no-optional-locks",
          "status",
          "--porcelain",
          "-uno",
        ]),
      ]).then(([branch, dirty]) => {
        if (exiting || disposed) return;
        gitBranch = branch + (dirty ? "*" : "");
        updateStatus();
      });
    };
    view.setActive(false);
    view.setPreferences(preferences);
    view.bind(agent);
    view.showMessages(
      historyPage.items.map((i) => i.message),
      historyPage,
    );
    view.editor.setText(await runtime.store.draft(session.id));
    for (const item of historyPage.items)
      if (item.message.role === "user")
        view.editor.addToHistory(item.message.text);
    setImmediate(refreshGitStatus);
    view.startTheme();
    void import("./workbench-sources.ts")
      .then(({ nativeWorkspaceSources }) => {
        if (!exiting && !disposed)
          view.setWorkspaceSources(
            nativeWorkspaceSources(
              view,
              runtime,
              () => session,
              () => agent,
            ),
          );
      })
      .catch((error) => {
        if (!exiting && !disposed) view.setError(String(error));
      });
    const removeWorkspaceEvents = agent.subscribe((event) => {
      if (
        event.type === "message" &&
        (event.data.message as { role?: string }).role === "user" &&
        session.title === "New session"
      )
        session.title = String(
          (event.data.message as { text?: string }).text ?? "",
        ).slice(0, 80);
      workspace.refresh(session.id);
    });
    return {
      id: session.id,
      view,
      title: () => session.title,
      provider: () => session.modelSelection?.provider,
      state: () =>
        view.attentionCount
          ? "Waiting for approval"
          : agent.snapshot().runStatus === "running"
            ? "Working"
            : agent.snapshot().runStatus === "failed"
              ? "Failed"
              : agent.snapshot().runStatus === "cancelled"
                ? "Stopped"
                : "Ready",
      canClose: () =>
        !agent.busy &&
        !view.attentionCount &&
        backgroundWorkSettled(
          runtime.terminals.list(session.id),
          runtime.childTasks(session.id),
        ),
      flush: async () => {
        drafts.update(draftSessionId, view.canonicalDraft());
        await drafts.flush();
      },
      canReclaim: () => !agent.busy && !view.attentionCount,
      reload: async () => {
        const page = await history("latest");
        if (!disposed) view.showMessages(page.messages, page);
      },
      close: async () => {
        disposed = true;
        removeWorkspaceEvents();
        removeStatus();
        for (const reader of executionReaders) reader.abort();
        view.dispose();
        await releaseProject(session.id);
      },
    };
  }
  try {
    await workspace.open(initialSession.id);
    if (exiting) return;
    const { ripgrepNotice } = await import("./requirements.ts");
    const missing = await ripgrepNotice();
    if (missing) workspace.current?.view.notice(missing);
    const { promptCompletions } = await import("./prompt-commands.ts");
    const { notice } = await promptCompletions(options.home, options.cwd);
    if (notice) workspace.current?.view.notice(notice);
    if (keyNotice) workspace.current?.view.notice(keyNotice);
    process.once("SIGTERM", exit);
    process.once("SIGHUP", exit);
    runtime.startJobs();
    tui.start();
    for (const handle of workspace.values()) handle.view.startTheme();
    tui.requestRender(true);
  } catch (error) {
    if (!exiting) {
      await shutdown();
      throw error;
    }
  }
}

/** How the user started Ogma, for the exit hint: `pnpm start`, `og` or `ogma`. */
function commandName() {
  const script = process.env.npm_lifecycle_event;
  if (script === "start" || script === "dev") return `pnpm ${script}`;
  const name = (process.argv[1] ?? "")
    .split("/")
    .pop()
    ?.replace(/\.m?js$/, "");
  return name === "og" ? "og" : "ogma";
}
