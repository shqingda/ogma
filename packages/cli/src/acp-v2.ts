// ACP v2 (`schema-v2.0.0-beta.6`, through the official SDK's experimental v2
// entry point). The protocol router in acp-serve.ts selects it for clients
// that request version 2 or later.
//
// Differences from v1 that shape this file:
// - `session/prompt` answers once the user message is inserted, with its
//   `messageId`; the turn's progress and end are `state_update` snapshots.
//   Ogma inserts a prompt when its run starts, so a prompt queued behind a
//   running one is "held" and its response waits.
// - Messages, tool calls and terminals are upserts keyed by ID.
// - `session/resume` replays the stored history and ends it with
//   `replay_complete`.
// - Subagents are child sessions announced with `subagent_update`.
// Ogma-specific operations are `_ogma/*` extension methods (acp-v2-ogma.ts).
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import metadata from "../../../package.json" with { type: "json" };
import {
  Runtime,
  type RuntimeOptions,
} from "../../../packages/runtime/src/index.ts";
import {
  COMMAND_TOOLS,
  type ApprovalAnswer,
  type ModelSelection,
  type PermissionRequest,
  type Session,
} from "../../../packages/core/src/types.ts";
import { permissionOptions } from "../../../packages/runtime/src/permissions.ts";
import {
  checkGitRef,
  initPrompt,
  reviewPrompt,
} from "../../tui/src/work-prompts.ts";
import { errorMessage } from "../../core/src/util.ts";
import { promptInput } from "./acp.ts";
import { SessionView, type ViewContext } from "./acp-v2-session.ts";
import {
  MCP_CAPABILITIES,
  sessionSetup,
  type SessionSetup,
} from "./acp-v2-setup.ts";
import { connectMcpServers } from "../../tools/src/mcp.ts";
import type { Questions } from "../../runtime/src/planning.ts";
import { expandPromptCommand, promptCompletions } from "./prompt-commands.ts";
import {
  OGMA_FALLBACK,
  OGMA_META,
  OGMA_STEERED,
  OGMA_METHODS,
  registerOgmaExtensions,
} from "./acp-v2-ogma.ts";

const LIST_PAGE = 50;
/** The `account` config value for a provider's default account. */
const DEFAULT_ACCOUNT = "default";
/** The title Ogma's store gives a new session. */
const DEFAULT_TITLE = "New session";
const EVENT_PAGE = 500;

/** A session the client created or resumed on this connection. */
export type TopSession = {
  view: SessionView;
  runtime: Runtime;
  session: Session;
  selection: ModelSelection;
  unsubscribe(): void;
  /** Whether `view.inserted` holds the keys of the stored history. */
  indexed: boolean;
  /** Steering messages whose fate the client has not heard. */
  steering: Set<string>;
  /** The client's system prompt, kept for a resume that omits it. */
  systemPrompt?: SessionSetup["systemPrompt"];
  /** Ends the connections to the client's MCP servers. */
  closeMcp?: () => Promise<void>;
};

/** A prompt waiting in Ogma's queue, and the requests waiting for it. */
class QueuedPrompt {
  private waiting = 0;
  constructor(
    private readonly inserted: Promise<string>,
    private readonly withdraw: () => void,
  ) {}
  /**
   * The inserted message's ID. Cancelling the last waiting request withdraws
   * the prompt; another request with the same idempotency key keeps it.
   */
  wait(signal: AbortSignal) {
    this.waiting++;
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        if (--this.waiting === 0) this.withdraw();
        else reject(acp.RequestError.requestCancelled());
      };
      this.inserted.then(resolve, reject).finally(() => {
        signal.removeEventListener("abort", abort);
      });
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }
}

/** A refusal's reason goes to the model, in full up to this length. */
const MAX_REASON = 4000;

const invalid = (message: string) =>
  acp.RequestError.invalidParams(undefined, message);

