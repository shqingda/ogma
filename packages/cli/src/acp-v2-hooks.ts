// 客户端自己的 hooks：工具执行前后各问客户端一次，由客户端运行命令。
// 只问在 `initialize` 里声明了 `hooks` 的客户端。
import * as z from "zod";
import { errorMessage } from "@ogma/core/util";
import type { ClientHooks, Runtime } from "@ogma/runtime";
import type { Connection } from "./acp-v2-connection.ts";
import { OGMA_HOOKS, OGMA_META } from "./acp-v2-ogma.ts";

const MAX_RESULT_TEXT = 64 * 1024;
const Before = z.object({ block: z.string().min(1).optional() });
const After = z.object({ note: z.string().optional() });

export function clientHooks(
  connection: Connection,
  runtime: () => Runtime,
): ClientHooks {
  const offered = () => {
    const ours = connection.capabilities?._meta?.[OGMA_META];
    return (ours as { hooks?: unknown } | undefined)?.hooks === true;
  };
  const run = (
    sessionId: string,
    signal: AbortSignal,
    params: Record<string, unknown>,
  ) => {
    if (!connection.client) throw Error("The client is not connected");
    return connection.client.request<unknown>(
      OGMA_HOOKS,
      // 客户端只认识顶层会话，子 agent 的调用算在它头上。
      { sessionId: runtime().approvalAuthority(sessionId), ...params },
      { cancellationSignal: signal, stopWaitingOnCancel: true },
    );
  };
  return {
    async before(tool, args, { sessionId, signal }) {
      if (!offered()) return undefined;
      try {
        const answer = await run(sessionId, signal, {
          event: "tool.before",
          tool,
          arguments: args,
        });
        return Before.parse(answer).block;
      } catch (error) {
        signal.throwIfAborted();
        // 不知道客户端是否会阻止，所以不执行。
        return `The client could not run its hooks, so the tool did not run: ${errorMessage(error)}`;
      }
    },
    async after(tool, args, result, { sessionId, signal }) {
      if (!offered()) return undefined;
      try {
        const answer = await run(sessionId, signal, {
          event: "tool.after",
          tool,
          arguments: args,
          result: {
            text: result.text.slice(0, MAX_RESULT_TEXT),
            isError: result.isError === true,
          },
        });
        return After.parse(answer).note;
      } catch (error) {
        signal.throwIfAborted();
        connection.log(`hooks after ${tool}: ${errorMessage(error)}`);
        return undefined;
      }
    },
  };
}
