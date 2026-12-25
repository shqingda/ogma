import type { Message } from "./types.ts";
import { clipMiddle } from "./util.ts";

/**
 * What may go from an old result: all of what the model can read again, and
 * the middle of what a command printed, since running it again may not be
 * safe. Results of any other tool stay, such as a subagent's report.
 */
const CLEARABLE: Record<string, "drop" | "clip"> = {
  read_file: "drop",
  list_files: "drop",
  search: "drop",
  semantic_search: "drop",
  git_status: "drop",
  git_diff: "drop",
  shell: "clip",
  terminal_read: "clip",
};
/** Shorter results stay, and commands keep this much. */
const SMALL = 600;
/** So many of the latest results always stay whole. */
const KEEP = 3;

// Some providers use a call ID again in a later reply.
const resultKey = (m: Message) => `${m.callId}:${m.timestamp}`;

/**
 * The results that may be cleared: not the latest few, nor those within the
 * latest `protect` tokens of results, nor any the model has yet to answer.
 */
export function oldResults(
  messages: Message[],
  protect: number,
  tokens: (text: string) => number,
) {
  const found = new Set<string>();
  let kept = 0;
  let recent = 0;
  let answered = false;
  for (const m of messages.toReversed()) {
    answered ||= m.role === "assistant";
    if (m.role !== "tool") continue;
    recent += tokens(m.text);
    if (++kept <= KEEP || recent <= protect || !answered) continue;
    if (m.name && CLEARABLE[m.name] && m.text.length > SMALL)
      found.add(resultKey(m));
  }
  return found;
}

/** The messages with the results named in `cleared` cut down. The same set always gives the same text, so the provider's cache holds. */
export function clearResults(
  messages: Message[],
  cleared: ReadonlySet<string>,
): Message[] {
  if (!cleared.size) return messages;
  const calls = new Map<string, string>();
  return messages.map((m) => {
    for (const call of m.toolCalls ?? [])
      calls.set(call.id, JSON.stringify(call.arguments));
    if (m.role !== "tool" || !m.name || !cleared.has(resultKey(m))) return m;
    if (CLEARABLE[m.name] === "clip")
      return { ...m, text: clipMiddle(m.text, SMALL) };
    const args = clipMiddle(calls.get(m.callId ?? "") ?? "", 300);
    const { images, ...rest } = m;
    return {
      ...rest,
      text: `[Old result cleared to save context: ${m.name} ${args}, ${m.text.length} characters. Call it again if you need its contents.]`,
    };
  });
}
