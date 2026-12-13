import * as z from "zod";
import type { Session } from "@ogma/core";
import {
  protocolVersion,
  publicEvent,
  publicSession,
  type Command,
} from "@ogma/protocol";
import {
  HelloParams,
  rpcCapabilities,
  RunCancelParams,
  SteerParams,
} from "@ogma/protocol/contracts";
import { planExecutionPrompt } from "@ogma/runtime/planning";
import type { CommandOutcome } from "./rpc-outcome.ts";
import type { RpcHost } from "./rpc-host.ts";
import { startCompaction, startPrompt } from "./rpc-runs.ts";
import type { ScopeState } from "./rpc-scopes.ts";

const integer = (
  value: unknown,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
) =>
  z
    .number()
    .int()
    .min(0)
    .max(max)
    .parse(value ?? fallback);

/** 一条正在处理的命令。 */
export type CommandContext = {
  command: Command;
  id: string;
  scope: string;
  state: ScopeState;
  params: Command["params"];
  outcome: CommandOutcome;
  /** 命令指定的会话，没有指定就是当前选中的。会检查访问权限。 */
  selected(): Promise<Session>;
  /** 收到命令之后，会话被切换或控制权被收回时抛错。 */
  requireSameSelection(): void;
  /** 客户端断开，或命令排队时被取消，就抛错。 */
  requireUncancelled(): void;
};

/**
 * 执行一条命令，返回响应内容。
 *
 * 每次 `await` 都可能让出执行权，期间用户会切换会话或取消。所以动手之前要再调
 * 一次 `requireSameSelection` 或 `requireUncancelled`，中间不能再有等待。
 */
