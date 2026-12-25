import { createHash } from "node:crypto";

/** Hex SHA-256 of text or bytes; used for content checks and stable file names. */
export const sha256Hex = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

/** A message for any thrown value, including non-Error rejections. */
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Text shortened to about `limit` characters: 30% from its start and 70% from
 * its end, where commands put their conclusion, with a line between them
 * saying how much is missing.
 */
export function clipMiddle(text: string, limit: number) {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.3);
  return joinClipped(
    text.slice(0, head),
    text.slice(text.length - (limit - head)),
    text.length - limit,
  );
}

/** The two ends of a longer text, neither of which may split a character. */
export function joinClipped(head: string, tail: string, omitted: number) {
  return `${head.replace(/[\uD800-\uDBFF]$/, "")}\n[… ${omitted} characters omitted …]\n${tail.replace(/^[\uDC00-\uDFFF]/, "")}`;
}

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Cancel a pending provider read or close without waiting for its cooperation. */
export async function* abortableStream<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T> {
  signal.throwIfAborted();
  const iterator = source[Symbol.asyncIterator]();
  let rejectPending: ((reason: unknown) => void) | undefined;
  const abort = () => rejectPending?.(signal.reason);
  const wait = <R>(pending: Promise<R>) =>
    new Promise<R>((resolve, reject) => {
      rejectPending = reject;
      Promise.resolve(pending).then(resolve, reject);
      if (signal.aborted) abort();
    });
  signal.addEventListener("abort", abort, { once: true });
  let suspendedAtYield = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await wait(iterator.next());
      rejectPending = undefined;
      signal.throwIfAborted();
      if (next.done) return;
      suspendedAtYield = true;
      yield next.value;
      suspendedAtYield = false;
    }
  } finally {
    try {
      if (signal.aborted || suspendedAtYield)
        await wait(Promise.resolve().then(() => iterator.return?.()));
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}