/** The command ID that carries an idempotency key through Ogma's queue. */
export function keyCommandId(sessionId: string, key: string) {
  const hex = createHash("sha256")
    .update(`acp-idempotency\0${sessionId}\0${key}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createAcpV2Agent(
  options: Omit<RuntimeOptions, "approve">,
  log: (text: string) => void,
) {
  const runtimes = new Map<string, Promise<Runtime>>();
  const tops = new Map<string, TopSession>();
  /** Every view on this connection, top sessions and children. */
  const views = new Map<string, SessionView>();
  let client: acp.AgentContext | undefined;
  /** What the client advertised in its latest `initialize`. */
  let clientCapabilities: acp.ClientCapabilities | undefined;
  /** Aborts MCP connections still being opened when the connection ends. */
  const closing = new AbortController();
  let mcpCount = 0;
  let outbox: Promise<void> = Promise.resolve();

  const send = (sessionId: string, update: acp.SessionUpdate) => {
    const target = client;
    if (!target) return;
    outbox = outbox
      .then(() =>
        target.notify(acp.methods.client.session.update, { sessionId, update }),
      )
      .catch((error) => log(`session/update failed: ${errorMessage(error)}`));
  };
  /** Resolves once every queued update has been written. */
  const flush = () => outbox;
  /** An `_ogma/*` notification, in order with the session updates. */
  const notifyOgma = (method: string, params: Record<string, unknown>) => {
    const target = client;
    if (!target) return;
    outbox = outbox
      .then(() => target.notify(method, params))
      .catch((error) => log(`${method} failed: ${errorMessage(error)}`));
  };

  const topOf = (view: SessionView): SessionView =>
    view.parent ? topOf(view.parent) : view;

  const approve = async (
    runtime: Runtime,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> => {
    const view =
      views.get(request.sessionId) ??
      views.get(runtime.approvalAuthority(request.sessionId));
    if (!view || !client || view.closed) {
      log(`denied ${request.tool}: no client session for ${request.sessionId}`);
      return false;
    }
    const call = [...view.calls]
      .reverse()
      .find(([, running]) => running.name === request.tool);
    const command =
      typeof request.arguments.command === "string"
        ? request.arguments.command
        : undefined;
    const path =
      typeof request.arguments.path === "string"
        ? request.arguments.path
        : undefined;
    const title =
      request.tool === "shell"
        ? "Run this command?"
        : request.tool === "terminal_start"
          ? "Start this terminal?"
          : request.tool === "write_file" || request.tool === "edit_file"
            ? `Allow changes to ${path ?? "a file"}?`
            : `Allow ${request.tool}?`;
    const subject: acp.RequestPermissionSubject | undefined =
      command && (request.tool === "shell" || request.tool === "terminal_start")
        ? {
            type: "command",
            command,
            cwd: view.cwd,
            ...(call ? { toolCallId: call[0] } : {}),
          }
        : call
          ? { type: "tool_call", toolCall: { toolCallId: call[0] } }
          : undefined;
    const offered: acp.PermissionOption[] = [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      ...(request.grantable
        ? [
            {
              optionId: "allow_session",
              name: "Allow for this session",
              kind: "allow_always" as const,
            },
          ]
        : []),
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ];
    const editable =
      command !== undefined && COMMAND_TOOLS.includes(request.tool);
    view.beginWait();
    try {
      const answer = await client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: view.id,
          title,
          description: request.reason,
          ...(subject ? { subject } : {}),
          options: offered,
          _meta: {
            [OGMA_META]: {
              accepts: editable ? ["reason", "command"] : ["reason"],
            },
          },
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      // Only an offered allow option is approval.
      const outcome = answer.outcome;
      if (outcome.outcome !== "selected") return false;
      const option = offered.find((o) => o.optionId === outcome.optionId);
      const allowed =
        option?.kind === "allow_once" || option?.kind === "allow_always";
      const said = (answer._meta?.[OGMA_META] ?? {}) as {
        reason?: unknown;
        command?: unknown;
      };
      if (!allowed) {
        const reason =
          option && typeof said.reason === "string" ? said.reason.trim() : "";
        return reason
          ? { allow: false, reason: reason.slice(0, MAX_REASON) }
          : false;
      }
      const session = option.kind === "allow_always";
      if (said.command === undefined || said.command === command)
        return session ? "session" : true;
      // The user allowed something else than was asked: never fall back to
      // running the original.
      if (
        !editable ||
        typeof said.command !== "string" ||
        !said.command.trim()
      ) {
        log(`denied ${request.tool}: the changed command cannot be used`);
        return false;
      }
      return { allow: true, command: said.command, session };
    } catch (error) {
      signal.throwIfAborted();
      log(`permission request failed: ${errorMessage(error)}`);
      return false;
    } finally {
      view.endWait();
    }
  };

  /**
   * `ask_user` as a form elicitation, when the client advertised form
   * support. Otherwise the tool fails as it does without a UI.
   */
  const askUser = async (
    runtime: Runtime,
    questions: Questions,
    signal: AbortSignal,
    sessionId: string,
  ): Promise<Record<string, string> | undefined> => {
    const view =
      views.get(sessionId) ?? views.get(runtime.approvalAuthority(sessionId));
    if (
      !clientCapabilities?.elicitation?.form ||
      !client ||
      !view ||
      view.closed
    )
      throw Error("Structured questions require an interactive client");
    const call = [...view.calls]
      .reverse()
      .find(([, running]) => running.name === "ask_user");
    const properties: Record<string, acp.ElicitationPropertySchema> = {};
    for (const question of questions)
      properties[question.id] = {
        type: "string",
        title: question.question,
        ...(question.options ? { enum: question.options } : {}),
      } as acp.ElicitationPropertySchema;
    view.beginWait();
    try {
      const answer = await client.request(
        acp.methods.client.elicitation.create,
        {
          mode: "form",
          sessionId: view.id,
          ...(call ? { toolCallId: call[0] } : {}),
          message:
            questions.length === 1
              ? questions[0]!.question
              : "The agent has some questions.",
          requestedSchema: {
            type: "object",
            properties,
            required: questions.map((question) => question.id),
          },
        } as acp.CreateElicitationRequest,
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      // Declined or dismissed: the questions were cancelled.
      if (answer.action !== "accept") return undefined;
      const content =
        (answer as { content?: Record<string, unknown> | null }).content ?? {};
      const answers: Record<string, string> = {};
      for (const question of questions) {
        const value = content[question.id];
        if (value == null) continue;
        answers[question.id] = Array.isArray(value)
          ? value.join(", ")
          : String(value);
      }
      return answers;
    } finally {
      view.endWait();
    }
  };

  /** Child events arrive through the runtime's observer. */
  const busEvent = (
    runtime: Runtime,
    event: import("../../core/src/types.ts").AgentEvent,
  ) => {
    const known = views.get(event.sessionId);
    if (known) {
      if (known.parent) {
        void known.handle(event);
        sideEffects(event);
      }
      return;
    }
    for (const top of tops.values()) {
      if (top.runtime !== runtime) continue;
      const row = runtime
        .childTasks(top.view.id)
        .find((child) => child.id === event.sessionId);
      const parent = row && views.get(row.parentId);
      if (!row || !parent || parent.closed) continue;
      const child = new SessionView(context(runtime), row.id, parent.cwd, {
        parent,
        task: row.task,
      });
      child.state = "running";
      views.set(row.id, child);
      parent.children.set(row.id, child);
      parent.send({
        sessionUpdate: "subagent_update",
        sessionId: row.id,
        title: row.task.slice(0, 80),
        description: row.task,
        cwd: parent.cwd,
        capabilities: { cancel: {} },
        state: { state: "running", background: [] },
      });
      // The subagent tool call that started this child can now stop it.
      const call = [...parent.calls].find(
        ([, running]) =>
          running.name === "subagent" &&
          !running.child &&
          running.args.task === row.task,
      );
      if (call) {
        call[1].child = row.id;
        parent.send({
          sessionUpdate: "tool_call_update",
          toolCallId: call[0],
          capabilities: { cancel: {} },
        });
      }
      void child.handle(event);
      return;
    }
  };

  const context = (runtime: Runtime): ViewContext => ({ runtime, send });

  const runtimeFor = (cwd: string) => {
    let opening = runtimes.get(cwd);
    if (!opening) {
      opening = (async () => {
        const runtime: Runtime = await Runtime.open({
          ...options,
          cwd,
          approve: (request, signal) => approve(runtime, request, signal),
          askUser: (questions, signal, sessionId) =>
            askUser(runtime, questions, signal, sessionId),
        });
        // Unlike the plugin event bus, this includes sessions in Plan mode.
        runtime.observe((event) => busEvent(runtime, event));
        return runtime;
      })();
      runtimes.set(cwd, opening);
      opening.catch(() => runtimes.delete(cwd));
    }
    return opening;
  };

  const absolute = (cwd: unknown) => {
    if (typeof cwd !== "string" || !isAbsolute(cwd))
      throw invalid("cwd must be an absolute path");
    return cwd;
  };

  /**
   * Applies a checked setup to an open session, replacing the previous one:
   * MCP servers from an earlier request are closed, not kept.
   */
  const applySetup = async (
    entry: TopSession,
    setup: SessionSetup,
    resumed: boolean,
  ) => {
    const previous = entry.closeMcp;
    entry.closeMcp = undefined;
    await previous?.();
    let tools: import("../../core/src/types.ts").Tool[] = [];
    if (setup.servers.length) {
      const connected = await connectMcpServers(setup.servers, {
        prefix: `mcp${++mcpCount}_`,
        signal: closing.signal,
        log,
      });
      tools = connected.tools;
      entry.closeMcp = connected.close;
    }
    // A resume without a system prompt keeps the one this connection set.
    entry.systemPrompt =
      setup.systemPrompt ?? (resumed ? entry.systemPrompt : undefined);
    entry.runtime.setClientSetup(
      entry.session.id,
      tools.length || setup.directories.length || entry.systemPrompt
        ? {
            additionalDirectories: setup.directories,
            ...(entry.systemPrompt ? { systemPrompt: entry.systemPrompt } : {}),
            tools,
          }
        : undefined,
    );
  };

  /** A session the client may address; children are not addressable. */
  const top = (sessionId: string) => {
    if (views.get(sessionId)?.parent)
      throw invalid("This is a subagent session; it accepts only cancel");
    const found = tops.get(sessionId);
    if (!found) throw acp.RequestError.sessionNotFound(sessionId);
    return found;
  };

  const open = async (runtime: Runtime, session: Session) => {
    const agent = await runtime.agent(session);
    const view = new SessionView(context(runtime), session.id, session.cwd, {
      agent,
    });
    view.title = session.title;
    if (agent.snapshot().busy) view.state = "running";
    views.set(session.id, view);
    const entry: TopSession = {
      view,
      runtime,
      session,
      selection: session.modelSelection ?? runtime.defaultSelection(),
      unsubscribe: agent.subscribe((event) => {
        const handled = view.handle(event);
        sideEffects(event);
        const { steeringId } = event.data;
        if (event.type === "message" && typeof steeringId === "string") {
          entry.steering.delete(steeringId);
          // After the `user_message` it became.
          void handled.then(() =>
            notifyOgma(OGMA_STEERED, {
              sessionId: session.id,
              steeringId,
              state: "inserted",
              messageId: String(event.seq),
            }),
          );
        }
        if (event.type === "run.end") void settleSteering(entry);
      }),
      indexed: false,
      steering: new Set(),
    };
    tops.set(session.id, entry);
    // Terminals this session left running keep reporting.
    for (const terminal of runtime.terminals.list(session.id))
      if (terminal.exitCode === undefined) view.showTerminal(terminal.id);
    return entry;
  };

  /** Discards and reports the steering messages a finished run did not use. */
  const settleSteering = async (entry: TopSession) => {
    const agent = entry.view.agent!;
    await agent.queueSettled();
    for (const steeringId of [...entry.steering]) {
      if (!entry.steering.delete(steeringId)) continue;
      // session/cancel has already removed it.
      await agent.removeSteering(steeringId).catch(() => {});
      notifyOgma(OGMA_STEERED, {
        sessionId: entry.view.id,
        steeringId,
        state: "discarded",
      });
    }
  };

  /** Generates and reports the session's title. */
  const retitle = async (entry: TopSession, signal?: AbortSignal) => {
    const updated = await entry.runtime.generateTitle(entry.session, signal);
    if (!updated) return undefined;
    entry.session = updated;
    entry.view.title = updated.title;
    if (!entry.view.closed)
      entry.view.send({
        sessionUpdate: "session_info_update",
        title: updated.title,
      });
    await flush();
    return updated.title;
  };
  /**
   * The title the store gave each untitled session from its first prompt,
   * until a model writes a better one.
   */
  const provisional = new WeakMap<TopSession, string>();
  /** After the first finished turn, a provisional title is replaced. */
  const autoTitle = (entry: TopSession) => {
    const expected = provisional.get(entry);
    if (expected === undefined) return;
    provisional.delete(entry);
    void (async () => {
      // The client may have named it meanwhile.
      const stored = await entry.runtime.store.session(entry.session.id);
      if (stored?.title !== expected || entry.view.closed) return;
      await retitle(entry);
    })().catch((error) => log(`title failed: ${errorMessage(error)}`));
  };
  /** What an event means beyond its `session/update`. */
  const sideEffects = (event: import("../../core/src/types.ts").AgentEvent) => {
    if (event.type === "model.fallback")
      notifyOgma(OGMA_FALLBACK, {
        sessionId: event.sessionId,
        model: event.data.model,
      });
    if (event.type === "context.summary_model_failed")
      log(
        `lightModel could not summarize ${event.sessionId}; used the session's model: ${String(event.data.error)}`,
      );
    const entry = tops.get(event.sessionId);
    if (!entry) return;
    const message = event.data.message as { role?: string; text?: string };
    if (
      event.type === "message" &&
      message?.role === "user" &&
      entry.session.title === DEFAULT_TITLE &&
      !provisional.has(entry)
    ) {
      // The store names the session after this prompt (see append).
      provisional.set(entry, String(message.text ?? "").slice(0, 80));
      entry.session = { ...entry.session, title: provisional.get(entry)! };
    }
    if (event.type === "run.end" && event.data.status === "completed")
      autoTitle(entry);
  };

  const forget = (entry: TopSession) => {
    entry.unsubscribe();
    entry.runtime.setClientSetup(entry.view.id, undefined);
    entry.runtime.setSessionPermissionMode(entry.view.id, undefined);
    const closeMcp = entry.closeMcp;
    entry.closeMcp = undefined;
    void closeMcp?.().catch((error) => log(errorMessage(error)));
    entry.view.dispose();
    const remove = (view: SessionView) => {
      views.delete(view.id);
      for (const child of view.children.values()) remove(child);
    };
    remove(entry.view);
    tops.delete(entry.view.id);
  };

  const configOptions = async (
    entry: TopSession,
  ): Promise<acp.SessionConfigOption[]> => {
    const { runtime, selection } = entry;
    const catalog = runtime.providerCatalog();
    const current = `${selection.provider}/${selection.model}`;
    const groups: acp.SessionConfigSelectGroup[] = [];
    for (const provider of await catalog.providers().catch(() => [])) {
      if (!provider.configured) continue;
      const models = await catalog.available(provider.id).catch(() => []);
      if (models.length)
        groups.push({
          groupId: provider.id,
          name: provider.name,
          options: models.map((model) => ({
            value: `${model.provider}/${model.id}`,
            name: model.name,
          })),
        });
    }
    if (!groups.some((g) => g.options.some((o) => o.value === current)))
      groups.unshift({
        groupId: selection.provider,
        name: selection.provider,
        options: [{ value: current, name: selection.model }],
      });
    const result: acp.SessionConfigOption[] = [
      {
        type: "select",
        configId: "model",
        name: "Model",
        category: "model",
        currentValue: current,
        options: groups,
      },
    ];
    // A provider with more than one account signed in offers a choice.
    const accounts = (await catalog.accounts().catch(() => [])).filter(
      (account) => account.providerId === selection.provider,
    );
    if (accounts.length || selection.account)
      result.push({
        type: "select",
        configId: "account",
        name: "Account",
        currentValue: selection.account ?? DEFAULT_ACCOUNT,
        options: [
          { value: DEFAULT_ACCOUNT, name: "Default account" },
          ...accounts.map(({ account }) => ({ value: account, name: account })),
          ...(selection.account &&
          !accounts.some(({ account }) => account === selection.account)
            ? [{ value: selection.account, name: selection.account }]
            : []),
        ],
      });
    const levels = (
      await catalog.capabilities(selection).catch(() => undefined)
    )?.reasoning;
    if (levels && levels.length > 1)
      result.push({
        type: "select",
        configId: "thought_level",
        name: "Thinking",
        category: "thought_level",
        currentValue: selection.settings.reasoning ?? "auto",
        options: [
          { value: "auto", name: "Model default" },
          ...levels.map((level) => ({ value: level, name: level })),
        ],
      });
    result.push({
      type: "select",
      configId: "mode",
      name: "Permissions",
      category: "mode",
      currentValue: runtime.sessionPermissionMode(entry.session.id),
      options: permissionOptions.map((option) => ({
        value: option.value,
        name: option.label,
        description: option.description,
      })),
    });
    await runtime.planning.load(entry.session.id);
    result.push({
      type: "select",
      configId: "plan",
      name: "Plan mode",
      description: "Explore read-only and propose a plan before changing files",
      currentValue: runtime.planning.get(entry.session.id).active
        ? "on"
        : "off",
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    });
    return result;
  };

  const availableCommands = async (
    cwd: string,
  ): Promise<acp.AvailableCommand[]> => {
    const { commands } = await promptCompletions(options.home, cwd);
    return [
      {
        type: "command",
        name: "init",
        description: "Draft an AGENTS.md for this repository",
      },
      {
        type: "command",
        name: "review",
        description: "Review uncommitted changes, or the branch since BASE",
        input: { type: "text", hint: "[BASE]" },
      },
      ...commands.map((command) => ({
        type: "command" as const,
        name: command.name,
        description: command.description,
        input: { type: "text" as const, hint: "[ARGUMENTS]" },
      })),
    ];
  };

  /** A `/name args` prompt becomes the text its command sends. */
  const expandCommand = async (cwd: string, text: string) => {
    const match = /^\/([A-Za-z0-9_.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return text;
    const [, name, rest = ""] = match;
    if (name === "init") return initPrompt();
    if (name === "review") {
      try {
        return reviewPrompt(rest.trim() ? checkGitRef(rest.trim()) : undefined);
      } catch (error) {
        throw invalid(errorMessage(error));
      }
    }
    return (await expandPromptCommand(options.home, cwd, name!, rest)) ?? text;
  };

  /** Learns which idempotency keys the stored history already inserted. */
  const indexKeys = async (entry: TopSession) => {
    if (entry.indexed) return;
    let after = 0;
    let lastUser: number | undefined;
    for (;;) {
      const page = await entry.runtime.store.events(
        entry.view.id,
        after,
        EVENT_PAGE,
      );
      for (const event of page) {
        if (
          event.type === "message" &&
          (event.data.message as { role?: string })?.role === "user"
        )
          lastUser = event.seq;
        if (
          event.type === "run.start" &&
          typeof event.data.commandId === "string" &&
          !event.data.operation &&
          lastUser !== undefined &&
          !entry.view.inserted.has(event.data.commandId)
        )
          entry.view.inserted.set(event.data.commandId, String(lastUser));
      }
      if (page.length < EVENT_PAGE) break;
      after = page.at(-1)!.seq;
    }
    entry.indexed = true;
  };

  /** Replays a session's stored history through a replay view. */
  const replay = async (
    runtime: Runtime,
    view: SessionView,
    cwd: string,
  ): Promise<number> => {
    const replayContext: ViewContext = {
      runtime,
      send,
      async replayChild(parent, childId) {
        const stored = await runtime.store
          .session(childId)
          .catch(() => undefined);
        parent.send({
          sessionUpdate: "subagent_update",
          sessionId: childId,
          ...(stored ? { title: stored.title } : {}),
          cwd,
          state: { state: "idle" },
        });
        const child = new SessionView(replayContext, childId, cwd, {
          parent,
          replay: true,
        });
        parent.children.set(childId, child);
        await feed(child);
        child.send({ sessionUpdate: "replay_complete" });
      },
    };
    const feed = async (target: SessionView) => {
      let after = 0;
      for (;;) {
        const page = await runtime.store.events(target.id, after, EVENT_PAGE);
        for (const event of page) await target.handle(event);
        if (page.length) after = page.at(-1)!.seq;
        if (page.length < EVENT_PAGE) return after;
      }
    };
    const history = new SessionView(replayContext, view.id, cwd, {
      replay: true,
    });
    const upTo = await feed(history);
    for (const [commandId, messageId] of history.inserted)
      view.inserted.set(commandId, messageId);
    history.send({ sessionUpdate: "replay_complete" });
    return upTo;
  };

  const app = acp.agent({ name: "ogma" });
  app.onConnect((connection) => {
    client = connection.client;
  });

  app.onRequest(acp.methods.agent.initialize, ({ params }) => {
    clientCapabilities = params.capabilities ?? undefined;
    return initializeResult;
  });
  const initializeResult: acp.InitializeResponse = {
    protocolVersion: acp.PROTOCOL_VERSION,
    info: { name: "ogma", title: "Ogma", version: metadata.version },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: MCP_CAPABILITIES,
        additionalDirectories: {},
        systemPrompt: { mode: { override: {} } },
        delete: {},
        title: {},
      },
      _meta: { [OGMA_META]: { version: 1, methods: OGMA_METHODS } },
    },
    authMethods: [],
  };

  app.onRequest(acp.methods.agent.session.new, async ({ params }) => {
    const cwd = absolute(params.cwd);
    const setup = await sessionSetup(params);
    const runtime = await runtimeFor(cwd);
    const entry = await open(runtime, await runtime.session());
    await applySetup(entry, setup, false);
    return {
      sessionId: entry.session.id,
      configOptions: await configOptions(entry),
      availableCommands: await availableCommands(cwd),
    };
  });

  app.onRequest(
    acp.methods.agent.session.prompt,
    async ({ params, signal }) => {
      const entry = top(params.sessionId);
      const view = entry.view;
      const agent = view.agent!;
      const key = params.idempotencyKey ?? undefined;
      const commandId = key ? keyCommandId(view.id, key) : randomUUID();
      if (key) {
        await indexKeys(entry);
        const known = view.inserted.get(commandId);
        if (known) return { messageId: known };
        const pending = keyed.get(commandId);
        if (pending) return { messageId: await pending.wait(signal) };
      }
      for (const block of params.prompt) {
        const type = (block as { type?: unknown }).type;
        if (
          !["text", "image", "resource", "resource_link"].includes(String(type))
        )
          throw invalid(`Unsupported content block: ${String(type)}`);
      }
      let input: ReturnType<typeof promptInput>;
      try {
        input = promptInput(params.prompt);
      } catch (error) {
        throw invalid(errorMessage(error));
      }
      const text = await expandCommand(view.cwd, input.text);
      if (signal.aborted) throw acp.RequestError.requestCancelled();
      const inserted = new Promise<string>((resolve, reject) =>
        view.held.set(commandId, { resolve, reject }),
      );
      void inserted.catch(() => {});
      let queuedId: string | undefined;
      const prompt = new QueuedPrompt(inserted, () => {
        // Once a run has taken the prompt it is no longer queued: the request
        // is then answered with the message it became.
        if (queuedId) void agent.removePending(queuedId).catch(() => {});
      });
      if (key) keyed.set(commandId, prompt);
      try {
        const accepted = await agent.enqueuePrompt(
          text,
          input.images.length ? input.images : undefined,
          { commandId },
        );
        queuedId = accepted.id;
        accepted.completion.catch((error) => {
          const held = view.held.get(commandId);
          if (!held) return;
          view.held.delete(commandId);
          held.reject(
            error instanceof Error && error.name === "AbortError"
              ? acp.RequestError.requestCancelled()
              : acp.RequestError.internalError(undefined, errorMessage(error)),
          );
        });
      } catch (error) {
        view.held.delete(commandId);
        keyed.delete(commandId);
        throw acp.RequestError.internalError(undefined, errorMessage(error));
      }
      void inserted.catch(() => {}).finally(() => keyed.delete(commandId));
      return { messageId: await prompt.wait(signal) };
    },
  );
  /** Keyed prompts not yet inserted, so a retry waits for the same one. */
  const keyed = new Map<string, QueuedPrompt>();

  app.onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    const view = views.get(params.sessionId);
    if (!view) return;
    if (view.parent) {
      const entry = tops.get(topOf(view).id);
      try {
        entry?.runtime.stopChild(topOf(view).id, view.id);
      } catch (error) {
        log(`cancel ${view.id}: ${errorMessage(error)}`);
      }
      return;
    }
    view.agent?.cancel();
  });

  app.onRequest(acp.methods.agent.session.close, async ({ params }) => {
    if (views.get(params.sessionId)?.parent)
      throw invalid("This is a subagent session; it accepts only cancel");
    // Closing is idempotent: an unknown or closed session is already closed.
    const entry = tops.get(params.sessionId);
    if (!entry) return {};
    const view = entry.view;
    view.agent?.cancel();
    if (view.agent?.busy || view.state !== "idle") await view.idle();
    for (const [terminalId, terminal] of view.terminals)
      if (!terminal.exited)
        try {
          await entry.runtime.terminals.stop(view.id, terminalId);
        } catch (error) {
          log(errorMessage(error));
        }
    const closeMcp = entry.closeMcp;
    entry.closeMcp = undefined;
    forget(entry);
    await closeMcp?.();
    await flush();
    return {};
  });

  app.onRequest(acp.methods.agent.session.list, async ({ params }) => {
    let offset = 0;
    if (params.cursor) {
      offset = Number(Buffer.from(params.cursor, "base64url").toString("utf8"));
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw invalid("Unknown cursor");
    }
    const cwd = params.cwd ?? undefined;
    if (cwd !== undefined) absolute(cwd);
    const runtime = await runtimeFor(cwd ?? options.cwd);
    const page = await runtime.store.sessions(offset, LIST_PAGE, cwd);
    // Subagent sessions are never listed.
    const children = new Set<string>();
    for (const parentId of new Set(
      page.flatMap((session) => (session.parentId ? [session.parentId] : [])),
    ))
      for (const row of await runtime.store.childTaskTree(parentId))
        children.add(row.id);
    return {
      sessions: page
        .filter((session) => !children.has(session.id))
        .map((session) => ({
          sessionId: session.id,
          cwd: session.cwd,
          title: session.title,
          updatedAt: new Date(session.createdAt).toISOString(),
        })),
      ...(page.length === LIST_PAGE
        ? {
            nextCursor: Buffer.from(String(offset + LIST_PAGE)).toString(
              "base64url",
            ),
          }
        : {}),
    };
  });

  /** A stored, client-addressable session, for methods that need no live view. */
  const stored = async (sessionId: string) => {
    if (views.get(sessionId)?.parent)
      throw invalid("This is a subagent session; it accepts only cancel");
    const runtime = await runtimeFor(options.cwd);
    const session = await runtime.store.session(sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(sessionId);
    if (session.parentId) {
      const siblings = await runtime.store.childTaskTree(session.parentId);
      if (siblings.some((row) => row.id === sessionId))
        throw invalid("This is a subagent session; it accepts only cancel");
    }
    return { session, runtime: await runtimeFor(session.cwd) };
  };

  app.onRequest(acp.methods.agent.session.delete, async ({ params }) => {
    // Deleting is idempotent: an unknown session is already gone.
    const found = await stored(params.sessionId).catch((error: unknown) => {
      if (error instanceof acp.RequestError && error.code === -32002)
        return undefined;
      throw error;
    });
    if (!found) return {};
    const { session, runtime } = found;
    const entry = tops.get(session.id);
    if (entry?.view.agent?.busy)
      throw acp.RequestError.invalidRequest(
        undefined,
        "Cancel the session's work before deleting it",
      );
    if (entry) forget(entry);
    const result = await runtime.deleteSession(session.id);
    if (result.cleanupError)
      log(`delete ${session.id}: ${result.cleanupError}`);
    return {};
  });

  app.onRequest(acp.methods.agent.session.setTitle, async ({ params }) => {
    const { session, runtime } = await stored(params.sessionId);
    const title = params.title.trim().slice(0, 120);
    if (!title) throw invalid("title must not be empty");
    const updated = await runtime.renameSession(session.id, title);
    const entry = tops.get(session.id);
    if (entry) {
      entry.session = updated;
      entry.view.title = updated.title;
      entry.view.send({
        sessionUpdate: "session_info_update",
        title: updated.title,
      });
      // The update goes before the response, as for config changes.
      await flush();
    }
    return { title: updated.title };
  });

  app.onRequest(acp.methods.agent.session.resume, async ({ params }) => {
    const cwd = absolute(params.cwd);
    const setup = await sessionSetup(params);
    if (views.get(params.sessionId)?.parent)
      throw invalid("This is a subagent session; it accepts only cancel");
    const runtime = await runtimeFor(cwd);
    const session = await runtime.store.session(params.sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
    if (session.cwd !== cwd)
      throw invalid("The session belongs to a different cwd");
    const entry = tops.get(session.id) ?? (await open(runtime, session));
    await applySetup(entry, setup, true);
    const view = entry.view;
    const from = params.replayFrom;
    if (from) {
      if (from.type !== "start") throw invalid("Unknown replayFrom");
      view.hold();
      let upTo = Number.POSITIVE_INFINITY;
      try {
        upTo = await replay(runtime, view, cwd);
        entry.indexed = true;
      } finally {
        await flush();
        view.release(upTo);
      }
    }
    // The current state, after any replay and before the response.
    view.send({
      sessionUpdate: "session_info_update",
      title: view.title ?? session.title,
    });
    view.sendState(view.state);
    for (const [terminalId, terminal] of view.terminals)
      if (!terminal.exited) view.showTerminal(terminalId);
    for (const child of view.children.values())
      if (!child.closed && child.state !== "idle")
        view.send({
          sessionUpdate: "subagent_update",
          sessionId: child.id,
          capabilities: { cancel: {} },
          state: {
            state: child.state,
            background: child.background(),
          } as acp.StateUpdate,
        });
    await flush();
    return {
      configOptions: await configOptions(entry),
      availableCommands: await availableCommands(cwd),
    };
  });

  app.onRequest(
    acp.methods.agent.session.setConfigOption,
    async ({ params }) => {
      const entry = top(params.sessionId);
      if (params.type !== "id" || typeof params.value !== "string")
        throw invalid("Ogma's options take value IDs");
      const value = params.value;
      const before = await configOptions(entry);
      const option = before.find((o) => o.configId === params.configId);
      if (!option || option.type !== "select")
        throw invalid(`Unknown config option: ${params.configId}`);
      const values = (
        option.options as Array<
          acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup
        >
      ).flatMap((o) => ("options" in o ? o.options : [o]));
      if (!values.some((o) => o.value === value))
        throw invalid(`Unknown value for ${params.configId}: ${value}`);
      const { runtime, selection } = entry;
      try {
        if (params.configId === "mode") {
          runtime.setSessionPermissionMode(
            entry.session.id,
            value as "ask" | "auto" | "full",
          );
        } else if (params.configId === "plan") {
          await runtime.setPlanning(entry.session, value === "on");
        } else {
          const slash = params.configId === "model" ? value.indexOf("/") : -1;
          const next: ModelSelection =
            params.configId === "model"
              ? {
                  provider: value.slice(0, slash),
                  model: value.slice(slash + 1),
                  settings: {},
                }
              : params.configId === "account"
                ? { ...selection }
                : {
                    ...selection,
                    settings: {
                      ...selection.settings,
                      reasoning:
                        value === "auto"
                          ? undefined
                          : (value as ModelSelection["settings"]["reasoning"]),
                    },
                  };
          const updated = await runtime.setModel(
            entry.session,
            next.provider,
            next.model,
            next.settings,
            next.baseUrl,
            next.endpointCapabilities,
            params.configId === "account"
              ? value === DEFAULT_ACCOUNT
                ? null
                : value
              : undefined,
          );
          entry.session = updated;
          entry.selection = updated.modelSelection ?? next;
        }
      } catch (error) {
        throw acp.RequestError.invalidRequest(undefined, errorMessage(error));
      }
      return { configOptions: await configOptions(entry) };
    },
  );

  app.onRequest(acp.methods.agent.toolCall.cancel, async ({ params }) => {
    const view = views.get(params.sessionId);
    if (!view) throw acp.RequestError.sessionNotFound(params.sessionId);
    const child = view.calls.get(params.toolCallId)?.child;
    const childView = child ? views.get(child) : undefined;
    if (!child || !childView || childView.state === "idle")
      throw invalid("This tool call cannot be cancelled");
    const owner = topOf(view);
    tops.get(owner.id)?.runtime.stopChild(owner.id, child);
    return {};
  });

  app.onRequest(acp.methods.agent.terminal.cancel, async ({ params }) => {
    const view = views.get(params.sessionId);
    if (!view) throw acp.RequestError.sessionNotFound(params.sessionId);
    const terminal = view.terminals.get(params.terminalId);
    if (!terminal || terminal.exited)
      throw invalid("This terminal cannot be cancelled");
    const owner = tops.get(topOf(view).id);
    await owner?.runtime.terminals.stop(view.id, params.terminalId);
    return {};
  });

  registerOgmaExtensions(app, {
    options,
    log,
    top,
    runtimeFor,
    configOptions,
    tops,
    settleSteering,
    send: (sessionId, update) => send(sessionId, update),
    retitle,
    runtimes: async () => Promise.all(runtimes.values()),
  });

  return {
    app,
    async close() {
      closing.abort(Error("The ACP connection closed"));
      const servers: Promise<void>[] = [];
      for (const entry of [...tops.values()]) {
        entry.view.agent?.cancel();
        if (entry.closeMcp) servers.push(entry.closeMcp());
        entry.closeMcp = undefined;
        forget(entry);
      }
      await Promise.allSettled(servers);
      const opened = await Promise.allSettled(runtimes.values());
      await Promise.allSettled(
        opened.map((result) =>
          result.status === "fulfilled" ? result.value.close() : undefined,
        ),
      );
    },
  };
}