export async function runCommand(
  host: RpcHost,
  context: CommandContext,
): Promise<unknown> {
  const { runtime, shared, scopes, approvals, workflows } = host;
  const { command, id, scope, state, outcome, params: p } = context;
  const { selected, requireSameSelection, requireUncancelled } = context;
  switch (command.method) {
    case "session.export.file":
      return {
        path: await runtime.exportSession(
          (await selected()).id,
          z.boolean().parse(p.includeThinking ?? false),
        ),
      };
    case "plugins.list": {
      const catalog = {
        items: [...runtime.plugins.commands.keys()]
          .map((name) => ({ name, kind: "command" }))
          .concat(
            [...runtime.plugins.views.keys()].map((name) => ({
              name,
              kind: "view",
            })),
          ),
      };
      if (Buffer.byteLength(JSON.stringify(catalog)) > 256000)
        throw Error("Plugin catalog exceeds display capacity");
      return catalog;
    }
    case "plugins.cancel": {
      const session = await selected();
      requireSameSelection();
      return runtime.pluginRuns.cancel(
        session.id,
        z.string().min(1).max(128).parse(p.invocationId),
        scope,
      );
    }
    case "plugins.invoke": {
      const session = await selected();
      if (state.session?.id !== session.id) throw Error("Session changed");
      requireSameSelection();
      return {
        text: await runtime.invokePlugin(
          session,
          z.string().min(1).max(256).parse(p.name),
          z
            .enum(["command", "view"])
            .parse(
              p.kind ??
                (runtime.plugins.commands.has(String(p.name))
                  ? "command"
                  : "view"),
            ),
          z
            .string()
            .max(100000)
            .parse(p.args ?? ""),
          {
            invocationId: z
              .string()
              .min(1)
              .max(128)
              .parse(p.invocationId ?? id),
            scope,
          },
        ),
      };
    }
    case "tool.manual": {
      const session = await selected();
      if (state.session?.id !== session.id || !state.agent)
        throw Error("Session changed");
      const agent = state.agent;
      const text = z.string().trim().min(1).max(100000).parse(p.command);
      requireSameSelection();
      approvals.owners.set(session.id, scope);
      scopes.own(state.work, agent);
      try {
        const ran = await agent.executeTool(
          "shell",
          {
            command: text,
            unrestricted: z.boolean().parse(p.unrestricted ?? false),
          },
          "!" + text,
          { scope, commandId: id },
        );
        return { isError: ran.isError ?? false };
      } finally {
        scopes.release(scope, state.work, agent);
      }
    }

    case "changes.review.list":
    case "changes.review.diff":
    case "changes.list":
    case "changes.detail":
    case "changes.diff":
    case "changes.rollback":
    case "changes.redo":
    case "execution.hold":
    case "execution.release":
    case "execution.read":
    case "execution.history":
    case "execution.history.detail":
    case "execution.action":
    case "plan.history":
    case "plan.version":
    case "plan.evidence":
    case "plan.read":
    case "plan.set":
    case "questions.read":
    case "questions.draft.read":
    case "questions.draft.save":
    case "questions.respond": {
      const session = await selected();
      if (state.session?.id !== session.id || !state.agent)
        throw Error("Command must target the selected session");
      requireSameSelection();
      requireUncancelled();
      return await workflows.handle(
        command.method,
        p,
        session,
        state.agent,
        scope,
      );
    }
    case "hello": {
      const { protocolVersions } = HelloParams.parse(p);
      if (protocolVersions && !protocolVersions.includes(protocolVersion))
        throw Error(
          `Unsupported protocol version; host supports ${protocolVersion}`,
        );
      return { ...rpcCapabilities(!!shared), hostInstanceId: host.instanceId };
    }
    case "command.receipt":
      return {
        receipt: await runtime.store.commandReceipt({
          ...outcome.key,
          id: z.string().min(1).max(128).parse(p.commandId),
        }),
      };
    case "session.current": {
      if (shared && !state.session) {
        const savedId = await runtime.store.clientView(
          runtime.options.cwd,
          scope,
        );
        if (savedId) {
          const role = await runtime.store.sessionRole(
            runtime.options.cwd,
            savedId,
            scope,
          );
          if (shared.localScope(scope) || role)
            await scopes.bind(scope, state, await runtime.session(savedId));
        }
      }
      const selectedId = state.session?.id;
      if (selectedId) {
        const saved = await runtime.session(selectedId);
        scopes.requireLive(scope, state);
        if (state.session?.id === selectedId) state.session = saved;
      }
      return {
        hostInstanceId: host.instanceId,
        sessionRole: state.session
          ? shared?.localScope(scope)
            ? "owner"
            : (state.role ?? "owner")
          : null,
        revision: state.revision,
        session: state.session ? publicSession(state.session) : null,
        ...(state.agent?.snapshot() ?? {
          busy: false,
          stream: "",
          streamTruncated: false,
          cursor: 0,
          runId: null,
          runStatus: "idle",
        }),
        approvals: approvals.visible(scope, state),
      };
    }
    case "session.create": {
      const session = await runtime.session();
      if (shared)
        await runtime.store.setSessionAccess(
          runtime.options.cwd,
          session.id,
          scope,
          "owner",
        );
      return publicSession(await scopes.bind(scope, state, session));
    }
    case "session.list":
      if (p.allProjects === true && shared && !shared.localScope(scope))
        throw Error("All-project sessions require a local client");
      return (
        await runtime.store.sessions(
          integer(p.offset, 0),
          integer(p.limit, 50, 100),
          p.allProjects === true ? undefined : runtime.options.cwd,
          z.string().max(200).optional().parse(p.query),
          shared && !shared.localScope(scope) ? scope : undefined,
        )
      ).map(publicSession);
    case "session.delete": {
      const session = await selected();
      const deleted = await runtime.deleteSession(session.id);
      for (const [clientScope, view] of scopes.live) {
        if (view.session?.id !== session.id) continue;
        view.unsubscribe?.();
        view.unsubscribe = undefined;
        view.session = undefined;
        view.agent = undefined;
        scopes.send({ type: "session.invalidated", scope: clientScope });
      }
      return deleted;
    }
    case "providers.reload":
    case "permissions.set":
    case "resources.reload":
    case "resources.install":
    case "resources.market":
    case "resources.list": {
      const { configurationRequest } = await import("./rpc-configuration.ts");
      return await configurationRequest(runtime, command.method, p);
    }
    case "permissions.grants":
    case "permissions.revoke": {
      const session = await selected();
      requireUncancelled();
      return command.method === "permissions.grants"
        ? { items: runtime.sessionGrants(session.id) }
        : {
            revoked: runtime.revokeSessionGrants(
              session.id,
              z.optional(z.string().max(2000)).parse(p.key),
            ),
          };
    }
    case "storage.preview":
    case "storage.cleanup": {
      const session = await selected();
      requireUncancelled();
      requireSameSelection();
      return command.method === "storage.preview"
        ? await runtime.previewCleanup(session.id)
        : await runtime.cleanupStorage(
            session.id,
            z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .parse(p.token),
          );
    }
    case "workspace.current":
    case "session.rename":
    case "session.export":
    case "draft.read":
    case "draft.save":
    case "models.list":
    case "model.capabilities":
    case "context.checkpoint":
    case "context.usage":
    case "model.read":
    case "model.set":
    case "model.default":
    case "messages.content":
    case "messages.search":
    case "artifact.read": {
      const { libraryRequest } = await import("./rpc-library.ts");
      const response = await libraryRequest(
        runtime,
        command.method,
        p,
        selected,
      );
      if (["session.rename", "model.set"].includes(command.method)) {
        const updated = await selected();
        for (const [clientScope, view] of scopes.live)
          if (view.session?.id === updated.id) {
            view.session = updated;
            scopes.send({ type: "session.invalidated", scope: clientScope });
          }
      }
      return response;
    }
    case "session.resume":
      return publicSession(await scopes.bind(scope, state, await selected()));
    case "session.forkPoints":
      return { points: await runtime.forkPoints(await selected()) };
    case "session.fork": {
      const session = await selected();
      if ((await runtime.agent(session)).busy)
        throw Error("Stop the run before forking");
      const beforeSeq =
        p.beforeSeq === undefined ? undefined : integer(p.beforeSeq, 1);
      if (beforeSeq !== undefined && beforeSeq < 1)
        throw Error("Invalid branch point");
      const next = await runtime.fork(session, beforeSeq);
      if (shared)
        await runtime.store.setSessionAccess(
          runtime.options.cwd,
          next.id,
          scope,
          "owner",
        );
      return publicSession(await scopes.bind(scope, state, next));
    }
    case "session.compact": {
      const focus = z.string().optional().parse(p.focus);
      const session = await selected();
      const agent = await runtime.agent(session);
      requireUncancelled();
      return startCompaction(host, context, session, agent, focus);
    }
    case "messages.read": {
      const session = await selected();
      if (p.before !== undefined && p.after !== undefined)
        throw Error("Use before or after, not both");
      return await runtime.store.messagePage(session.id, {
        before: p.before === undefined ? undefined : integer(p.before, 0),
        after: p.after === undefined ? undefined : integer(p.after, 0),
        limit: Math.max(1, integer(p.limit, 20, 100)),
        bounded: true,
      });
    }
    case "events.read": {
      const session = await selected();
      const events = (
        await runtime.store.events(
          session.id,
          integer(p.after, 0),
          Math.max(1, integer(p.limit, 200, 1000)),
        )
      ).map(publicEvent);
      const page = [];
      let bytes = 2;
      for (const event of events) {
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (bytes + size > 500000) {
          if (!page.length)
            throw Error(
              "Event exceeds page capacity; use bounded message/artifact content APIs",
            );
          break;
        }
        page.push(event);
        bytes += size;
      }
      return page;
    }
    case "plan.execute": {
      if (!state.session || !state.agent) throw Error("No session selected");
      const approved = await runtime.approvePlan(
        state.session,
        z.string().uuid().parse(p.id),
      );
      requireSameSelection();
      requireUncancelled();
      return startPrompt(host, context, planExecutionPrompt(approved));
    }
    case "prompt":
      return startPrompt(host, context, p.text);
    case "steer": {
      const { text, sessionId, expectedRunId } = SteerParams.parse(p);
      const agent = state.agent;
      if (!agent) throw Error("No session selected");
      if (
        (sessionId !== undefined && state.session?.id !== sessionId) ||
        (expectedRunId !== undefined && sessionId === undefined)
      )
        throw Error("Command must target the selected session");
      if (
        expectedRunId !== undefined &&
        (p.images !== undefined || p.files !== undefined)
      )
        throw Error(
          "Run-bound steering accepts text only; queue attachments as a separate message",
        );
      requireSameSelection();
      requireUncancelled();
      const steeringId = await agent.steer(text, scope, expectedRunId);
      return { steeringId };
    }
    case "cancel":
      scopes.cancel(state);
      return {};
    case "run.cancel": {
      const { sessionId, runId } = RunCancelParams.parse(p);
      const agent = state.agent;
      if (!agent || state.session?.id !== sessionId)
        throw Error("Command must target the selected session");
      const current = agent.snapshot();
      if (
        !current.busy ||
        current.runStatus !== "running" ||
        current.runId !== runId
      )
        throw Error("Run is no longer active; refresh before deciding again");
      // Do not yield between checking the run and aborting it. Scope-wide
      // cancellation could also stop unrelated work in another session.
      agent.cancel();
      await outcome.finish("completed", { sessionId, runId });
      return { accepted: true, runId };
    }
    case "approval.respond": {
      await approvals.respond(
        runtime,
        z.string().parse(p.id),
        scope,
        state,
        () => ({
          allow: z.boolean().parse(p.allow),
          remember: z.optional(z.literal("session")).parse(p.remember),
        }),
      );
      return {};
    }
    case "client.detach": {
      if (p.cancel === true) scopes.cancel(state, false, scope);
      state.unsubscribe?.();
      for (const approval of approvals.pending.values())
        if (approval.scope === scope && (!shared || p.cancel === true))
          approval.finish(false);
      if (shared && p.cancel === true)
        await runtime.store.revokeScope(runtime.options.cwd, scope);
      scopes.live.delete(scope);
      scopes.release(scope, state.work);
      return {};
    }
  }
}
