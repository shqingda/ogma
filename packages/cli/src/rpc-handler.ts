import { rpcReadMethods } from "@ogma/protocol/contracts";
import type { Command } from "@ogma/protocol";
import { errorMessage } from "@ogma/core/util";
import { runCommand, type CommandContext } from "./rpc-commands.ts";
import type { RpcHost } from "./rpc-host.ts";
import { CommandOutcome } from "./rpc-outcome.ts";
import { isMutation } from "./rpc-receipts.ts";
import type { ScopeState } from "./rpc-scopes.ts";

/** 共享主机上只有本机客户端能用：改默认设置、装资源、运行插件和命令。 */
const localOnly: ReadonlySet<string> = new Set([
  "model.default",
  "permissions.set",
  "providers.reload",
  "resources.list",
  "resources.reload",
  "resources.install",
  "resources.market",
  "storage.preview",
  "storage.cleanup",
  "plugins.list",
  "plugins.invoke",
  "plugins.cancel",
  "tool.manual",
  "session.export.file",
]);

/** 只能作用于当前选中会话的命令，另加下面这些前缀的全部方法。 */
const boundToSelection: ReadonlySet<string> = new Set([
  "prompt",
  "steer",
  "cancel",
  "run.cancel",
  "plugins.cancel",
  "tool.manual",
  "plugins.invoke",
]);
const boundFamilies = /^(changes|execution|plan|questions|storage)\./;

/** 响应时工作还没完成，回执由 rpc-runs.ts 在结束时写。 */
const finishesLater: ReadonlySet<string> = new Set([
  "prompt",
  "plan.execute",
  "session.compact",
]);

function commandContext(
  host: RpcHost,
  command: Command,
  state: ScopeState,
  generation: number,
): CommandContext {
  const { runtime, shared, scopes } = host;
  const scope = command.scope ?? "default";
  const p = command.params;
  return {
    command,
    id: command.id,
    scope,
    state,
    params: p,
    outcome: new CommandOutcome(host, command, scope),
    requireSameSelection() {},
    requireUncancelled() {
      scopes.requireLive(scope, state);
      if (state.generation !== generation) throw Error("Request cancelled");
    },
    async selected() {
      const id = p.sessionId ?? state.session?.id;
      if (typeof id !== "string") throw Error("No session selected");
      const session = await runtime.session(id);
      if (shared && !shared.localScope(scope)) {
        const role = await runtime.store.sessionRole(
          runtime.options.cwd,
          session.id,
          scope,
        );
        const read =
          rpcReadMethods.has(command.method) ||
          command.method === "session.resume";
        if (!role || (!read && role === "view"))
          throw Error("Session access denied");
      }
      return session;
    },
  };
}

/** 共享主机的访问检查，并记下命令到达时选中的会话。 */
async function checkSharedAccess({ shared }: RpcHost, context: CommandContext) {
  if (!shared) return;
  const { command, scope, state, params: p } = context;
  if (localOnly.has(command.method) && !shared.localScope(scope))
    throw Error("Only local owner clients can manage host access or defaults");
  if (
    !boundToSelection.has(command.method) &&
    !boundFamilies.test(command.method)
  )
    return;
  const sessionId = state.session?.id,
    agent = state.agent;
  context.requireSameSelection = () => {
    if (
      state.session?.id !== sessionId ||
      state.agent !== agent ||
      (!shared.localScope(scope) &&
        !rpcReadMethods.has(command.method) &&
        state.role !== "owner" &&
        state.role !== "control")
    )
      throw Error(
        "Selection changed or session control revoked while command was pending",
      );
  };
  if (p.sessionId !== undefined && p.sessionId !== state.session?.id)
    throw Error("Command must target the selected session");
  await context.selected();
}

/**
 * 处理一条命令：检查权限，登记回执，执行，写结果，回复。
 *
 * 不会抛错，任何失败都变成给客户端的响应。
 */
export async function handleCommand(
  host: RpcHost,
  command: Command,
  state: ScopeState,
  generation = state.generation,
) {
  const { shared, scopes } = host;
  const context = commandContext(host, command, state, generation);
  const { id, scope, outcome, params: p } = context;
  try {
    scopes.requireLive(scope, state);
    if (shared && !shared.localScope(scope))
      throw Error("Shared host accepts only authenticated local clients");
    await checkSharedAccess(host, context);
    if (isMutation(command.method)) {
      const receipt = await outcome.accept(
        command.method === "session.create"
          ? null
          : typeof p.sessionId === "string"
            ? p.sessionId
            : (state.session?.id ?? null),
      );
      if (receipt) {
        host.send({
          id,
          type: "response",
          scope,
          result: { duplicate: true, receipt },
        });
        return;
      }
      context.requireUncancelled();
    }
    // Controls bypass the ordinary per-scope queue. Receipt persistence can
    // yield to a resume or grant change; never act on the replacement view.
    context.requireSameSelection();
    const result = await runCommand(host, context);
    if (
      outcome.accepted &&
      !outcome.settled &&
      !finishesLater.has(command.method)
    )
      await outcome.finish("completed", { sessionId: state.session?.id });
    host.send({ id, type: "response", scope, result });
  } catch (error) {
    if (outcome.accepted && !outcome.settled) {
      try {
        await outcome.finish("failed", { error: String(error).slice(0, 4096) });
      } catch (storageError) {
        outcome.uncertain(storageError);
      }
    }
    host.send({ id, type: "response", scope, error: errorMessage(error) });
  }
}
