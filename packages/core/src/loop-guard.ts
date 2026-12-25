import type { ToolResult } from "./types.ts";

/** Front ends match these texts; they are not failures of the provider. */
export const REPEATED_CALL =
  "Stopped: the model kept making the same tool call";
export const REPEATED_THINKING =
  "Stopped: the model kept thinking the same thing";

const SAME_CALLS = 20;
/** A call this slow is waiting for something, not spinning. */
const WAITING_MS = 2_000;

/**
 * Counts calls in a row with the same tool, arguments and result. Asking
 * again about something that changes is fine, and so is waiting.
 */
export class RepeatedCalls {
  private last = "";
  private count = 0;
  /** Whether the run should stop after this call. */
  add(name: string, args: unknown, result: ToolResult, ms: number) {
    const key = JSON.stringify([name, args, result.text, !!result.isError]);
    if (key !== this.last) {
      this.last = key;
      this.count = 0;
    }
    if (ms < WAITING_MS) this.count++;
    return this.count >= SAME_CALLS;
  }
}

const WINDOW = 32_768;
const EVERY = 512;
const PROBE = 200;
const MIN_REPEATED = 4_000;
const MIN_TIMES = 4;

/** Notices thinking that ends in the same passage over and over. */
export class RepeatedThinking {
  private tail = "";
  private unchecked = 0;
  /** Whether the run should stop after this piece. */
  add(text: string) {
    this.tail = (this.tail + text).slice(-WINDOW);
    this.unchecked += text.length;
    if (this.unchecked < EVERY) return false;
    this.unchecked = 0;
    const { tail } = this;
    if (tail.length < MIN_REPEATED) return false;
    const at = tail.lastIndexOf(tail.slice(-PROBE), tail.length - PROBE - 1);
    if (at < 0) return false;
    const period = tail.length - PROBE - at;
    const length = Math.max(MIN_REPEATED, MIN_TIMES * period);
    // The last `length` characters repeat with this period.
    return (
      length <= tail.length &&
      tail.slice(-length, -period) === tail.slice(period - length)
    );
  }
}
