// RFC 8628 device authorization polling, as pi-ai 1.5.2 does it.

const CANCEL_MESSAGE = "Login cancelled";
const TIMEOUT_MESSAGE = "Device flow timed out";
const SLOW_DOWN_TIMEOUT_MESSAGE =
  "Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again.";
const MINIMUM_INTERVAL_MS = 1000;
// Section 3.2: without an interval the client waits 5 seconds.
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
// Section 3.5: slow_down adds 5 seconds to the interval.
const SLOW_DOWN_INTERVAL_INCREMENT_MS = 5000;

export type PollResult<T> =
  | { status: "complete"; value: T }
  | { status: "pending" }
  | { status: "slow_down"; intervalSeconds?: number }
  | { status: "failed"; message: string };

export function abortableSleep(
  ms: number,
  signal: AbortSignal,
  cancelMessage = CANCEL_MESSAGE,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error(cancelMessage));
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new Error(cancelMessage));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollDeviceCodeFlow<T>(options: {
  intervalSeconds?: number;
  expiresInSeconds?: number;
  waitBeforeFirstPoll?: boolean;
  signal: AbortSignal;
  poll: () => Promise<PollResult<T>>;
}): Promise<T> {
  const deadline =
    typeof options.expiresInSeconds === "number"
      ? Date.now() + options.expiresInSeconds * 1000
      : Number.POSITIVE_INFINITY;
  let intervalMs = Math.max(
    MINIMUM_INTERVAL_MS,
    Math.floor(
      (options.intervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000,
    ),
  );
  let slowDowns = 0;
  if (options.waitBeforeFirstPoll) {
    const remaining = deadline - Date.now();
    if (remaining > 0)
      await abortableSleep(Math.min(intervalMs, remaining), options.signal);
  }
  while (Date.now() < deadline) {
    if (options.signal.aborted) throw new Error(CANCEL_MESSAGE);
    const result = await options.poll();
    if (result.status === "complete") return result.value;
    if (result.status === "failed") throw new Error(result.message);
    if (result.status === "slow_down") {
      slowDowns += 1;
      // Prefer the server's new interval: a client-tracked one can stay too
      // short forever under clock drift.
      const server = result.intervalSeconds;
      intervalMs =
        typeof server === "number" && Number.isFinite(server) && server > 0
          ? Math.max(MINIMUM_INTERVAL_MS, Math.floor(server * 1000))
          : Math.max(
              MINIMUM_INTERVAL_MS,
              intervalMs + SLOW_DOWN_INTERVAL_INCREMENT_MS,
            );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await abortableSleep(Math.min(intervalMs, remaining), options.signal);
  }
  throw new Error(slowDowns > 0 ? SLOW_DOWN_TIMEOUT_MESSAGE : TIMEOUT_MESSAGE);
}
