import { randomUUID } from "node:crypto";
import type { Command } from "@ogma/protocol";
import { commandDigest } from "./rpc-receipts.ts";
import type { RpcHost } from "./rpc-host.ts";

/**
 * 一条有副作用的命令的回执。
 *
 * 动手之前先记下“已接受”，做完再写结果。客户端断线后用同一个 ID 重发，得到的是
 * 已有的回执，命令不会执行两次。只有“已接受”、没有结果，说明主机中途退出，
 * 是否生效无法判断，需要用户检查。
 */
export class CommandOutcome {
  readonly key: {
    workspace: string;
    scope: string;
    id: string;
    hostInstanceId: string;
  };
  /** 压缩在响应之后继续，用它对应完成通知。 */
  readonly operationId: string | undefined;
  accepted = false;
  settled = false;

  constructor(
    private readonly host: RpcHost,
    private readonly command: Command,
    private readonly scope: string,
  ) {
    this.key = {
      workspace: host.runtime.options.cwd,
      scope,
      id: command.id,
      hostInstanceId: host.instanceId,
    };
    this.operationId =
      command.method === "session.compact" ? randomUUID() : undefined;
  }

  /** 登记命令。以前登记过就返回原来的回执。 */
  async accept(sessionId: string | null) {
    const claim = await this.host.runtime.store.acceptCommand({
      ...this.key,
      method: this.command.method,
      digest: commandDigest(this.command),
      sessionId,
      operationId: this.operationId,
    });
    if (!claim.inserted) return claim.receipt;
    this.accepted = true;
    return undefined;
  }

  async finish(
    status: "completed" | "failed",
    fields: { sessionId?: string; runId?: string; error?: string } = {},
  ) {
    await this.host.runtime.store.finishCommand({
      ...this.key,
      status,
      operationId: this.operationId,
      ...fields,
    });
    this.settled = true;
  }

  /** 结果没能写下来。告诉客户端结果未知，不能当作失败去重试。 */
  uncertain(error: unknown) {
    this.host.warn(
      "Could not persist RPC command outcome; query receipt before any new attempt.\n",
    );
    this.host.send({
      type: "error",
      scope: this.scope,
      commandId: this.command.id,
      error: `Command outcome unknown: ${String(error).slice(0, 4096)}`,
    });
  }
}
