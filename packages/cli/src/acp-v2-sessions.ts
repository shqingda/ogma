// 会话在这条连接上的一生：打开、应用客户端设置、转发事件、关闭。
//
// 一个工作目录对应一个 Runtime，同一目录的会话共用它。子任务不由客户端创建，
// 它们第一次有事件时才出现在这里（见 `busEvent`）。
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentEvent, Session, Tool } from "@ogma/core/types";
import { errorMessage } from "@ogma/core/util";
import type { Runtime, RuntimeOptions } from "@ogma/runtime";
import type { SQLiteStore } from "@ogma/storage";
import type { FileCredentials } from "@ogma/provider/credentials";
import type { ProviderCatalog } from "@ogma/provider/catalog";
import { askUser, requestApproval } from "./acp-v2-asks.ts";
import { clientHooks } from "./acp-v2-hooks.ts";
import type { Connection, TopSession } from "./acp-v2-connection.ts";
import { OGMA_FALLBACK, OGMA_RETRY, OGMA_STEERED } from "./acp-v2-ogma.ts";
import { SessionView, type ViewContext } from "./acp-v2-session.ts";
import type { SessionSetup } from "./acp-v2-setup.ts";

/** The title Ogma's store gives a new session. */
const DEFAULT_TITLE = "New session";

