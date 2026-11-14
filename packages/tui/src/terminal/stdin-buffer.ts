// Splits raw terminal input into one event per key or reply: a chunk may hold
// several keys, and an escape sequence may arrive split across chunks.
// Bracketed pastes arrive whole as one "paste" event; a lone ESC becomes the
// Escape key after a short wait. Ported from pi-tui 1.5.2 (MIT, Copyright (c)
// 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE) and splits the same
// (tests/tui-terminal-parity.test.ts); runs of plain characters are scanned
// in place instead of re-slicing the rest of the buffer per character.
import { EventEmitter } from "node:events";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// OSC 10/11/4 colors, OSC 7501 status, XTVERSION and Kitty graphics replies:
// these may arrive slowly, so an unfinished one never times out into keys.
const TERMINAL_REPLY_HEADER =
  /^\x1b(?:\](?:1[01];|4;\d{1,3};|7501;\?)|P>\||_G(?:[a-z]=\d+,)*[a-z]=\d+;)/;
const MOUSE_SGR = /^<\d+;\d+;\d+[Mm]$/;
const DIGITS = /^\d+$/;
const KITTY_PRINTABLE = /^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/;

type Completeness = "complete" | "incomplete" | "not-escape";

const isControlString = (data: string) =>
  data.startsWith("\x1b]") || data.startsWith("\x1bP") || data.startsWith("\x1b_");

function csiCompleteness(data: string): Completeness {
  if (data.length < 3) return "incomplete";
  const payload = data.slice(2);
  const last = payload[payload.length - 1]!;
  const code = last.charCodeAt(0);
  if (code < 0x40 || code > 0x7e) return "incomplete";
  if (!payload.startsWith("<")) return "complete";
  // SGR mouse: <button;x;y then M or m.
  if (MOUSE_SGR.test(payload)) return "complete";
  if (last === "M" || last === "m") {
    const parts = payload.slice(1, -1).split(";");
    if (parts.length === 3 && parts.every((part) => DIGITS.test(part))) return "complete";
  }
  return "incomplete";
}

function completeness(data: string): Completeness {
  if (!data.startsWith(ESC)) return "not-escape";
  if (data.length === 1) return "incomplete";
  const kind = data[1];
  if (kind === "[") {
    // Old X10 mouse: ESC [ M and three bytes.
    if (data[2] === "M") return data.length >= 6 ? "complete" : "incomplete";
    return csiCompleteness(data);
  }
  if (kind === "]") return data.endsWith("\x1b\\") || data.endsWith("\x07") ? "complete" : "incomplete";
  if (kind === "P" || kind === "_") return data.endsWith("\x1b\\") ? "complete" : "incomplete";
  if (kind === "O") return data.length >= 3 ? "complete" : "incomplete";
  return "complete";
}

function kittyPrintableCodepoint(sequence: string) {
  const match = KITTY_PRINTABLE.exec(sequence);
  if (!match) return undefined;
  const codepoint = Number.parseInt(match[1]!, 10);
  return codepoint >= 32 ? codepoint : undefined;
}

/** The complete keys and replies at the start of `buffer`, and what is left unfinished. */
export function extractCompleteSequences(buffer: string) {
  const sequences: string[] = [];
  let pos = 0;
  const length = buffer.length;
  while (pos < length) {
    if (buffer.charCodeAt(pos) !== 0x1b) {
      // Plain characters, one UTF-16 unit each, up to the next ESC.
      const next = buffer.indexOf(ESC, pos);
      const end = next === -1 ? length : next;
      for (; pos < end; pos++) sequences.push(buffer[pos]!);
      continue;
    }
    const remaining = buffer.slice(pos);
    const terminalReply = isControlString(remaining) && TERMINAL_REPLY_HEADER.test(remaining);
    let seqEnd = 1;
    while (seqEnd <= remaining.length) {
      if (terminalReply && seqEnd > 2) {
        const char = remaining[seqEnd - 1];
        // CAN or SUB abort a control string; an ESC not starting ST ends it early.
        if (char === "\x18" || char === "\x1a") {
          pos += seqEnd;
          break;
        }
        if (char === ESC && seqEnd < remaining.length && remaining[seqEnd] !== "\\") {
          pos += seqEnd - 1;
          break;
        }
      }
      const candidate = remaining.slice(0, seqEnd);
      const status = completeness(candidate);
      if (status === "incomplete") {
        seqEnd++;
        continue;
      }
      // ESC ESC before a sequence introducer is Escape, then that sequence.
      if (status === "complete" && candidate === "\x1b\x1b") {
        const next = remaining[seqEnd];
        if (next === "[" || next === "]" || next === "O" || next === "P" || next === "_") {
          sequences.push(ESC);
          pos += 1;
          break;
        }
      }
      sequences.push(candidate);
      pos += seqEnd;
      break;
    }
    if (seqEnd > remaining.length) return { sequences, remainder: remaining };
  }
  return { sequences, remainder: "" };
}

