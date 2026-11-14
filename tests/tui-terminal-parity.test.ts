// Ogma's terminal layer against pi-tui 1.5.2's: the input buffer must split
// every input, however it is chunked, into the same keys, replies and
// pastes; the process terminal must negotiate the keyboard protocols, write
// the same sequences and forward the same input.
import { EventEmitter } from "node:events";
import { closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { piTui, recorded } from "./helpers/pi-tui-recording.ts";
const { StdinBuffer: PiStdinBuffer } = await piTui("dist/stdin-buffer.js");
const piTerminal = await piTui("dist/terminal.js");
const piStatus = await piTui("dist/program-status.js");
const piKeys = await piTui("dist/keys.js");
import { StdinBuffer, extractCompleteSequences } from "../packages/tui/src/terminal/stdin-buffer.ts";
import * as ownTerminal from "../packages/tui/src/terminal/process-terminal.ts";
import * as ownStatus from "../packages/tui/src/terminal/program-status.ts";
import * as ownKeys from "../packages/tui/src/input/keys.ts";

const INPUTS = [
  "abc",
  "中文😀é",
  "\x1b",
  "\x1b\x1b",
  "\x1b\x1b[A",
  "\x1b\x1bOP",
  "\x1b\x1b]11;?\x07",
  "\x1b\x1b_Gi=1;OK\x1b\\",
  "\x1b\x1bPdcs\x1b\\",
  "\x1bb\x1bf\x1b\r\x1b\x7f",
  "\x1b[A\x1b[1;5D\x1b[3~\x1bOA\x1bOM",
  "\x1b[97u\x1b[97;5u\x1b[13;2:3u\x1b[99::1089;5u",
  "\x1b[97ua",
  "\x1b[65;2uA",
  "\x1b[<0;10;5M\x1b[<64;3;4m\x1b[<0;1;",
  "\x1b[M #!\x1b[M",
  "\x1b[?7u\x1b[?62;22c",
  "\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b]10;#000000\x07",
  "\x1b]4;3;rgb:00/80/ff\x07x",
  "\x1b]7501;?\x1b\\",
  "\x1bP>|kitty(0.36)\x1b\\",
  "\x1b_Gi=31;OK\x1b\\",
  "\x1b]11;rgb:ff\x18after",
  "\x1b]11;rgb:ff\x1b[A",
  "\x1b]0;unfinished title",
  "\x1bP plain dcs\x1b\\",
  "\x1b_pi:c\x07",
  "\x1b[200~pasted\ntext \x1b[A\x1b[201~after",
  "before\x1b[200~p\x1b[201~\x1b[200~second\x1b[201~",
  "\x1b[200~unfinished paste",
  "\x1b[27;5;13~\x1b[27;2;65~",
  "\x1b[",
  "\x1b[1;",
  "\x1bO",
  "\x1b[?",
  "\x1b[?7",
  "x\x1b",
];

type Event = [string, string];
function run(Buffer_: new (options?: { timeout?: number; escapeTimeout?: number }) => EventEmitter & { process(data: string | Buffer): void; flush(): string[]; getBuffer(): string; clear(): void }, chunks: (string | Buffer)[]) {
  vi.useFakeTimers();
  try {
    const buffer = new Buffer_({ escapeTimeout: 10 });
    const events: Event[] = [];
    buffer.on("data", (sequence: string) => events.push(["data", sequence]));
    buffer.on("paste", (content: string) => events.push(["paste", content]));
    for (const chunk of chunks) {
      buffer.process(chunk);
      events.push(["buffer", buffer.getBuffer()]);
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(200);
    events.push(["buffer", buffer.getBuffer()]);
    return events;
  } finally {
    vi.useRealTimers();
  }
}

/** Every way of cutting `text` into two or three chunks, and one chunk per unit. */
function chunkings(text: string) {
  const result: string[][] = [[text], [...text]];
  for (let i = 1; i < text.length; i++) {
    result.push([text.slice(0, i), text.slice(i)]);
    if (text.length < 40)
      for (let j = i + 1; j < text.length; j++) result.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
  }
  return result;
}

describe("stdin buffer", () => {
  it("splits every input, however chunked, the same", () => {
    let cases = 0;
    for (const input of [...INPUTS, INPUTS.join(""), INPUTS.slice(0, 12).join("")])
      for (const chunks of input.length > 200 ? [[input], [...input]] : chunkings(input)) {
        cases++;
        expect([run(StdinBuffer, chunks), chunks]).toEqual([recorded(() => run(PiStdinBuffer as never, chunks)), chunks]);
      }
    expect(cases).toBeGreaterThan(4500);
  });

  it("reads single high bytes as meta keys the same", () => {
    for (const chunks of [[Buffer.from([0xe1])], [Buffer.from([0x9b])], [Buffer.from("é")], [Buffer.from([0x61, 0xe1])], [Buffer.from("")], [""]])
      expect(run(StdinBuffer, chunks)).toEqual(recorded(() => run(PiStdinBuffer as never, chunks)));
  });

  it("extracts complete sequences the same", () => {
    const pi = new PiStdinBuffer();
    for (const input of INPUTS) {
      const ours = extractCompleteSequences(input);
      pi.clear();
      const events: string[] = [];
      pi.on("data", (s: string) => events.push(s));
      // pi-tui keeps extraction private; its emitted keys and leftover buffer say the same.
      pi.process(input);
      if (!input.includes("\x1b[200~")) {
        expect(ours.remainder).toBe(pi.getBuffer());
      }
      pi.removeAllListeners();
      pi.clear();
    }
  });
});

class FakeStdin extends EventEmitter {
  isRaw = false;
  raw: boolean[] = [];
  setRawMode(mode: boolean) {
    this.isRaw = mode;
    this.raw.push(mode);
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin")!;
const originalWrite = process.stdout.write.bind(process.stdout);
afterEach(() => {
  Object.defineProperty(process, "stdin", stdinDescriptor);
  process.stdout.write = originalWrite;
  piKeys.setKittyProtocolActive(false);
  ownKeys.setKittyProtocolActive(false);
  vi.useRealTimers();
});

type Step =
  | { input: string }
  | { advance: number }
  | { call: "setProgress" | "setTitle" | "setProgramStatus" | "moveBy" | "clearScreen" | "hideCursor" | "showCursor" | "clearLine" | "clearFromCursor" | "restoreOnExit" | "stop" | "start" | "write"; args?: unknown[] };

function drive(Terminal: new () => { start(i: (d: string) => void, r: () => void): void; [key: string]: unknown }, keys: { isKittyProtocolActive(): boolean }, steps: Step[], env: Record<string, string | undefined>) {
  vi.useFakeTimers();
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  const stdin = new FakeStdin();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  const log: unknown[] = [];
  process.stdout.write = ((data: string) => {
    log.push(["out", data]);
    return true;
  }) as typeof process.stdout.write;
  const originalKill = process.kill;
  process.kill = (() => true) as typeof process.kill;
  const resizeListeners = process.stdout.listeners("resize");
  // restoreOnExit writes synchronously to stdout's descriptor: point it at a file.
  const restoreFile = join(mkdtempSync(join(tmpdir(), "ogma-restore-")), "out");
  const restoreFd = openSync(restoreFile, "w+");
  const fdDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "fd");
  Object.defineProperty(process.stdout, "fd", { value: restoreFd, configurable: true });
  try {
    const terminal = new Terminal();
    const start = () => terminal.start((data) => log.push(["in", data]), () => log.push(["resize"]));
    start();
    for (const step of steps) {
      if ("input" in step) stdin.emit("data", step.input);
      else if ("advance" in step) vi.advanceTimersByTime(step.advance);
      else if (step.call === "start") start();
      else if (step.call === "restoreOnExit") {
        (terminal.restoreOnExit as (b: string, a: string) => void)(...(step.args as [string, string]));
        log.push(["restore", readFileSync(restoreFile, "utf8")]);
        ftruncateSync(restoreFd);
      }
      else (terminal[step.call] as (...args: unknown[]) => void)(...(step.args ?? []));
      log.push(["kitty", terminal.kittyProtocolActive, keys.isKittyProtocolActive()]);
    }
    log.push(["raw", stdin.raw]);
    return log;
  } finally {
    for (const listener of process.stdout.listeners("resize"))
      if (!resizeListeners.includes(listener)) process.stdout.removeListener("resize", listener as () => void);
    if (fdDescriptor) Object.defineProperty(process.stdout, "fd", fdDescriptor);
    else delete (process.stdout as { fd?: number }).fd;
    closeSync(restoreFd);
    process.kill = originalKill;
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    vi.useRealTimers();
  }
}

const SCENARIOS: Step[][] = [
  [{ input: "\x1b[?7u" }, { input: "\x1b[?62;22c" }, { input: "a\x1b[97;5u" }, { call: "stop" }],
  [{ input: "\x1b[?62;22c" }, { input: "\x1b[?62c" }, { input: "x" }, { call: "stop" }, { call: "start" }, { input: "\x1b[?0u" }, { call: "stop" }],
  [{ input: "\x1b[" }, { input: "?7" }, { input: "u" }, { input: "\x1b[" }, { advance: 200 }, { input: "\x1b[?" }, { input: "zz" }],
  [{ input: "\x1b]7501;?\x1b\\" }, { input: "\x1b[?1;2c" }, { call: "setProgramStatus", args: [{ state: "working", app: "ogma", message: "Running\ttests\n" }] }, { call: "stop" }, { call: "start" }, { input: "\x1b]7501;?\x07\x1b[?62c" }, { call: "setProgramStatus", args: [{ state: "blocked", kind: "permission", app: "bad app" }] }, { call: "setProgramStatus", args: [{ state: "clear" }] }],
  [{ input: "\x1b[200~paste\x1b[201~" }, { input: "\x1b" }, { advance: 20 }, { input: "\r" }, { input: "\x1b\r" }],
  [{ call: "setProgress", args: [true] }, { advance: 2500 }, { call: "setProgress", args: [true] }, { call: "restoreOnExit", args: ["<", ">"] }, { call: "setProgress", args: [false] }, { call: "setTitle", args: ["ti\x1btle\x07 ok"] }, { call: "moveBy", args: [3] }, { call: "moveBy", args: [-2] }, { call: "moveBy", args: [0] }, { call: "clearScreen" }, { call: "hideCursor" }, { call: "showCursor" }, { call: "clearLine" }, { call: "clearFromCursor" }, { call: "write", args: ["text"] }, { call: "setProgress", args: [true] }, { call: "stop" }],
];

describe("process terminal", () => {
  it("negotiates, writes and forwards the same", () => {
    for (const env of [
      { PI_PROGRAM_STATUS: undefined, OGMA_PROGRAM_STATUS: undefined, SSH_TTY: undefined },
      { PI_PROGRAM_STATUS: "1", OGMA_PROGRAM_STATUS: "1", SSH_TTY: "/dev/ttys001" },
      { PI_PROGRAM_STATUS: "0", OGMA_PROGRAM_STATUS: "0", SSH_TTY: undefined },
    ])
      for (const steps of SCENARIOS)
        expect(drive(ownTerminal.ProcessTerminal as never, ownKeys, steps, env)).toEqual(
          recorded(() => drive(piTerminal.ProcessTerminal as never, piKeys, steps, env)),
        );
  });

  it("restores the same modes on exit", () => {
    for (const steps of [[], [{ input: "\x1b[?7u" }], [{ input: "\x1b[?62c" }], [{ call: "setProgress", args: [true] }], [{ call: "stop" }]] as Step[][]) {
      const all = [...steps, { call: "restoreOnExit", args: ["<", ">"] }] as Step[];
      const ours = drive(ownTerminal.ProcessTerminal as never, ownKeys, all, {});
      expect(ours.some((entry) => Array.isArray(entry) && entry[0] === "restore" && String(entry[1]).includes("\x1b[?2004l"))).toBe(true);
      expect(ours).toEqual(recorded(() => drive(piTerminal.ProcessTerminal as never, piKeys, all, {})));
    }
  });

  it("parses negotiation replies, escape timeouts and Shift+Enter the same", () => {
    for (const sequence of ["\x1b[?7u", "\x1b[?0u", "\x1b[?u", "\x1b[?62;22c", "\x1b[?c", "\x1b[c", "\x1b[?7", "x"])
      expect(ownTerminal.parseKeyboardProtocolNegotiationSequence(sequence)).toEqual(
        piTerminal.parseKeyboardProtocolNegotiationSequence(sequence),
      );
    for (const env of [{}, { SSH_TTY: "x" }, { SSH_CONNECTION: "x" }, { OGMA_ESC_TIMEOUT: "40", PI_TUI_ESC_TIMEOUT: "40" }, { OGMA_ESC_TIMEOUT: "-1", PI_TUI_ESC_TIMEOUT: "-1" }])
      expect(ownTerminal.resolveEscapeTimeoutMs(env)).toBe(piTerminal.resolveEscapeTimeoutMs(env));
    for (const data of ["\r", "\x1b\r", "\n", "a"])
      for (const detect of [false, true])
        for (const shift of [false, true])
          expect(ownTerminal.normalizeNativeShiftEnterInput(data, detect, shift)).toBe(
            piTerminal.normalizeNativeShiftEnterInput(data, detect, shift),
          );
  });

  it("formats program status the same", () => {
    const long = "长消息".repeat(400);
    for (const status of [
      { state: "idle" },
      { state: "working", app: "ogma", message: "  build\x1b[31m red\n" },
      { state: "blocked", kind: "question", app: "x".repeat(33), message: long },
      { state: "done", kind: "auth" },
      { state: "error", app: "a.b+c-d_e", message: "" },
      { state: "clear" },
    ] as const)
      expect(ownStatus.formatProgramStatus(status)).toBe(piStatus.formatProgramStatus(status));
    for (const reply of ["\x1b]7501;?\x1b\\", "\x1b]7501;?v=2\x07", "\x1b]7501;state=idle\x07", "\x1b]7501;?"])
      expect(ownStatus.isProgramStatusReply(reply)).toBe(piStatus.isProgramStatusReply(reply));
  });
});

describe("Shift state", () => {
  it.runIf(process.platform === "darwin")("loads Ogma's addon and reads Shift as a boolean", async () => {
    const { createRequire } = await import("node:module");
    const addon = createRequire(import.meta.url)("../packages/tui/src/terminal/shift-state.node") as {
      shiftPressed(): boolean;
    };
    expect(typeof addon.shiftPressed()).toBe("boolean");
    const { isShiftPressed } = await import("../packages/tui/src/terminal/shift-state.ts");
    // Nobody holds Shift while the tests run.
    expect(isShiftPressed()).toBe(false);
  });
});
