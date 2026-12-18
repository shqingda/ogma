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
//
// 这个文件只登记方法，按“用户做了什么”读对应的模块：
// - acp-v2-connection.ts  连接状态和通知的发送顺序
// - acp-v2-sessions.ts    打开、转发事件、关闭
// - acp-v2-prompt.ts      发送提问，含断线重发
// - acp-v2-asks.ts        审批和提问
// - acp-v2-hooks.ts       工具执行前后请客户端运行 hooks
// - acp-v2-replay.ts      恢复历史
// - acp-v2-config.ts      模型、权限等设置
// - acp-v2-session.ts     把 Agent 事件翻译成 `session/update`
//
// Ogma-specific operations are `_ogma/*` extension methods (acp-v2-ogma.ts).
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { RuntimeOptions } from "@ogma/runtime";
import { errorMessage } from "@ogma/core/util";
import metadata from "../../../package.json" with { type: "json" };
import { availableCommands } from "./acp-v2-commands.ts";
import { applyConfigOption, configOptions } from "./acp-v2-config.ts";
import { absolute, Connection, invalid, topOf } from "./acp-v2-connection.ts";
import {
  OGMA_META,
  OGMA_METHODS,
  registerOgmaExtensions,
} from "./acp-v2-ogma.ts";
import { createPromptHandler } from "./acp-v2-prompt.ts";
import { replay } from "./acp-v2-replay.ts";
import { createSessions } from "./acp-v2-sessions.ts";
import { MCP_CAPABILITIES, sessionSetup } from "./acp-v2-setup.ts";

const LIST_PAGE = 50;

export function createAcpV2Agent(
  options: Omit<RuntimeOptions, "approve">,
  log: (text: string) => void,
) {
  const connection = new Connection(log);
  const { tops, views } = connection;
  const sessions = createSessions(connection, options);
  const { runtimeFor, open, applySetup, forget } = sessions;

  const app = acp.agent({ name: "ogma" });
  app.onConnect((opened) => {
    connection.client = opened.client;
  });

  app.onRequest(acp.methods.agent.initialize, ({ params }) => {
    connection.capabilities = params.capabilities ?? undefined;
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
      availableCommands: await availableCommands(options.home, cwd),
    };
  });

  const prompt = createPromptHandler(connection, options.home);
  app.onRequest(acp.methods.agent.session.prompt, ({ params, signal }) =>
    prompt(params, signal),
  );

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
    connection.refuseChild(params.sessionId);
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
    await connection.flush();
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
    connection.refuseChild(sessionId);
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
      await connection.flush();
    }
    return { title: updated.title };
  });

  app.onRequest(acp.methods.agent.session.resume, async ({ params }) => {
    const cwd = absolute(params.cwd);
    const setup = await sessionSetup(params);
    connection.refuseChild(params.sessionId);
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
        upTo = await replay(connection, runtime, view, cwd);
        entry.indexed = true;
      } finally {
        await connection.flush();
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
    await connection.flush();
    return {
      configOptions: await configOptions(entry),
      availableCommands: await availableCommands(options.home, cwd),
    };
  });

  app.onRequest(
    acp.methods.agent.session.setConfigOption,
    async ({ params }) => {
      const entry = connection.top(params.sessionId);
      if (params.type !== "id" || typeof params.value !== "string")
        throw invalid("Ogma's options take value IDs");
      await applyConfigOption(entry, params.configId, params.value);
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
    top: (sessionId) => connection.top(sessionId),
    stored,
    runtimeFor,
    configOptions,
    tops,
    settleSteering: sessions.settleSteering,
    send: connection.send,
    retitle: sessions.retitle,
    runtimes: sessions.runtimes,
  });

  return { app, close: sessions.close };
}