export function createSessions(
  connection: Connection,
  options: Omit<RuntimeOptions, "approve">,
) {
  const { log, tops, views } = connection;
  const runtimes = new Map<string, Promise<Runtime>>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const defaultCwd = resolve(options.cwd);
  const home = options.home ?? join(homedir(), ".ogma");
  const idleRuntimeMs = (() => {
    const raw = Number(process.env.OGMA_ACP_RUNTIME_IDLE_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
  })();
  let sharedStorePromise: Promise<SQLiteStore> | undefined;
  let sharedCatalogPromise:
    | Promise<{ credentials: FileCredentials; catalog: ProviderCatalog }>
    | undefined;
  /** Aborts MCP connections still being opened when the connection ends. */
  const closing = new AbortController();
  let mcpCount = 0;

  const sharedStore = () => {
    if (!sharedStorePromise) {
      sharedStorePromise = (async () => {
        const { SQLiteStore } = await import("@ogma/storage");
        return SQLiteStore.open(join(home, "sessions.sqlite"));
      })();
      sharedStorePromise.catch(() => {
        sharedStorePromise = undefined;
      });
    }
    return sharedStorePromise;
  };

  const sharedCatalog = () => {
    if (!sharedCatalogPromise) {
      sharedCatalogPromise = (async () => {
        const [{ FileCredentials }, { ProviderCatalog }] = await Promise.all([
          import("@ogma/provider/credentials"),
          import("@ogma/provider/catalog"),
        ]);
        const credentials = new FileCredentials(home);
        return { credentials, catalog: new ProviderCatalog(home, credentials) };
      })();
      sharedCatalogPromise.catch(() => {
        sharedCatalogPromise = undefined;
      });
    }
    return sharedCatalogPromise;
  };

  const clearIdleTimer = (cwd: string) => {
    const timer = idleTimers.get(cwd);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(cwd);
    }
  };

  const scheduleIdleEviction = (cwd: string) => {
    const key = resolve(cwd);
    if (key === defaultCwd || closing.signal.aborted) return;
    clearIdleTimer(key);
    for (const entry of tops.values()) {
      if (resolve(entry.runtime.options.cwd) === key) return;
    }
    const timer = setTimeout(() => {
      idleTimers.delete(key);
      if (closing.signal.aborted) return;
      for (const entry of tops.values()) {
        if (resolve(entry.runtime.options.cwd) === key) return;
      }
      const opening = runtimes.get(key);
      if (!opening) return;
      void opening
        .then(async (runtime) => {
          if (runtimes.get(key) !== opening || closing.signal.aborted) return;
          for (const entry of tops.values()) {
            if (entry.runtime === runtime) return;
          }
          if (!runtime.isIdle()) return;
          runtimes.delete(key);
          await runtime.close();
        })
        .catch((error) => log(`runtime evict ${key}: ${errorMessage(error)}`));
    }, idleRuntimeMs);
    timer.unref();
    idleTimers.set(key, timer);
  };

  /** Child events arrive through the runtime's observer. */
  const busEvent = (runtime: Runtime, event: AgentEvent) => {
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

  const context = (runtime: Runtime): ViewContext => ({
    runtime,
    send: connection.send,
  });

  const runtimeFor = (cwd: string) => {
    const key = resolve(cwd);
    clearIdleTimer(key);
    let opening = runtimes.get(key);
    if (!opening) {
      opening = (async () => {
        const [{ Runtime }, store, catalog] = await Promise.all([
          import("@ogma/runtime"),
          sharedStore(),
          sharedCatalog(),
        ]);
        const runtime: Runtime = await Runtime.open(
          {
            ...options,
            home,
            cwd: key,
            sharedStore: true,
            sharedCatalog: catalog,
            approve: (request, signal) =>
              requestApproval(connection, runtime, request, signal),
            askUser: (questions, signal, sessionId) =>
              askUser(connection, runtime, questions, signal, sessionId),
            clientHooks: clientHooks(connection, () => runtime),
          },
          store,
        );
        // Unlike the plugin event bus, this includes sessions in Plan mode.
        runtime.observe((event) => busEvent(runtime, event));
        return runtime;
      })();
      runtimes.set(key, opening);
      opening.catch(() => {
        if (runtimes.get(key) === opening) runtimes.delete(key);
      });
    }
    return opening;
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
    let tools: Tool[] = [];
    if (setup.servers.length) {
      const { connectMcpServers } = await import("@ogma/tools/mcp");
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
            connection.notifyOgma(OGMA_STEERED, {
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
      connection.notifyOgma(OGMA_STEERED, {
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
    await connection.flush();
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
    const fallbackTitle = expected.replace(/\s+/g, " ").trim().slice(0, 48);
    void (async () => {
      // The client may have named it meanwhile.
      const stored = await entry.runtime.store.session(entry.session.id);
      if (
        (stored?.title !== expected && stored?.title !== DEFAULT_TITLE) ||
        entry.view.closed
      )
        return;
      let titled: string | undefined;
      try {
        titled = await retitle(entry);
      } catch (error) {
        log(`title failed: ${errorMessage(error)}`);
      }
      if (!titled && fallbackTitle && !entry.view.closed) {
        entry.view.title = fallbackTitle;
        entry.view.send({
          sessionUpdate: "session_info_update",
          title: fallbackTitle,
        });
        await connection.flush();
      }
    })().catch((error) => log(`title failed: ${errorMessage(error)}`));
  };
  /** What an event means beyond its `session/update`. */
  const sideEffects = (event: AgentEvent) => {
    if (event.type === "model.fallback")
      connection.notifyOgma(OGMA_FALLBACK, {
        sessionId: event.sessionId,
        model: event.data.model,
      });
    if (event.type === "model.retry")
      connection.notifyOgma(OGMA_RETRY, {
        sessionId: event.sessionId,
        attempt: event.data.attempt,
        delayMs: event.data.delayMs,
        error: event.data.error,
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
    entry.runtime.releaseSession(entry.view.id);
    scheduleIdleEviction(entry.runtime.options.cwd);
  };

  const close = async () => {
    closing.abort(Error("The ACP connection closed"));
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
    const servers: Promise<void>[] = [];
    for (const entry of [...tops.values()]) {
      entry.view.agent?.cancel();
      if (entry.closeMcp) servers.push(entry.closeMcp());
      entry.closeMcp = undefined;
      forget(entry);
    }
    await Promise.allSettled(servers);
    const opened = await Promise.allSettled(runtimes.values());
    runtimes.clear();
    await Promise.allSettled(
      opened.map((result) =>
        result.status === "fulfilled" ? result.value.close() : undefined,
      ),
    );
    if (sharedStorePromise) {
      const store = await sharedStorePromise.catch(() => undefined);
      await store?.close();
    }
  };

  return {
    runtimeFor,
    /** Every workspace's runtime on this connection. */
    runtimes: () => Promise.all(runtimes.values()),
    open,
    applySetup,
    forget,
    settleSteering,
    retitle,
    close,
  };
}
