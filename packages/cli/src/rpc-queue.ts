import { isControlMethod } from "@ogma/protocol";
import type { ScopeState } from "./rpc-scopes.ts";

/**
 * 决定一条命令何时执行，以及还收不收。
 *
 * - 普通命令按客户端排队，同一客户端的依次执行，不同客户端互不等待。
 * - 控制命令（取消、审批、断开等）不排队，否则要等正在运行的那条结束，
 *   取消就没有意义了。
 *
 * 两类都有条数和字节上限，超过就拒绝，内存不会无限增长。
 */
export class RpcQueue {
  private controlQueued = 0;
  private controlBytes = 0;
  private queued = 0;
  private queuedBytes = 0;

  /** `track` 登记仍在进行的工作，关闭时要等它们写完结果。 */
  constructor(private readonly track: (task: Promise<unknown>) => void) {}

  /** `run` 的参数是排队时的取消次数，控制命令没有。 */
  submit(
    method: string,
    bytes: number,
    state: ScopeState,
    run: (generation?: number) => Promise<void>,
  ) {
    if (isControlMethod(method)) {
      // Durable controls can wait on SQLite. Bound that waiting work while
      // reserving space for cancellation, approval and detach replies.
      const critical = [
        "cancel",
        "run.cancel",
        "plugins.cancel",
        "approval.respond",
        "questions.respond",
        "client.detach",
      ].includes(method);
      if (
        this.controlQueued >= (critical ? 80 : 64) ||
        state.controlQueued >= (critical ? 12 : 8) ||
        this.controlBytes + bytes > (critical ? 2_000_000 : 1_500_000) ||
        state.controlBytes + bytes > (critical ? 1_048_576 : 786_432)
      )
        throw Error("RPC control capacity exceeded");
      this.controlQueued++;
      this.controlBytes += bytes;
      state.controlQueued++;
      state.controlBytes += bytes;
      this.track(
        run().finally(() => {
          this.controlQueued--;
          this.controlBytes -= bytes;
          state.controlQueued--;
          state.controlBytes -= bytes;
        }),
      );
      return;
    }
    if (
      this.queued >= 128 ||
      this.queuedBytes + bytes > 2_000_000 ||
      state.queued >= 32 ||
      state.bytes + bytes > 1_048_576
    )
      throw Error("RPC request queue capacity exceeded");
    this.queued++;
    this.queuedBytes += bytes;
    state.queued++;
    state.bytes += bytes;
    const generation = state.generation;
    state.chain = state.chain
      .then(() => run(generation))
      .finally(() => {
        this.queued--;
        this.queuedBytes -= bytes;
        state.queued--;
        state.bytes -= bytes;
      });
  }
}
