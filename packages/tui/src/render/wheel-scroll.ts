// Turns mouse wheel events into line counts. Ported from pi-tui 1.5.2 (MIT,
// Copyright (c) 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE).

// Events closer than this are one physical notch (Ghostty sends them ~4 ms
// apart) or a high-resolution source: one line each, no acceleration.
const BURST_GAP_MS = 5;
// A longer pause ends the gesture.
const GESTURE_GAP_MS = 200;
// The average gap that means one line per event; faster scales up.
const REFERENCE_GAP_MS = 100;
const MAX_AUTO_LINES = 6;

/**
 * Local macOS terminals get wheel deltas the OS already accelerated, one
 * event per line. Elsewhere, and over SSH where the client is unknown, one
 * event is usually one notch.
 */
function terminalAcceleratesWheel() {
  const env = process.env;
  return (
    process.platform === "darwin" &&
    env.SSH_CONNECTION === undefined &&
    env.SSH_CLIENT === undefined &&
    env.SSH_TTY === undefined
  );
}

export type WheelScrollLines = number | "auto";

/**
 * In "auto" mode, where the terminal does not accelerate, the count follows
 * the event rate: an isolated notch moves one line, a fast spin up to six.
 */
export class WheelScrollAccelerator {
  private lastTime = Number.NEGATIVE_INFINITY;
  private lastDirection = 0;
  private averageGap: number | undefined;
  private carry = 0;

  constructor(
    private lines: WheelScrollLines = "auto",
    private readonly accelerate = !terminalAcceleratesWheel(),
  ) {}

  setLines(lines: WheelScrollLines) {
    this.lines = lines;
    this.reset();
  }

  /** The positive line count for a wheel event in `direction` at `now` (ms). */
  next(direction: number, now: number) {
    if (this.lines !== "auto") return Number.isFinite(this.lines) ? Math.max(1, Math.floor(this.lines)) : 1;
    if (!this.accelerate) return 1;
    const gap = now - this.lastTime;
    const sameGesture = direction === this.lastDirection && gap <= GESTURE_GAP_MS;
    this.lastTime = now;
    this.lastDirection = direction;
    if (!sameGesture) {
      this.averageGap = undefined;
      this.carry = 0;
      return 1;
    }
    if (gap < BURST_GAP_MS) return 1;
    this.averageGap = this.averageGap === undefined ? gap : (this.averageGap + gap) / 2;
    const lines = Math.min(MAX_AUTO_LINES, Math.max(1, REFERENCE_GAP_MS / this.averageGap)) + this.carry;
    const whole = Math.floor(lines);
    this.carry = lines - whole;
    return whole;
  }

  reset() {
    this.lastTime = Number.NEGATIVE_INFINITY;
    this.lastDirection = 0;
    this.averageGap = undefined;
    this.carry = 0;
  }
}
