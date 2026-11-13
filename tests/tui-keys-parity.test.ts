// Ogma's key parsing against pi-tui 1.5.2's: legacy, modifyOtherKeys and
// Kitty sequences, with and without the Kitty protocol and in Windows
// Terminal, must match the same key identifiers, name the same keys and
// decode the same characters.
import { afterAll, describe, expect, it } from "vitest";
import * as pi from "@earendil-works/pi-tui/dist/keys.js";
import * as own from "../packages/tui/src/input/keys.ts";

own.linkKeyKernel(undefined);
const savedEnv = { WT_SESSION: process.env.WT_SESSION, SSH_TTY: process.env.SSH_TTY };
afterAll(() => {
  pi.setKittyProtocolActive(false);
  for (const [key, value] of Object.entries(savedEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const CODEPOINTS = [
  9, 13, 27, 32, 127, 57414, 97, 99, 107, 122, 65, 90, 48, 53, 57, 43, 61, 45, 95, 47, 91, 93,
  92, 59, 39, 96, 126, 33, 63, 1057, 1089, 57399, 57409, 57413, 57417, 57420, 57421, 57426,
  57344, 57441, 63743, 0x1f600, 0x4e2d, 8, 0, 31, 0x110000,
];
const MODS = ["", "1", "2", "3", "5", "6", "7", "9", "13", "17", "65", "66", "129", "133", "256"];
const EVENTS = ["", "1", "2", "3", "02"];

function corpus() {
  const inputs = new Set<string>();
  for (let c = 0; c < 128; c++) {
    inputs.add(String.fromCharCode(c));
    inputs.add(`\x1b${String.fromCharCode(c)}`);
  }
  for (const s of ["é", "中", "😀", "", "\x1b\x1b\x1b", "\x1bOM", "\x1b[Z", "\x1b[1~", "\x1b[7~", "\x1b[4~", "\x1b[8~", "\x1b[[5~", "\x1b[[6~", "\x1b[[A", "\x1b[[E", "\x1b[1;3D", "\x1b[1;5C", "\x1b[200~90:62:3F:A5\x1b[201~", "\x1b[200~a:3u\x1b[201~", "x:3u", "x:2~", "\x1b[R", "\x1b[1;5R", "\x1b[999~", "\x1b[27;5;99", "\x1b[27;;99~", "\x1b[u", "\x1b[;5u", "constructor ", "hello"])
    inputs.add(s);
  for (const sequences of Object.values({
    up: ["\x1b[A", "\x1bOA", "\x1b[a", "\x1bOa"],
    misc: ["\x1b[E", "\x1bOE", "\x1b[e", "\x1bOe", "\x1b[2$", "\x1b[2^", "\x1b[3$", "\x1b[3^", "\x1b[5$", "\x1b[5^", "\x1b[6$", "\x1b[6^", "\x1b[7$", "\x1b[7^", "\x1b[8$", "\x1b[8^"],
    f: ["\x1bOP", "\x1bOQ", "\x1bOR", "\x1bOS", "\x1b[11~", "\x1b[12~", "\x1b[13~", "\x1b[14~", "\x1b[15~", "\x1b[17~", "\x1b[18~", "\x1b[19~", "\x1b[20~", "\x1b[21~", "\x1b[23~", "\x1b[24~", "\x1b[[B", "\x1b[[C", "\x1b[[D"],
  }))
    for (const s of sequences) inputs.add(s);
  for (const cp of CODEPOINTS)
    for (const mod of MODS)
      for (const event of EVENTS) {
        if (event && !mod) continue;
        const tail = mod ? `;${mod}${event ? `:${event}` : ""}` : "";
        inputs.add(`\x1b[${cp}${tail}u`);
        if (cp === 61 || cp === 97 || cp === 1057 || cp === 47) {
          inputs.add(`\x1b[${cp}:${cp === 61 ? 43 : 65}${tail}u`);
          inputs.add(`\x1b[${cp}::${cp === 1057 ? 99 : 118}${tail}u`);
          inputs.add(`\x1b[${cp}:${cp === 47 ? 63 : 0}:${cp === 1057 ? 99 : 91}${tail}u`);
        }
      }
  for (const mod of MODS.filter(Boolean))
    for (const event of EVENTS) {
      const ev = event ? `:${event}` : "";
      for (const letter of "ABCDHFPQSR") inputs.add(`\x1b[1;${mod}${ev}${letter}`);
      for (const n of [2, 3, 5, 6, 7, 8, 11, 13, 15, 24, 25]) inputs.add(`\x1b[${n};${mod}${ev}~`);
    }
  for (const letter of "PQS") inputs.add(`\x1b[${letter}`);
  for (const mod of ["1", "2", "3", "5", "6", "9", "65"])
    for (const code of [9, 13, 27, 32, 127, 8, 97, 65, 43, 61, 33, 63, 49, 0x4e2d, 31])
      inputs.add(`\x1b[27;${mod};${code}~`);
  return [...inputs];
}

const BASE_KEYS = [
  "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
  "home", "end", "pageUp", "pageDown", "up", "down", "left", "right", "f1", "f3", "f5", "f12",
  "a", "c", "h", "j", "z", "0", "5", "9", "`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/",
  "!", "@", "+", "_", "~", "?", "{", "|",
];
const MODIFIER_SETS = [
  "", "shift+", "ctrl+", "alt+", "super+", "ctrl+shift+", "shift+ctrl+", "ctrl+alt+", "alt+shift+",
  "ctrl+shift+alt+", "ctrl+super+",
];
const KEY_IDS = [
  ...BASE_KEYS.flatMap((key) => MODIFIER_SETS.map((mods) => mods + key)),
  "Ctrl+C", "CTRL+SHIFT+P", "ctrl+ctrl+c", "ctrl+", "+", "shift++", "ctrl+pageup", "PageDown",
  "unknown", "", "ctrl+a+b", "hyper+a", "f13", "ab",
];

const INPUTS = corpus();
const STATES = [
  { kitty: false, wt: false },
  { kitty: true, wt: false },
  { kitty: false, wt: true },
  { kitty: true, wt: true },
];
function inState(state: (typeof STATES)[number], run: () => void) {
  pi.setKittyProtocolActive(state.kitty);
  own.setKittyProtocolActive(state.kitty);
  delete process.env.SSH_TTY;
  if (state.wt) process.env.WT_SESSION = "1";
  else delete process.env.WT_SESSION;
  run();
}

describe("keys", () => {
  it("matches the same key identifiers", { timeout: 120_000 }, () => {
    expect(INPUTS.length).toBeGreaterThan(3000);
    for (const state of STATES)
      inState(state, () => {
        for (const data of INPUTS) {
          let ours = "";
          let theirs = "";
          for (const keyId of KEY_IDS) {
            ours += own.matchesKey(data, keyId) ? "1" : "0";
            theirs += pi.matchesKey(data, keyId as never) ? "1" : "0";
          }
          if (ours !== theirs) {
            const differ = KEY_IDS.filter((_, i) => ours[i] !== theirs[i]);
            expect({ data, state, differ }).toBe("the same");
          }
        }
      });
  });

  it("names, decodes and classifies inputs the same", () => {
    for (const state of STATES)
      inState(state, () => {
        for (const data of INPUTS) {
          const at = { data, state };
          expect([own.parseKey(data), at]).toEqual([pi.parseKey(data), at]);
          expect([own.decodeKittyPrintable(data), at]).toEqual([pi.decodeKittyPrintable(data), at]);
          expect([own.decodePrintableKey(data), at]).toEqual([pi.decodePrintableKey(data), at]);
          expect([own.isKeyRelease(data), at]).toEqual([pi.isKeyRelease(data), at]);
          expect([own.isKeyRepeat(data), at]).toEqual([pi.isKeyRepeat(data), at]);
        }
      });
  });

  it("keeps SSH sessions in Windows Terminal on plain Backspace", () => {
    process.env.WT_SESSION = "1";
    process.env.SSH_TTY = "/dev/ttys001";
    for (const keyId of ["backspace", "ctrl+backspace"])
      expect(own.matchesKey("\x08", keyId)).toBe(pi.matchesKey("\x08", keyId as never));
    expect(own.parseKey("\x08")).toBe(pi.parseKey("\x08"));
  });

  it("builds the same typed identifiers", () => {
    for (const [name, value] of Object.entries(pi.Key)) {
      const ours = (own.Key as Record<string, unknown>)[name];
      if (typeof value === "function") expect((ours as (k: string) => string)("k")).toBe(value("k"));
      else expect(ours).toBe(value);
    }
    expect(Object.keys(own.Key)).toEqual(Object.keys(pi.Key));
  });

  it("names no key for input spelling an Object property", () => {
    // pi-tui looks these up in a plain object and returns the inherited function.
    for (const data of ["constructor", "toString", "__proto__"]) expect(own.parseKey(data)).toBeUndefined();
  });

  it("reads the terminal's Kitty protocol state through the kernel link", () => {
    let active = true;
    own.setKittyProtocolActive(false);
    own.linkKeyKernel(() => active);
    try {
      expect(own.isKittyProtocolActive()).toBe(true);
      expect(own.parseKey("\n")).toBe("shift+enter");
      active = false;
      expect(own.parseKey("\n")).toBe("enter");
    } finally {
      own.linkKeyKernel(undefined);
    }
  });
});
