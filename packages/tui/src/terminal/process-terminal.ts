// The real terminal on process.stdin/stdout: raw mode, bracketed paste,
// Kitty keyboard protocol negotiation (falling back to xterm
// modifyOtherKeys), Shift+Enter in macOS Terminal.app, progress and program
// status reports, and restoring the terminal on exit. Ported from pi-tui
// 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE)
// and writes the same sequences (tests/tui-terminal-parity.test.ts). Ogma runs
// on macOS and Linux, so pi-tui's Windows console paths are left out.
import * as fs from "node:fs";
import * as path from "node:path";
import { setKittyProtocolActive } from "../input/keys.ts";
import {
  formatProgramStatus,
  isProgramStatusReply,
  PROGRAM_STATUS_QUERY,
  replaceControlCharacters,
  type ProgramStatus,
} from "./program-status.ts";
import { isShiftPressed } from "./shift-state.ts";
import { StdinBuffer } from "./stdin-buffer.ts";

/** What the render loop needs from a terminal. */
export interface Terminal {
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  /** From a process exit handler when stop() did not run: `before`, this terminal's resets, `after`. */
  restoreOnExit?(before: string, after: string): void;
  /** Drain input before exiting, so late Kitty key releases don't reach the shell. */
  drainInput(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  get columns(): number;
  get rows(): number;
  get kittyProtocolActive(): boolean;
  moveBy(lines: number): void;
  hideCursor(): void;
  showCursor(): void;
  clearLine(): void;
  clearFromCursor(): void;
  clearScreen(): void;
  setTitle(title: string): void;
  setProgress(active: boolean): void;
  setProgramStatus(status: ProgramStatus): void;
}

const PROGRESS_KEEPALIVE_MS = 1000;
const PROGRESS_ACTIVE = "\x1b]9;4;3\x07";
const PROGRESS_CLEAR = "\x1b]9;4;0\x07";
const SHIFT_ENTER = "\x1b[13;2u";
// 1 disambiguate escape codes, 2 report press/repeat/release, 4 report alternate keys.
const KITTY_FLAGS = 7;
const NEGOTIATION_FRAGMENT_TIMEOUT_MS = 150;
// Request the flags, then query them; DA1 after it is the sentinel for terminals without Kitty.
const KITTY_QUERY = `\x1b[>${KITTY_FLAGS}u\x1b[?u`;
const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";
const KITTY_FLAGS_REPLY = /^\x1b\[\?(\d+)u$/;
const DEVICE_ATTRIBUTES_REPLY = /^\x1b\[\?[\d;]*c$/;
const NEGOTIATION_PREFIX = /^\x1b\[\?[\d;]*$/;

type Negotiation = { type: "kitty-flags"; flags: number } | { type: "device-attributes" };

export function parseKeyboardProtocolNegotiationSequence(sequence: string): Negotiation | undefined {
  const flags = KITTY_FLAGS_REPLY.exec(sequence);
  if (flags) return { type: "kitty-flags", flags: Number.parseInt(flags[1]!, 10) };
  if (DEVICE_ATTRIBUTES_REPLY.test(sequence)) return { type: "device-attributes" };
  return undefined;
}

const isNegotiationPrefix = (sequence: string) =>
  sequence === "\x1b[" || NEGOTIATION_PREFIX.test(sequence);

export const isAppleTerminalSession = () =>
  process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";

/** Ask for fresh dimensions with SIGWINCH: they go stale while suspended. Best effort. */
export function refreshTerminalDimensions() {
  if (process.pid <= 0) return;
  try {
    process.kill(process.pid, "SIGWINCH");
  } catch {
    // Some sandboxes refuse kill(2); keep the old size.
  }
}

// Some Terminal.app setups send ESC CR (Alt+Enter) for Shift+Enter.
const isShiftEnterCandidate = (data: string) => data === "\r" || data === "\x1b\r";

/** Enter while Shift is held, in a terminal that sends the same bytes for both, is Shift+Enter. */
export function normalizeNativeShiftEnterInput(data: string, detect: boolean, shiftPressed: boolean) {
  return detect && shiftPressed && isShiftEnterCandidate(data) ? SHIFT_ENTER : data;
}

const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const DEFAULT_SSH_ESCAPE_TIMEOUT_MS = 100;

/**
 * How long a lone ESC waits for the rest of a sequence before it is the
 * Escape key: legacy Alt+key is ESC and a key, so slow links wait longer.
 * OGMA_ESC_TIMEOUT overrides it.
 */
export function resolveEscapeTimeoutMs(env: NodeJS.ProcessEnv = process.env) {
  const configured = Number(env.OGMA_ESC_TIMEOUT);
  if (Number.isFinite(configured) && configured > 0) return configured;
  return env.SSH_CONNECTION || env.SSH_TTY ? DEFAULT_SSH_ESCAPE_TIMEOUT_MS : DEFAULT_ESCAPE_TIMEOUT_MS;
}

/** OGMA_TUI_WRITE_LOG: a file, or a directory for one timestamped file per run. */
function writeLogPath() {
  const target = process.env.OGMA_TUI_WRITE_LOG || "";
  if (!target) return "";
  try {
    if (fs.statSync(target).isDirectory()) {
      const now = new Date();
      const pad = (value: number) => String(value).padStart(2, "0");
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
      return path.join(target, `tui-${stamp}-${process.pid}.log`);
    }
  } catch {
    // Not a directory: a file path.
  }
  return target;
}

export class ProcessTerminal implements Terminal {
  private wasRaw = false;
  private inputHandler?: (data: string) => void;
  private resizeHandler?: () => void;
  private kittyActive = false;
  private modifyOtherKeysActive = false;
  private keyboardProtocolPushed = false;
  /** DA1 replies owed to keyboard queries; later ones answer other queries and pass through. */
  private pendingDeviceAttributes = 0;
  private negotiationBuffer = "";
  private negotiationFlushTimer?: ReturnType<typeof setTimeout>;
  private stdinBuffer?: StdinBuffer;
  private stdinDataHandler?: (data: string | Buffer) => void;
  private progressInterval?: ReturnType<typeof setInterval>;
  /** Latest program status, kept across stop() so start() reports it again. */
  private programStatus?: ProgramStatus;
  /** The terminal confirmed OSC 7501 since start(), or OGMA_PROGRAM_STATUS=1. */
  private programStatusSupported = false;
  /** The support query is out and its DA1 sentinel has not arrived. */
  private programStatusQueryPending = false;
  private readonly writeLog = writeLogPath();

  get kittyProtocolActive() {
    return this.kittyActive;
  }

  start(onInput: (data: string) => void, onResize: () => void) {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
    this.wasRaw = process.stdin.isRaw || false;
    process.stdin.setRawMode?.(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    // Bracketed paste: the terminal wraps pastes in ESC[200~ … ESC[201~.
    process.stdout.write("\x1b[?2004h");
    process.stdout.on("resize", onResize);
    refreshTerminalDimensions();
    this.queryKeyboardProtocol();
  }

  /** One event per key or reply, after the terminal's protocol replies are taken out. */
  private setupStdinBuffer() {
    const buffer = new StdinBuffer({ escapeTimeout: resolveEscapeTimeoutMs() });
    buffer.on("data", (sequence) => {
      if (isProgramStatusReply(sequence)) {
        if (this.programStatusQueryPending) {
          this.programStatusQueryPending = false;
          this.programStatusSupported = true;
          this.writeProgramStatus();
        }
        return;
      }
      const negotiation = this.readNegotiation(sequence);
      if (negotiation === "pending") {
        this.scheduleNegotiationFlush(); // The rest of a split reply follows shortly.
        return;
      }
      if (negotiation && this.handleNegotiation(negotiation.parsed)) return;
      this.forwardInput(negotiation?.sequence ?? sequence);
    });
    // The editor expects pastes with their bracketed paste markers.
    buffer.on("paste", (content) => this.inputHandler?.(`\x1b[200~${content}\x1b[201~`));
    this.stdinBuffer = buffer;
    this.stdinDataHandler = (data) => buffer.process(data);
  }

  /**
   * Request the Kitty flags and query them, with DA1 as a sentinel: a DA1
   * reply before any flags means no Kitty protocol, so modifyOtherKeys is
   * enabled instead, without a startup timeout. The OSC 7501 query shares
   * the sentinel; OGMA_PROGRAM_STATUS=1 or 0 skips it.
   */
  private queryKeyboardProtocol() {
    this.setupStdinBuffer();
    process.stdin.on("data", this.stdinDataHandler!);
    this.keyboardProtocolPushed = true;
    this.pendingDeviceAttributes += 1;
    this.clearNegotiationBuffer();
    const override = process.env.OGMA_PROGRAM_STATUS;
    this.programStatusSupported = override === "1";
    this.programStatusQueryPending = override !== "1" && override !== "0";
    const statusQuery = this.programStatusQueryPending ? PROGRAM_STATUS_QUERY : "";
    process.stdout.write(`${KITTY_QUERY}${statusQuery}${DEVICE_ATTRIBUTES_QUERY}`);
    this.writeProgramStatus();
  }

  private handleNegotiation(negotiation: Negotiation) {
    this.clearNegotiationBuffer();
    if (negotiation.type === "device-attributes") {
      if (this.pendingDeviceAttributes === 0) return false;
      this.pendingDeviceAttributes -= 1;
      // The last owed DA1 answers the latest query, which got no status reply first.
      if (this.pendingDeviceAttributes === 0) this.programStatusQueryPending = false;
    }
    if (negotiation.type === "kitty-flags") {
      if (negotiation.flags !== 0) {
        this.disableModifyOtherKeys();
        if (!this.kittyActive) {
          this.kittyActive = true;
          setKittyProtocolActive(true);
        }
      } else this.enableModifyOtherKeys();
      return true;
    }
    if (!this.kittyActive) this.enableModifyOtherKeys();
    return true;
  }

  /** The negotiation reply in `sequence` (reassembled when split), or "pending" for a prefix. */
  private readNegotiation(sequence: string) {
    if (this.negotiationBuffer) {
      const buffered = this.negotiationBuffer + sequence;
      const parsed = parseKeyboardProtocolNegotiationSequence(buffered);
      if (parsed) {
        this.clearNegotiationBuffer();
        return { parsed, sequence: buffered };
      }
      if (isNegotiationPrefix(buffered)) {
        this.setNegotiationBuffer(buffered);
        return "pending" as const;
      }
      this.flushNegotiationBufferAsInput();
    }
    const parsed = parseKeyboardProtocolNegotiationSequence(sequence);
    if (parsed) return { parsed, sequence };
    if (isNegotiationPrefix(sequence)) {
      this.setNegotiationBuffer(sequence);
      return "pending" as const;
    }
    return undefined;
  }

  private setNegotiationBuffer(sequence: string) {
    this.clearNegotiationFlushTimer();
    this.negotiationBuffer = sequence;
  }

  private clearNegotiationBuffer() {
    this.clearNegotiationFlushTimer();
    this.negotiationBuffer = "";
  }

  private flushNegotiationBufferAsInput() {
    if (!this.negotiationBuffer) return;
    const sequence = this.negotiationBuffer;
    this.clearNegotiationBuffer();
    this.forwardInput(sequence);
  }

  private scheduleNegotiationFlush() {
    if (!this.negotiationBuffer || this.negotiationFlushTimer) return;
    this.negotiationFlushTimer = setTimeout(() => {
      this.negotiationFlushTimer = undefined;
      this.flushNegotiationBufferAsInput();
    }, NEGOTIATION_FRAGMENT_TIMEOUT_MS);
  }

  private clearNegotiationFlushTimer() {
    if (!this.negotiationFlushTimer) return;
    clearTimeout(this.negotiationFlushTimer);
    this.negotiationFlushTimer = undefined;
  }

  private forwardInput(sequence: string) {
    if (!this.inputHandler) return;
    const detect = isShiftEnterCandidate(sequence) && isAppleTerminalSession();
    this.inputHandler(normalizeNativeShiftEnterInput(sequence, detect, detect && isShiftPressed()));
  }

  private enableModifyOtherKeys() {
    if (this.kittyActive || this.modifyOtherKeysActive) return;
    process.stdout.write("\x1b[>4;2m");
    this.modifyOtherKeysActive = true;
  }

  private disableModifyOtherKeys() {
    if (!this.modifyOtherKeysActive) return;
    process.stdout.write("\x1b[>4;0m");
    this.modifyOtherKeysActive = false;
  }

  /** Pop the Kitty protocol: further key releases would arrive as escape sequences. */
  private popKeyboardProtocol() {
    const pushed = this.keyboardProtocolPushed || this.kittyActive;
    this.clearNegotiationBuffer();
    if (pushed) {
      process.stdout.write("\x1b[<u");
      this.keyboardProtocolPushed = false;
      this.kittyActive = false;
      setKittyProtocolActive(false);
    }
    this.disableModifyOtherKeys();
  }

  async drainInput(maxMs = 1000, idleMs = 50) {
    this.popKeyboardProtocol();
    const previousHandler = this.inputHandler;
    this.inputHandler = undefined;
    let lastDataTime = Date.now();
    const onData = () => {
      lastDataTime = Date.now();
    };
    process.stdin.on("data", onData);
    const endTime = Date.now() + maxMs;
    try {
      for (;;) {
        const now = Date.now();
        const timeLeft = endTime - now;
        if (timeLeft <= 0 || now - lastDataTime >= idleMs) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, timeLeft)));
      }
    } finally {
      process.stdin.removeListener("data", onData);
      this.inputHandler = previousHandler;
    }
  }

  stop() {
    if (this.clearProgressInterval()) process.stdout.write(PROGRESS_CLEAR);
    // No status while stopped (exited or suspended); start() reports it again.
    if (this.programStatusSupported && this.programStatus)
      process.stdout.write(formatProgramStatus({ state: "clear" }));
    this.programStatusSupported = false;
    this.programStatusQueryPending = false;
    process.stdout.write("\x1b[?2004l");
    this.popKeyboardProtocol();
    this.stdinBuffer?.destroy();
    this.stdinBuffer = undefined;
    if (this.stdinDataHandler) {
      process.stdin.removeListener("data", this.stdinDataHandler);
      this.stdinDataHandler = undefined;
    }
    this.inputHandler = undefined;
    if (this.resizeHandler) {
      process.stdout.removeListener("resize", this.resizeHandler);
      this.resizeHandler = undefined;
    }
    // Pause first, so buffered input (Ctrl+D) is not read again after raw
    // mode ends: over SSH it could close the parent shell.
    process.stdin.pause();
    process.stdin.setRawMode?.(this.wasRaw);
  }

  restoreOnExit(before: string, after: string) {
    let sequence = before;
    if (this.progressInterval) sequence += PROGRESS_CLEAR;
    sequence += "\x1b[?2004l";
    if (this.keyboardProtocolPushed || this.kittyActive) sequence += "\x1b[<u";
    if (this.modifyOtherKeysActive) sequence += "\x1b[>4;0m";
    sequence += after;
    try {
      // Synchronous: an exit handler cannot wait for process.stdout.
      fs.writeSync(process.stdout.fd, sequence);
    } catch {
      // The terminal may be gone.
    }
  }

  write(data: string) {
    process.stdout.write(data);
    if (this.writeLog)
      try {
        fs.appendFileSync(this.writeLog, data, { encoding: "utf8" });
      } catch {
        // Logging is best effort.
      }
  }

  get columns() {
    return process.stdout.columns || Number(process.env.COLUMNS) || 80;
  }

  get rows() {
    return process.stdout.rows || Number(process.env.LINES) || 24;
  }

  moveBy(lines: number) {
    if (lines > 0) process.stdout.write(`\x1b[${lines}B`);
    else if (lines < 0) process.stdout.write(`\x1b[${-lines}A`);
  }

  hideCursor() {
    process.stdout.write("\x1b[?25l");
  }

  showCursor() {
    process.stdout.write("\x1b[?25h");
  }

  clearLine() {
    process.stdout.write("\x1b[K");
  }

  clearFromCursor() {
    process.stdout.write("\x1b[J");
  }

  clearScreen() {
    process.stdout.write("\x1b[2J\x1b[H");
  }

  /** OSC 0 window title; a BEL or ESC in it would end the sequence early. */
  setTitle(title: string) {
    process.stdout.write(`\x1b]0;${replaceControlCharacters(title)}\x07`);
  }

  setProgramStatus(status: ProgramStatus) {
    this.programStatus = status.state === "clear" ? undefined : status;
    if (this.programStatusSupported) process.stdout.write(formatProgramStatus(status));
  }

  private writeProgramStatus() {
    if (this.programStatusSupported && this.programStatus)
      process.stdout.write(formatProgramStatus(this.programStatus));
  }

  /** OSC 9;4 indeterminate progress, renewed every second while active. */
  setProgress(active: boolean) {
    if (active) {
      process.stdout.write(PROGRESS_ACTIVE);
      this.progressInterval ??= setInterval(
        () => process.stdout.write(PROGRESS_ACTIVE),
        PROGRESS_KEEPALIVE_MS,
      );
    } else {
      this.clearProgressInterval();
      process.stdout.write(PROGRESS_CLEAR);
    }
  }

  private clearProgressInterval() {
    if (!this.progressInterval) return false;
    clearInterval(this.progressInterval);
    this.progressInterval = undefined;
    return true;
  }
}
