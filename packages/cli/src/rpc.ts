// 行分隔 JSON 的控制接口，供 `ogma rpc` 和共享主机使用。
//
// 一条命令的路径：读入一行 → rpc-queue.ts 决定何时执行 → rpc-handler.ts 检查权限
// 并登记回执 → rpc-commands.ts 执行。一轮对话和压缩在 rpc-runs.ts 里继续。
// 客户端状态在 rpc-scopes.ts，审批在 rpc-approvals.ts。
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { errorMessage } from "@ogma/core/util";
import { Command, JsonLines, protocolVersion } from "@ogma/protocol";
import { Runtime, type RuntimeOptions } from "@ogma/runtime";
import { RpcApprovals } from "./rpc-approvals.ts";
import { handleCommand } from "./rpc-handler.ts";
import type { RpcHost, SharedRpcOptions } from "./rpc-host.ts";
import { RpcQueue } from "./rpc-queue.ts";
import { RpcScopes } from "./rpc-scopes.ts";
import { RpcWorkflows } from "./rpc-workflows.ts";

export async function serveRpc(
  options: Omit<RuntimeOptions, "approve">,
  transport: { input: Readable; output: Writable; error: Writable } = {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
  },
  shared?: SharedRpcOptions,
) {
  const hostInstanceId = shared?.instanceId ?? randomUUID();
  const pendingEffects = new Set<Promise<unknown>>();
  const track = (task: Promise<unknown>) => {
    pendingEffects.add(task);
    void task.finally(() => pendingEffects.delete(task)).catch(() => {});
  };
  let closed = false;
  let shuttingDown = false;
  const send = (message: Record<string, unknown>) => {
    if (closed) return;
    const line = JSON.stringify({ ...message, hostInstanceId }) + "\n";
    if (
      Buffer.byteLength(line) > 1_048_576 ||
      transport.output.writableLength > 2_000_000
    ) {
      transport.error.write(
        "RPC output capacity exceeded; inspect persisted session state before retrying.\n",
      );
      void shutdown();
      return;
    }
    transport.output.write(line);
  };
  let workflows: RpcWorkflows;
  let approvals: RpcApprovals;
  const runtime = await Runtime.open(
    {
      ...options,
      askUser: (questions, signal, sessionId, scope) =>
        workflows.ask(questions, signal, sessionId, scope),
      approve: (request, signal) => approvals.request(runtime, request, signal),
    },
    shared?.store,
  );
  const scopes = new RpcScopes({
    runtime,
    shared,
    closing: () => shuttingDown,
    send,
  });
  approvals = new RpcApprovals(scopes, shared);
  workflows = new RpcWorkflows(
    runtime,
    hostInstanceId,
    !!shared,
    (sessionId, origin) => {
      // Questions are durable before invalidation. Existing clients reconcile via
      // the usual snapshot path; no question content is added to the event stream.
      for (const [scope] of approvals.recipients(sessionId, origin))
        scopes.send({ type: "session.invalidated", scope });
    },
  );
  runtime.startJobs();
  const host: RpcHost = {
    instanceId: hostInstanceId,
    runtime,
    workflows,
    shared,
    scopes,
    approvals,
    closing: () => shuttingDown,
    send,
    track,
    warn: (text) => void transport.error.write(text),
  };
  const queue = new RpcQueue(track);
  const parser = new JsonLines((raw) => {
    if (shuttingDown) return;
    try {
      const command = Command.parse(raw);
      const state = scopes.open(command.scope ?? "default");
      const bytes = Buffer.byteLength(JSON.stringify(raw));
      queue.submit(command.method, bytes, state, (generation) =>
        handleCommand(host, command, state, generation),
      );
    } catch (error) {
      const rawCommand =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      send({
        id: rawCommand.id,
        type: "response",
        scope:
          typeof rawCommand.scope === "string" ? rawCommand.scope : "default",
        error: errorMessage(error),
      });
    }
  });
  transport.input.on("data", (chunk) => {
    try {
      parser.push(chunk);
    } catch (error) {
      send({ type: "error", error: String(error) });
      void shutdown();
    }
  });
  /**
   * 关闭顺序：停止接收 → 拒绝审批、取消工作 → 等结果写完（最多 5 秒）→
   * 关闭数据库 → 停止输出。结果必须在数据库关闭之前写完。
   */
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    workflows.close();
    for (const a of approvals.pending.values()) a.finish(false);
    for (const state of scopes.live.values()) {
      scopes.cancel(state, true, undefined, true);
      state.unsubscribe?.();
    }
    for (const work of scopes.owned.values())
      for (const operation of work.operations) operation.abort();
    await runtime.close(async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([
          ...pendingEffects,
          ...[...scopes.live.values()].map((state) => state.chain),
        ]),
        new Promise<void>((done) => {
          deadline = setTimeout(done, 5000);
        }),
      ]);
      clearTimeout(deadline);
      await shared?.beforeClose?.();
    });
    closed = true;
    transport.input.destroy();
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
  const onSignal = () => void shutdown();
  transport.input.on("end", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  send({ type: "ready", protocolVersion });
  return {
    close: shutdown,
  };
}