export type StdinBufferOptions = {
  /** How long to wait for the rest of a split sequence. */
  timeout?: number;
  /** How long to wait after a lone ESC before it is the Escape key. */
  escapeTimeout?: number;
};

export declare interface StdinBuffer {
  on(event: "data", listener: (sequence: string) => void): this;
  on(event: "paste", listener: (content: string) => void): this;
}

export class StdinBuffer extends EventEmitter {
  private buffer = "";
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private readonly timeoutMs: number;
  private readonly escapeTimeoutMs: number;
  private pasteMode = false;
  private pasteBuffer = "";
  // Some terminals send a Kitty CSI-u key and then the same character raw; drop the echo.
  private pendingKittyPrintableCodepoint: number | undefined;

  constructor(options: StdinBufferOptions = {}) {
    super();
    this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
    this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
  }

  process(data: string | Buffer) {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    let text: string;
    if (Buffer.isBuffer(data)) {
      // A single high byte is a legacy meta key: ESC and the byte less 128.
      text = data.length === 1 && data[0]! > 127 ? `\x1b${String.fromCharCode(data[0]! - 128)}` : data.toString();
    } else text = data;
    if (text.length === 0 && this.buffer.length === 0) {
      this.emitDataSequence("");
      return;
    }
    this.buffer += text;
    if (this.pasteMode) {
      this.pasteBuffer += this.buffer;
      this.buffer = "";
      this.finishPaste();
      return;
    }
    const start = this.buffer.indexOf(PASTE_START);
    if (start !== -1) {
      if (start > 0)
        for (const sequence of extractCompleteSequences(this.buffer.slice(0, start)).sequences)
          this.emitDataSequence(sequence);
      this.pendingKittyPrintableCodepoint = undefined;
      this.pasteMode = true;
      this.pasteBuffer = this.buffer.slice(start + PASTE_START.length);
      this.buffer = "";
      this.finishPaste();
      return;
    }
    const result = extractCompleteSequences(this.buffer);
    this.buffer = result.remainder;
    for (const sequence of result.sequences) this.emitDataSequence(sequence);
    if (this.buffer.length === 0 || TERMINAL_REPLY_HEADER.test(this.buffer)) return;
    const timeoutMs = this.buffer === ESC ? this.escapeTimeoutMs : this.timeoutMs;
    this.timeout = setTimeout(() => {
      for (const sequence of this.flush()) {
        // An unfinished control string is ESC and its introducer, then plain input.
        if (sequence.length > 2 && isControlString(sequence)) {
          this.emitDataSequence(sequence.slice(0, 2));
          this.process(sequence.slice(2));
        } else this.emitDataSequence(sequence);
      }
    }, timeoutMs);
  }

  private finishPaste() {
    const end = this.pasteBuffer.indexOf(PASTE_END);
    if (end === -1) return;
    const content = this.pasteBuffer.slice(0, end);
    const remaining = this.pasteBuffer.slice(end + PASTE_END.length);
    this.pasteMode = false;
    this.pasteBuffer = "";
    this.pendingKittyPrintableCodepoint = undefined;
    this.emit("paste", content);
    if (remaining.length > 0) this.process(remaining);
  }

  private emitDataSequence(sequence: string) {
    const raw = sequence.length === 1 ? sequence.codePointAt(0) : undefined;
    if (raw !== undefined && raw === this.pendingKittyPrintableCodepoint) {
      this.pendingKittyPrintableCodepoint = undefined;
      return;
    }
    this.pendingKittyPrintableCodepoint = kittyPrintableCodepoint(sequence);
    this.emit("data", sequence);
  }

  /** What is buffered, as one sequence, now. */
  flush(): string[] {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    if (this.buffer.length === 0) return [];
    const sequences = [this.buffer];
    this.buffer = "";
    this.pendingKittyPrintableCodepoint = undefined;
    return sequences;
  }

  clear() {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    this.buffer = "";
    this.pasteMode = false;
    this.pasteBuffer = "";
    this.pendingKittyPrintableCodepoint = undefined;
  }

  getBuffer() {
    return this.buffer;
  }

  destroy() {
    this.clear();
  }
}
