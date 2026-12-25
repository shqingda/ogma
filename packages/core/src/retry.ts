import type { ProviderAdapter } from "./types.ts";

/** What a provider error says about trying the same request again. */
export type RetryHint = {
  /** Another attempt at the same model may work. */
  retryable?: boolean;
  /** The wait the server asked for. */
  retryAfterMs?: number;
};

export const RETRY_LIMITS = {
  attempts: 6,
  firstDelayMs: 1_000,
  maxDelayMs: 30_000,
  /** A server asking for more than this is not waited for. */
  maxServerDelayMs: 60_000,
  /** No new attempt starts later than this after the first one. */
  totalMs: 15 * 60_000,
};

/**
 * Asks the same model again after a passing failure: a rate limit, overload,
 * outage or dropped connection. Only while the reply has no text yet, so
 * nothing is said twice; thinking alone does not count. Each wait is
 * announced by a `retry` event.
 */
export function withRetry(
  provider: ProviderAdapter,
  limits = RETRY_LIMITS,
): ProviderAdapter {
  return {
    ...provider,
    async *stream(input) {
      const started = Date.now();
      for (let attempt = 1; ; attempt++) {
        let spoke = false;
        try {
          for await (const event of provider.stream(input)) {
            if (event.type !== "thinking") spoke = true;
            yield event;
          }
          return;
        } catch (error) {
          input.signal.throwIfAborted();
          const { retryable, retryAfterMs } = error as RetryHint;
          if (spoke || !retryable || attempt > limits.attempts) throw error;
          if (
            retryAfterMs !== undefined &&
            retryAfterMs > limits.maxServerDelayMs
          )
            throw Object.assign(
              Error(
                `${(error as Error).message} (the server asks to wait ${Math.ceil(retryAfterMs / 1000)} s)`,
              ),
              { unavailable: (error as { unavailable?: boolean }).unavailable },
            );
          const delayMs = Math.max(
            0,
            Math.round(
              retryAfterMs ??
                Math.min(
                  limits.firstDelayMs * 2 ** (attempt - 1),
                  limits.maxDelayMs,
                ),
            ),
          );
          if (Date.now() - started + delayMs > limits.totalMs) throw error;
          yield {
            type: "retry",
            attempt,
            delayMs,
            error: summary((error as Error).message),
          };
          await pause(delayMs, input.signal);
        }
      }
    },
  };
}

/** One short line; an outage often answers with a whole HTML page. */
function summary(message: string) {
  const line = message
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > 200
    ? line.slice(0, 199).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : line;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
