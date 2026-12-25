import type { Message, ToolResult } from "./types.ts";
import { clipMiddle } from "./util.ts";

/**
 * 历史里有调用、没有结果的工具，按调用 ID 给出工具名。
 *
 * 进程在工具执行中途退出时会留下这种记录。它是否生效已经无法判断，
 * 所以调用方补一条“结果未知”，不会自动重做。
 */
export function unresolvedCalls(messages: readonly Message[]) {
  const unresolved = new Map<string, string>();
  for (const m of messages) {
    for (const c of m.toolCalls ?? []) unresolved.set(c.id, c.name);
    if (m.callId) unresolved.delete(m.callId);
  }
  return unresolved;
}

/** 参数读不出来的调用不执行，告诉模型怎么重来。 */
export function unreadableCall(why: string) {
  return `Not run: the arguments were cut off or are not valid JSON (${why}). Send the call again with complete arguments; split a long one into several calls.`;
}

/** 过长结果在历史里的样子：保留头尾，指向完整文件，只带上足够小的普通数据。 */
export function truncatedResult(
  result: ToolResult,
  artifact: string | undefined,
): ToolResult {
  const serializedData = JSON.stringify(result.data);
  const data =
    result.data !== null &&
    typeof result.data === "object" &&
    (Object.getPrototypeOf(result.data) === Object.prototype ||
      Object.getPrototypeOf(result.data) === null) &&
    serializedData !== undefined &&
    Buffer.byteLength(serializedData) <= 8192
      ? result.data
      : undefined;
  return {
    images: result.images,
    text:
      clipMiddle(result.text, 48000) +
      `\n[Output truncated${artifact ? `; complete result: ${artifact}` : ""}]`,
    isError: result.isError,
    data: artifact ? { ...data, artifact } : data,
  };
}
