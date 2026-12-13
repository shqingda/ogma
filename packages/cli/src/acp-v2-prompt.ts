// `session/prompt`：用户消息写入会话后才回答，响应里带它的 `messageId`。
//
// 三个时间点不要混淆：
// - 进入队列：`enqueuePrompt` 返回，提问已经落盘，前一轮可能还在运行；
// - 写入会话：这一轮开始，`view.held` 里的等待者得到 `messageId`，请求在此回答；
// - 本轮结束：另由 `state_update` 通知，与这个请求无关。
//
// 客户端断线后可以用同一个 `idempotencyKey` 重发：已经写入的直接返回原来的
// ID，还在排队的一起等待，不会执行两次。
import { createHash, randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { errorMessage } from "@ogma/core/util";
import { promptInput } from "./acp.ts";
import { expandCommand } from "./acp-v2-commands.ts";
import { invalid, type Connection } from "./acp-v2-connection.ts";
import { indexKeys } from "./acp-v2-replay.ts";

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

/** The command ID that carries an idempotency key through Ogma's queue. */
function keyCommandId(sessionId: string, key: string) {
  const hex = createHash("sha256")
    .update(`acp-idempotency\0${sessionId}\0${key}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createPromptHandler(
  connection: Connection,
  home: string | undefined,
) {
  /** Keyed prompts not yet inserted, so a retry waits for the same one. */
  const keyed = new Map<string, QueuedPrompt>();
  return async (
    params: acp.PromptRequest,
    signal: AbortSignal,
  ): Promise<acp.PromptResponse> => {
    const entry = connection.top(params.sessionId);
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
    const text = await expandCommand(home, view.cwd, input.text);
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
  };
}
