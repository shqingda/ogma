// Terminal key input: matching raw input against key identifiers such as
// "ctrl+c" or "shift+enter", naming the key of an input, and decoding
// printable characters, across legacy sequences, xterm modifyOtherKeys and
// the Kitty keyboard protocol (https://sw.kovidgoyal.net/kitty/keyboard-protocol/).
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE) and matches the same (tests/tui-keys-parity.test.ts).
// Key identifiers are parsed once and cached; Kitty sequences are only
// parsed when the input is a CSI sequence.

let kittyProtocolActive = false;
let kernelKittyProtocolActive: (() => boolean) | undefined;

/**
 * The terminal that negotiates the Kitty keyboard protocol. Until Ogma's
 * own terminal replaces pi-tui's (D7), kernel.ts links pi-tui's state here.
 */
export function linkKeyKernel(isActive: (() => boolean) | undefined) {
  kernelKittyProtocolActive = isActive;
}

/** Set whether the Kitty keyboard protocol is active, once the terminal confirms it. */
export function setKittyProtocolActive(active: boolean) {
  kittyProtocolActive = active;
}

export function isKittyProtocolActive() {
  return kernelKittyProtocolActive ? kernelKittyProtocolActive() : kittyProtocolActive;
}

type Letter =
  | "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m"
  | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z";
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
type SymbolKey =
  | "`" | "-" | "=" | "[" | "]" | "\\" | ";" | "'" | "," | "." | "/" | "!" | "@" | "#"
  | "$" | "%" | "^" | "&" | "*" | "(" | ")" | "_" | "+" | "|" | "~" | "{" | "}" | ":"
  | "<" | ">" | "?";
type SpecialKey =
  | "escape" | "esc" | "enter" | "return" | "tab" | "space" | "backspace" | "delete"
  | "insert" | "clear" | "home" | "end" | "pageUp" | "pageDown" | "up" | "down" | "left"
  | "right" | "f1" | "f2" | "f3" | "f4" | "f5" | "f6" | "f7" | "f8" | "f9" | "f10"
  | "f11" | "f12";
type BaseKey = Letter | Digit | SymbolKey | SpecialKey;
type ModifierName = "ctrl" | "shift" | "alt" | "super";
type ModifiedKeyId<Key extends string, Remaining extends ModifierName = ModifierName> = {
  [M in Remaining]: `${M}+${Key}` | `${M}+${ModifiedKeyId<Key, Exclude<Remaining, M>>}`;
}[Remaining];
/** A key, optionally with modifiers in any order: "enter", "ctrl+shift+p". */
export type KeyId = BaseKey | ModifiedKeyId<BaseKey>;
export type KeyEventType = "press" | "repeat" | "release";

/** Typed key identifiers: Key.escape, Key.ctrl("c"), Key.ctrlShift("p"). */
export const Key = {
  escape: "escape",
  esc: "esc",
  enter: "enter",
  return: "return",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  clear: "clear",
  home: "home",
  end: "end",
  pageUp: "pageUp",
  pageDown: "pageDown",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  f1: "f1",
  f2: "f2",
  f3: "f3",
  f4: "f4",
  f5: "f5",
  f6: "f6",
  f7: "f7",
  f8: "f8",
  f9: "f9",
  f10: "f10",
  f11: "f11",
  f12: "f12",
  backtick: "`",
  hyphen: "-",
  equals: "=",
  leftbracket: "[",
  rightbracket: "]",
  backslash: "\\",
  semicolon: ";",
  quote: "'",
  comma: ",",
  period: ".",
  slash: "/",
  exclamation: "!",
  at: "@",
  hash: "#",
  dollar: "$",
  percent: "%",
  caret: "^",
  ampersand: "&",
  asterisk: "*",
  leftparen: "(",
  rightparen: ")",
  underscore: "_",
  plus: "+",
  pipe: "|",
  tilde: "~",
  leftbrace: "{",
  rightbrace: "}",
  colon: ":",
  lessthan: "<",
  greaterthan: ">",
  question: "?",
  ctrl: <K extends BaseKey>(key: K) => `ctrl+${key}` as const,
  shift: <K extends BaseKey>(key: K) => `shift+${key}` as const,
  alt: <K extends BaseKey>(key: K) => `alt+${key}` as const,
  super: <K extends BaseKey>(key: K) => `super+${key}` as const,
  ctrlShift: <K extends BaseKey>(key: K) => `ctrl+shift+${key}` as const,
  shiftCtrl: <K extends BaseKey>(key: K) => `shift+ctrl+${key}` as const,
  ctrlAlt: <K extends BaseKey>(key: K) => `ctrl+alt+${key}` as const,
  altCtrl: <K extends BaseKey>(key: K) => `alt+ctrl+${key}` as const,
  shiftAlt: <K extends BaseKey>(key: K) => `shift+alt+${key}` as const,
  altShift: <K extends BaseKey>(key: K) => `alt+shift+${key}` as const,
  ctrlSuper: <K extends BaseKey>(key: K) => `ctrl+super+${key}` as const,
  superCtrl: <K extends BaseKey>(key: K) => `super+ctrl+${key}` as const,
  shiftSuper: <K extends BaseKey>(key: K) => `shift+super+${key}` as const,
  superShift: <K extends BaseKey>(key: K) => `super+shift+${key}` as const,
  altSuper: <K extends BaseKey>(key: K) => `alt+super+${key}` as const,
  superAlt: <K extends BaseKey>(key: K) => `super+alt+${key}` as const,
  ctrlShiftAlt: <K extends BaseKey>(key: K) => `ctrl+shift+alt+${key}` as const,
  ctrlShiftSuper: <K extends BaseKey>(key: K) => `ctrl+shift+super+${key}` as const,
} as const;

const SYMBOL_KEYS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?");
const SHIFTED_SYMBOL_KEYS = new Set("~!@#$%^&*()_+|{}:<>?");
const MODIFIER_NAMES = ["shift", "alt", "ctrl", "super"] as const;
const SHIFT = 1;
const ALT = 2;
const CTRL = 4;
const SUPER = 8;
const LOCK_MASK = 64 + 128; // Caps Lock + Num Lock

const ESCAPE = 27;
const TAB = 9;
const ENTER = 13;
const SPACE = 32;
const BACKSPACE = 127;
const KP_ENTER = 57414; // Numpad Enter (Kitty)

const UP = -1;
const DOWN = -2;
const RIGHT = -3;
const LEFT = -4;
const FUNCTIONAL = {
  delete: -10,
  insert: -11,
  pageUp: -12,
  pageDown: -13,
  home: -14,
  end: -15,
  f1: -21,
  f2: -22,
  f3: -23,
  f4: -24,
  f5: -25,
  f6: -26,
  f7: -27,
  f8: -28,
  f9: -29,
  f10: -30,
  f11: -31,
  f12: -32,
} as const;

// Kitty's Private Use Area for functional keys (F13-F35, media, modifiers): never text.
const KITTY_FUNCTIONAL_PUA_START = 57344;
const KITTY_FUNCTIONAL_PUA_END = 63743;
const KITTY_FUNCTIONAL_EQUIVALENTS = new Map<number, number>([
  [57399, 48], [57400, 49], [57401, 50], [57402, 51], [57403, 52], // KP_0..KP_4
  [57404, 53], [57405, 54], [57406, 55], [57407, 56], [57408, 57], // KP_5..KP_9
  [57409, 46], [57410, 47], [57411, 42], [57412, 45], [57413, 43], // . / * - +
  [57415, 61], [57416, 44], // = ,
  [57417, LEFT], [57418, RIGHT], [57419, UP], [57420, DOWN],
  [57421, FUNCTIONAL.pageUp], [57422, FUNCTIONAL.pageDown],
  [57423, FUNCTIONAL.home], [57424, FUNCTIONAL.end],
  [57425, FUNCTIONAL.insert], [57426, FUNCTIONAL.delete],
]);

const normalizeFunctional = (codepoint: number) =>
  KITTY_FUNCTIONAL_EQUIVALENTS.get(codepoint) ?? codepoint;

/** Shift+A reported as "A" is the "a" key. */
const letterIdentity = (codepoint: number, modifier: number) =>
  (modifier & ~LOCK_MASK & SHIFT) !== 0 && codepoint >= 65 && codepoint <= 90
    ? codepoint + 32
    : codepoint;

function shiftedSymbol(
  codepoint: number | undefined,
  modifier: number,
  allowed: Set<string>,
) {
  if (codepoint === undefined || (modifier & SHIFT) === 0) return undefined;
  const normalized = normalizeFunctional(codepoint);
  if (!allowed.has(String.fromCharCode(normalized))) return undefined;
  return { codepoint: normalized, modifier: modifier & ~SHIFT };
}

type NavigationKey =
  | "up" | "down" | "right" | "left" | "home" | "end" | "insert" | "delete"
  | "pageUp" | "pageDown" | "clear";
type FunctionKey = `f${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12}`;

const LEGACY: Record<NavigationKey | FunctionKey, readonly string[]> = {
  up: ["\x1b[A", "\x1bOA"],
  down: ["\x1b[B", "\x1bOB"],
  right: ["\x1b[C", "\x1bOC"],
  left: ["\x1b[D", "\x1bOD"],
  home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[7~"],
  end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[8~"],
  insert: ["\x1b[2~"],
  delete: ["\x1b[3~"],
  pageUp: ["\x1b[5~", "\x1b[[5~"],
  pageDown: ["\x1b[6~", "\x1b[[6~"],
  clear: ["\x1b[E", "\x1bOE"],
  f1: ["\x1bOP", "\x1b[11~", "\x1b[[A"],
  f2: ["\x1bOQ", "\x1b[12~", "\x1b[[B"],
  f3: ["\x1bOR", "\x1b[13~", "\x1b[[C"],
  f4: ["\x1bOS", "\x1b[14~", "\x1b[[D"],
  f5: ["\x1b[15~", "\x1b[[E"],
  f6: ["\x1b[17~"],
  f7: ["\x1b[18~"],
  f8: ["\x1b[19~"],
  f9: ["\x1b[20~"],
  f10: ["\x1b[21~"],
  f11: ["\x1b[23~"],
  f12: ["\x1b[24~"],
};
const LEGACY_SHIFT: Record<NavigationKey, string> = {
  up: "\x1b[a",
  down: "\x1b[b",
  right: "\x1b[c",
  left: "\x1b[d",
  clear: "\x1b[e",
  insert: "\x1b[2$",
  delete: "\x1b[3$",
  pageUp: "\x1b[5$",
  pageDown: "\x1b[6$",
  home: "\x1b[7$",
  end: "\x1b[8$",
};
const LEGACY_CTRL: Record<NavigationKey, string> = {
  up: "\x1bOa",
  down: "\x1bOb",
  right: "\x1bOc",
  left: "\x1bOd",
  clear: "\x1bOe",
  insert: "\x1b[2^",
  delete: "\x1b[3^",
  pageUp: "\x1b[5^",
  pageDown: "\x1b[6^",
  home: "\x1b[7^",
  end: "\x1b[8^",
};
const LEGACY_KEY_IDS: Record<string, string> = {
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1bOC": "right",
  "\x1bOD": "left",
  "\x1bOH": "home",
  "\x1bOF": "end",
  "\x1b[E": "clear",
  "\x1bOE": "clear",
  "\x1bOe": "ctrl+clear",
  "\x1b[e": "shift+clear",
  "\x1b[2~": "insert",
  "\x1b[2$": "shift+insert",
  "\x1b[2^": "ctrl+insert",
  "\x1b[3$": "shift+delete",
  "\x1b[3^": "ctrl+delete",
  "\x1b[[5~": "pageUp",
  "\x1b[[6~": "pageDown",
  "\x1b[a": "shift+up",
  "\x1b[b": "shift+down",
  "\x1b[c": "shift+right",
  "\x1b[d": "shift+left",
  "\x1bOa": "ctrl+up",
  "\x1bOb": "ctrl+down",
  "\x1bOc": "ctrl+right",
  "\x1bOd": "ctrl+left",
  "\x1b[5$": "shift+pageUp",
  "\x1b[6$": "shift+pageDown",
  "\x1b[7$": "shift+home",
  "\x1b[8$": "shift+end",
  "\x1b[5^": "ctrl+pageUp",
  "\x1b[6^": "ctrl+pageDown",
  "\x1b[7^": "ctrl+home",
  "\x1b[8^": "ctrl+end",
  "\x1bOP": "f1",
  "\x1bOQ": "f2",
  "\x1bOR": "f3",
  "\x1bOS": "f4",
  "\x1b[11~": "f1",
  "\x1b[12~": "f2",
  "\x1b[13~": "f3",
  "\x1b[14~": "f4",
  "\x1b[[A": "f1",
  "\x1b[[B": "f2",
  "\x1b[[C": "f3",
  "\x1b[[D": "f4",
  "\x1b[[E": "f5",
  "\x1b[15~": "f5",
  "\x1b[17~": "f6",
  "\x1b[18~": "f7",
  "\x1b[19~": "f8",
  "\x1b[20~": "f9",
  "\x1b[21~": "f10",
  "\x1b[23~": "f11",
  "\x1b[24~": "f12",
  "\x1bb": "alt+left",
  "\x1bf": "alt+right",
  "\x1bp": "alt+up",
  "\x1bn": "alt+down",
};
// A plain lookup misses inherited names ("constructor"): only own keys count.
const legacyKeyId = (data: string) =>
  Object.hasOwn(LEGACY_KEY_IDS, data) ? LEGACY_KEY_IDS[data] : undefined;

function legacyModified(data: string, key: NavigationKey, modifier: number) {
  if (modifier === SHIFT) return data === LEGACY_SHIFT[key];
  if (modifier === CTRL) return data === LEGACY_CTRL[key];
  return false;
}

const RELEASE_MARKS = [":3u", ":3~", ":3A", ":3B", ":3C", ":3D", ":3H", ":3F", ":3P", ":3Q", ":3S"];
const REPEAT_MARKS = [":2u", ":2~", ":2A", ":2B", ":2C", ":2D", ":2H", ":2F", ":2P", ":2Q", ":2S"];
const PASTE_START = "\x1b[200~";

function hasEventMark(data: string, marks: string[]) {
  // Fast reject: every mark has a colon; pasted text never counts.
  if (!data.includes(":") || data.includes(PASTE_START)) return false;
  for (const mark of marks) if (data.includes(mark)) return true;
  return false;
}

/** Whether the input is a key release (Kitty protocol flag 2). Pasted text never is. */
export const isKeyRelease = (data: string) => hasEventMark(data, RELEASE_MARKS);
/** Whether the input is a key repeat (Kitty protocol flag 2). Pasted text never is. */
export const isKeyRepeat = (data: string) => hasEventMark(data, REPEAT_MARKS);

const eventType = (value: string | undefined): KeyEventType =>
  value === undefined || value === "" ? "press" : value === "2" ? "repeat" : value === "3" ? "release" : parseEvent(value);
function parseEvent(value: string): KeyEventType {
  const type = Number.parseInt(value, 10);
  return type === 2 ? "repeat" : type === 3 ? "release" : "press";
}

type KittyKey = {
  codepoint: number;
  shiftedKey?: number;
  baseLayoutKey?: number;
  modifier: number;
  eventType: KeyEventType;
};

const CSI_U = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/;
const CSI_ARROW = /^\x1b\[1;(\d+)(?::(\d+))?([ABCD])$/;
const CSI_FUNCTIONAL = /^\x1b\[(\d+)(?:;(\d+))?(?::(\d+))?~$/;
const CSI_HOME_END = /^\x1b\[1;(\d+)(?::(\d+))?([HF])$/;
// F3 comes as CSI 13~: CSI 1;<mod>R would collide with cursor position reports.
const CSI_F1_F4 = /^\x1b\[(?:1;(\d+)(?::(\d+))?)?([PQS])$/;
const ARROWS: Record<string, number> = { A: UP, B: DOWN, C: RIGHT, D: LEFT };
const FUNCTIONAL_NUMBERS: Record<string, number> = {
  2: FUNCTIONAL.insert,
  3: FUNCTIONAL.delete,
  5: FUNCTIONAL.pageUp,
  6: FUNCTIONAL.pageDown,
  7: FUNCTIONAL.home,
  8: FUNCTIONAL.end,
  11: FUNCTIONAL.f1,
  12: FUNCTIONAL.f2,
  13: FUNCTIONAL.f3,
  14: FUNCTIONAL.f4,
  15: FUNCTIONAL.f5,
  17: FUNCTIONAL.f6,
  18: FUNCTIONAL.f7,
  19: FUNCTIONAL.f8,
  20: FUNCTIONAL.f9,
  21: FUNCTIONAL.f10,
  23: FUNCTIONAL.f11,
  24: FUNCTIONAL.f12,
};
const F_KEYS: Record<string, number> = { P: FUNCTIONAL.f1, Q: FUNCTIONAL.f2, S: FUNCTIONAL.f4 };

const modifierOf = (value: string | undefined) =>
  value ? Number.parseInt(value, 10) - 1 : 0;

function parseKittyUncached(data: string): KittyKey | null {
  // Every form below is a CSI sequence ending in a letter or "~".
  if (data.length < 3 || data.charCodeAt(0) !== 0x1b || data.charCodeAt(1) !== 0x5b)
    return null;
  const last = data[data.length - 1]!;
  let match: RegExpExecArray | null;
  if (last === "u") {
    match = CSI_U.exec(data);
    if (!match) return null;
    return {
      codepoint: Number.parseInt(match[1]!, 10),
      shiftedKey: match[2] ? Number.parseInt(match[2], 10) : undefined,
      baseLayoutKey: match[3] ? Number.parseInt(match[3], 10) : undefined,
      modifier: modifierOf(match[4]),
      eventType: eventType(match[5]),
    };
  }
  if (last === "~") {
    match = CSI_FUNCTIONAL.exec(data);
    const codepoint = match ? FUNCTIONAL_NUMBERS[match[1]!] : undefined;
    if (codepoint === undefined) return null;
    return { codepoint, modifier: modifierOf(match![2]), eventType: eventType(match![3]) };
  }
  if ((match = CSI_ARROW.exec(data)))
    return { codepoint: ARROWS[match[3]!]!, modifier: modifierOf(match[1]), eventType: eventType(match[2]) };
  if ((match = CSI_HOME_END.exec(data)))
    return {
      codepoint: match[3] === "H" ? FUNCTIONAL.home : FUNCTIONAL.end,
      modifier: modifierOf(match[1]),
      eventType: eventType(match[2]),
    };
  if ((match = CSI_F1_F4.exec(data)))
    return { codepoint: F_KEYS[match[3]!]!, modifier: modifierOf(match[1]), eventType: eventType(match[2]) };
  return null;
}

// One input is matched against many bindings in a row: parse it once.
let lastKittyInput: string | undefined;
let lastKitty: KittyKey | null = null;
function parseKitty(data: string) {
  if (data !== lastKittyInput) {
    lastKitty = parseKittyUncached(data);
    lastKittyInput = data;
  }
  return lastKitty;
}

function matchesKitty(data: string, expectedCodepoint: number, expectedModifier: number) {
  const parsed = parseKitty(data);
  if (!parsed) return false;
  const actualMod = parsed.modifier & ~LOCK_MASK;
  const expectedMod = expectedModifier & ~LOCK_MASK;
  const codepoint = letterIdentity(normalizeFunctional(parsed.codepoint), parsed.modifier);
  // Physical match: the key and every reported modifier.
  if (
    actualMod === expectedMod &&
    codepoint === letterIdentity(normalizeFunctional(expectedCodepoint), expectedModifier)
  )
    return true;
  // Logical match: Kitty reports "+" as Shift plus "="; the binding names "+",
  // so that Shift is consumed. "shift+=" still matches physically above.
  const logical = shiftedSymbol(parsed.shiftedKey, actualMod, SYMBOL_KEYS);
  if (
    logical &&
    (logical.modifier & ~LOCK_MASK) === expectedMod &&
    logical.codepoint === normalizeFunctional(expectedCodepoint)
  )
    return true;
  if (actualMod !== expectedMod) return false;
  // Base layout key, for non-Latin layouts (Ctrl+С is Ctrl+c) — but never
  // when the key is itself a Latin letter or known symbol, or remapped
  // layouts (Dvorak, Colemak) would match the wrong keys.
  return (
    parsed.baseLayoutKey !== undefined &&
    parsed.baseLayoutKey === expectedCodepoint &&
    !(codepoint >= 97 && codepoint <= 122) &&
    !SYMBOL_KEYS.has(String.fromCharCode(codepoint))
  );
}

const MODIFY_OTHER_KEYS = /^\x1b\[27;(\d+);(\d+)~$/;
function parseModifyOtherKeys(data: string) {
  if (data.charCodeAt(data.length - 1) !== 0x7e) return null; // "~"
  const match = MODIFY_OTHER_KEYS.exec(data);
  if (!match) return null;
  return {
    codepoint: Number.parseInt(match[2]!, 10),
    modifier: Number.parseInt(match[1]!, 10) - 1,
  };
}

/** xterm modifyOtherKeys (CSI 27;mod;key~), sent when the Kitty protocol is off. */
function matchesModifyOtherKeys(data: string, keycode: number, modifier: number) {
  const parsed = parseModifyOtherKeys(data);
  return parsed !== null && parsed.codepoint === keycode && parsed.modifier === modifier;
}

const isWindowsTerminal = () =>
  Boolean(process.env.WT_SESSION) &&
  !process.env.SSH_CONNECTION &&
  !process.env.SSH_CLIENT &&
  !process.env.SSH_TTY;

/**
 * Raw 0x08 is Ctrl+Backspace in Windows Terminal and plain Backspace in
 * some other terminals and tmux setups; explicit sequences come first.
 */
function matchesRawBackspace(data: string, modifier: number) {
  if (data === "\x7f") return modifier === 0;
  if (data !== "\x08") return false;
  return isWindowsTerminal() ? modifier === CTRL : modifier === 0;
}

/** The control character for Ctrl+key: letters and [\]_ (and - as _). */
function rawCtrlChar(key: string) {
  const char = key.toLowerCase();
  const code = char.charCodeAt(0);
  if ((code >= 97 && code <= 122) || char === "[" || char === "\\" || char === "]" || char === "_")
    return String.fromCharCode(code & 0x1f);
  return char === "-" ? "\x1f" : null;
}

function matchesPrintableModifyOtherKeys(data: string, keycode: number, modifier: number) {
  const parsed = parseModifyOtherKeys(data);
  if (!parsed) return false;
  if (
    parsed.modifier === modifier &&
    letterIdentity(parsed.codepoint, parsed.modifier) === letterIdentity(keycode, modifier)
  )
    return true;
  const logical = shiftedSymbol(parsed.codepoint, parsed.modifier, SHIFTED_SYMBOL_KEYS);
  return logical?.modifier === modifier && logical.codepoint === keycode;
}

function formatWithModifiers(name: string, modifier: number) {
  const mod = modifier & ~LOCK_MASK;
  if ((mod & ~(SHIFT | CTRL | ALT | SUPER)) !== 0) return undefined;
  let prefix = "";
  if (mod & SHIFT) prefix += "shift+";
  if (mod & CTRL) prefix += "ctrl+";
  if (mod & ALT) prefix += "alt+";
  if (mod & SUPER) prefix += "super+";
  return prefix + name;
}

type ParsedKeyId = { key: string; modifier: number };
const keyIds = new Map<string, ParsedKeyId | null>();

function parseKeyIdUncached(keyId: string): ParsedKeyId | null {
  let key = keyId.toLowerCase();
  let modifier = 0;
  for (;;) {
    const name = MODIFIER_NAMES.find((candidate) => key.startsWith(`${candidate}+`));
    if (!name) break;
    const bit = name === "shift" ? SHIFT : name === "alt" ? ALT : name === "ctrl" ? CTRL : SUPER;
    if (modifier & bit) return null;
    modifier |= bit;
    key = key.slice(name.length + 1);
  }
  if (!key || (key.includes("+") && key !== "+")) return null;
  return { key, modifier };
}

function parseKeyId(keyId: string) {
  let parsed = keyIds.get(keyId);
  if (parsed === undefined) {
    parsed = parseKeyIdUncached(keyId);
    // Bindings are a small fixed set; don't let arbitrary identifiers grow it.
    if (keyIds.size < 4096) keyIds.set(keyId, parsed);
  }
  return parsed;
}

function matchesNavigation(
  data: string,
  key: Exclude<NavigationKey, "clear">,
  codepoint: number,
  modifier: number,
) {
  if (modifier === 0) return LEGACY[key].includes(data) || matchesKitty(data, codepoint, 0);
  if (legacyModified(data, key, modifier)) return true;
  return matchesKitty(data, codepoint, modifier);
}

/**
 * Whether the input is the key `keyId` names: "escape", "ctrl+c",
 * "shift+enter", "ctrl+alt+x", "super+k", modifiers in any order.
 */
export function matchesKey(data: string, keyId: KeyId | (string & {})): boolean {
  const parsed = parseKeyId(keyId);
  if (!parsed) return false;
  const { key, modifier } = parsed;
  const kitty = isKittyProtocolActive();
  switch (key) {
    case "escape":
    case "esc":
      if (modifier !== 0) return false;
      return data === "\x1b" || matchesKitty(data, ESCAPE, 0) || matchesModifyOtherKeys(data, ESCAPE, 0);
    case "space":
      if (!kitty) {
        if (modifier === CTRL && data === "\x00") return true;
        if (modifier === ALT && data === "\x1b ") return true;
      }
      if (modifier === 0)
        return data === " " || matchesKitty(data, SPACE, 0) || matchesModifyOtherKeys(data, SPACE, 0);
      return matchesKitty(data, SPACE, modifier) || matchesModifyOtherKeys(data, SPACE, modifier);
    case "tab":
      if (modifier === SHIFT)
        return data === "\x1b[Z" || matchesKitty(data, TAB, SHIFT) || matchesModifyOtherKeys(data, TAB, SHIFT);
      if (modifier === 0) return data === "\t" || matchesKitty(data, TAB, 0);
      return matchesKitty(data, TAB, modifier) || matchesModifyOtherKeys(data, TAB, modifier);
    case "enter":
    case "return":
      if (modifier === SHIFT) {
        if (matchesKitty(data, ENTER, SHIFT) || matchesKitty(data, KP_ENTER, SHIFT)) return true;
        if (matchesModifyOtherKeys(data, ENTER, SHIFT)) return true;
        // Under the Kitty protocol these are terminal mappings for Shift+Enter:
        // Kitty's "send_text all \e\r" and Ghostty's "text:\n".
        return kitty && (data === "\x1b\r" || data === "\n");
      }
      if (modifier === ALT) {
        if (matchesKitty(data, ENTER, ALT) || matchesKitty(data, KP_ENTER, ALT)) return true;
        if (matchesModifyOtherKeys(data, ENTER, ALT)) return true;
        return !kitty && data === "\x1b\r";
      }
      if (modifier === 0)
        return (
          data === "\r" ||
          (!kitty && data === "\n") ||
          data === "\x1bOM" || // SS3 M: numpad Enter in some terminals
          matchesKitty(data, ENTER, 0) ||
          matchesKitty(data, KP_ENTER, 0)
        );
      return (
        matchesKitty(data, ENTER, modifier) ||
        matchesKitty(data, KP_ENTER, modifier) ||
        matchesModifyOtherKeys(data, ENTER, modifier)
      );
    case "backspace":
      if (modifier === ALT) {
        if (data === "\x1b\x7f" || data === "\x1b\b") return true;
        return matchesKitty(data, BACKSPACE, ALT) || matchesModifyOtherKeys(data, BACKSPACE, ALT);
      }
      if (modifier === CTRL) {
        if (matchesRawBackspace(data, CTRL)) return true;
        return matchesKitty(data, BACKSPACE, CTRL) || matchesModifyOtherKeys(data, BACKSPACE, CTRL);
      }
      if (modifier === 0)
        return (
          matchesRawBackspace(data, 0) ||
          matchesKitty(data, BACKSPACE, 0) ||
          matchesModifyOtherKeys(data, BACKSPACE, 0)
        );
      return matchesKitty(data, BACKSPACE, modifier) || matchesModifyOtherKeys(data, BACKSPACE, modifier);
    case "insert":
      return matchesNavigation(data, "insert", FUNCTIONAL.insert, modifier);
    case "delete":
      return matchesNavigation(data, "delete", FUNCTIONAL.delete, modifier);
    case "clear":
      return modifier === 0 ? LEGACY.clear.includes(data) : legacyModified(data, "clear", modifier);
    case "home":
      return matchesNavigation(data, "home", FUNCTIONAL.home, modifier);
    case "end":
      return matchesNavigation(data, "end", FUNCTIONAL.end, modifier);
    case "pageup":
      return matchesNavigation(data, "pageUp", FUNCTIONAL.pageUp, modifier);
    case "pagedown":
      return matchesNavigation(data, "pageDown", FUNCTIONAL.pageDown, modifier);
    case "up":
      if (modifier === ALT) return data === "\x1bp" || matchesKitty(data, UP, ALT);
      return matchesNavigation(data, "up", UP, modifier);
    case "down":
      if (modifier === ALT) return data === "\x1bn" || matchesKitty(data, DOWN, ALT);
      return matchesNavigation(data, "down", DOWN, modifier);
    case "left":
      if (modifier === ALT)
        return (
          data === "\x1b[1;3D" ||
          (!kitty && data === "\x1bB") ||
          data === "\x1bb" ||
          matchesKitty(data, LEFT, ALT)
        );
      if (modifier === CTRL)
        return data === "\x1b[1;5D" || legacyModified(data, "left", CTRL) || matchesKitty(data, LEFT, CTRL);
      return matchesNavigation(data, "left", LEFT, modifier);
    case "right":
      if (modifier === ALT)
        return (
          data === "\x1b[1;3C" ||
          (!kitty && data === "\x1bF") ||
          data === "\x1bf" ||
          matchesKitty(data, RIGHT, ALT)
        );
      if (modifier === CTRL)
        return data === "\x1b[1;5C" || legacyModified(data, "right", CTRL) || matchesKitty(data, RIGHT, CTRL);
      return matchesNavigation(data, "right", RIGHT, modifier);
    case "f1":
    case "f2":
    case "f3":
    case "f4":
    case "f5":
    case "f6":
    case "f7":
    case "f8":
    case "f9":
    case "f10":
    case "f11":
    case "f12":
      if (modifier === 0 && LEGACY[key].includes(data)) return true;
      return matchesKitty(data, FUNCTIONAL[key], modifier);
  }
  if (key.length !== 1) return false;
  const isLetter = key >= "a" && key <= "z";
  const isDigit = key >= "0" && key <= "9";
  if (!isLetter && !isDigit && !SYMBOL_KEYS.has(key)) return false;
  const codepoint = key.charCodeAt(0);
  const rawCtrl = rawCtrlChar(key);
  // Legacy Ctrl+Alt+key is ESC and the control character; if that misses,
  // CSI-u and modifyOtherKeys forms (from tmux) may still match below.
  if (modifier === CTRL + ALT && !kitty && rawCtrl && data === `\x1b${rawCtrl}`) return true;
  // Legacy Alt+key is ESC and the key.
  if (modifier === ALT && !kitty && data === `\x1b${key}`) return true;
  if (modifier === CTRL) {
    if (rawCtrl && data === rawCtrl) return true;
    return matchesKitty(data, codepoint, CTRL) || matchesPrintableModifyOtherKeys(data, codepoint, CTRL);
  }
  if (modifier === SHIFT && isLetter && data === key.toUpperCase()) return true;
  if (modifier !== 0)
    return matchesKitty(data, codepoint, modifier) || matchesPrintableModifyOtherKeys(data, codepoint, modifier);
  // The raw character, or a Kitty sequence (release events come that way).
  return data === key || matchesKitty(data, codepoint, 0) || matchesPrintableModifyOtherKeys(data, codepoint, 0);
}

function formatParsedKey(codepoint: number, modifier: number, baseLayoutKey?: number) {
  const identity = letterIdentity(normalizeFunctional(codepoint), modifier);
  // The base layout key names the key only when the codepoint is not a Latin
  // letter, digit or known symbol (see matchesKitty).
  const known =
    (identity >= 97 && identity <= 122) ||
    (identity >= 48 && identity <= 57) ||
    SYMBOL_KEYS.has(String.fromCharCode(identity));
  const code = known ? identity : (baseLayoutKey ?? identity);
  let name: string | undefined;
  if (code === ESCAPE) name = "escape";
  else if (code === TAB) name = "tab";
  else if (code === ENTER || code === KP_ENTER) name = "enter";
  else if (code === SPACE) name = "space";
  else if (code === BACKSPACE) name = "backspace";
  else if (code === FUNCTIONAL.delete) name = "delete";
  else if (code === FUNCTIONAL.insert) name = "insert";
  else if (code === FUNCTIONAL.home) name = "home";
  else if (code === FUNCTIONAL.end) name = "end";
  else if (code === FUNCTIONAL.pageUp) name = "pageUp";
  else if (code === FUNCTIONAL.pageDown) name = "pageDown";
  else if (code <= FUNCTIONAL.f1 && code >= FUNCTIONAL.f12) name = `f${FUNCTIONAL.f1 - code + 1}`;
  else if (code === UP) name = "up";
  else if (code === DOWN) name = "down";
  else if (code === LEFT) name = "left";
  else if (code === RIGHT) name = "right";
  else if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122) || SYMBOL_KEYS.has(String.fromCharCode(code)))
    name = String.fromCharCode(code);
  return name === undefined ? undefined : formatWithModifiers(name, modifier);
}

/** The identifier of the key an input is ("ctrl+c", "shift+enter"), if known. */
export function parseKey(data: string): string | undefined {
  const kitty = parseKitty(data);
  if (kitty) {
    const logical = shiftedSymbol(kitty.shiftedKey, kitty.modifier, SYMBOL_KEYS);
    return formatParsedKey(
      logical?.codepoint ?? kitty.codepoint,
      logical?.modifier ?? kitty.modifier,
      kitty.baseLayoutKey,
    );
  }
  const other = parseModifyOtherKeys(data);
  if (other) {
    const logical = shiftedSymbol(other.codepoint, other.modifier, SHIFTED_SYMBOL_KEYS);
    return formatParsedKey(logical?.codepoint ?? other.codepoint, logical?.modifier ?? other.modifier);
  }
  const active = isKittyProtocolActive();
  // Under the Kitty protocol these are Shift+Enter terminal mappings.
  if (active && (data === "\x1b\r" || data === "\n")) return "shift+enter";
  const legacy = legacyKeyId(data);
  if (legacy) return legacy;
  switch (data) {
    case "\x1b": return "escape";
    case "\x1c": return "ctrl+\\";
    case "\x1d": return "ctrl+]";
    case "\x1f": return "ctrl+-";
    case "\x1b\x1b": return "ctrl+alt+[";
    case "\x1b\x1c": return "ctrl+alt+\\";
    case "\x1b\x1d": return "ctrl+alt+]";
    case "\x1b\x1f": return "ctrl+alt+-";
    case "\t": return "tab";
    case "\r":
    case "\x1bOM": return "enter";
    case "\x00": return "ctrl+space";
    case " ": return "space";
    case "\x7f": return "backspace";
    case "\x08": return isWindowsTerminal() ? "ctrl+backspace" : "backspace";
    case "\x1b[Z": return "shift+tab";
    case "\x1b\x7f":
    case "\x1b\b": return "alt+backspace";
  }
  if (!active) {
    if (data === "\n") return "enter";
    if (data === "\x1b\r") return "alt+enter";
    if (data === "\x1b ") return "alt+space";
    if (data === "\x1bB") return "alt+left";
    if (data === "\x1bF") return "alt+right";
    if (data.length === 2 && data[0] === "\x1b") {
      const code = data.charCodeAt(1);
      if (code >= 1 && code <= 26) return `ctrl+alt+${String.fromCharCode(code + 96)}`;
      // Legacy Alt+key: ESC and the key.
      const key = String.fromCharCode(code);
      if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || SYMBOL_KEYS.has(key))
        return `alt+${key}`;
    }
  }
  switch (data) {
    case "\x1b[A": return "up";
    case "\x1b[B": return "down";
    case "\x1b[C": return "right";
    case "\x1b[D": return "left";
    case "\x1b[H":
    case "\x1bOH": return "home";
    case "\x1b[F":
    case "\x1bOF": return "end";
    case "\x1b[3~": return "delete";
    case "\x1b[5~": return "pageUp";
    case "\x1b[6~": return "pageDown";
  }
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    if (code >= 1 && code <= 26) return `ctrl+${String.fromCharCode(code + 96)}`;
    if (code >= 32 && code <= 126) return data;
  }
  return undefined;
}

const PRINTABLE_MODIFIERS = SHIFT | LOCK_MASK;

function printable(codepoint: number) {
  try {
    return String.fromCodePoint(codepoint);
  } catch {
    return undefined;
  }
}

/**
 * The character a Kitty CSI-u sequence types: plain or Shift keys only
 * (preferring the shifted key), never Ctrl/Alt/Super, control characters
 * or functional keys such as F13 or media keys.
 */
export function decodeKittyPrintable(data: string): string | undefined {
  if (data.charCodeAt(data.length - 1) !== 0x75) return undefined; // "u"
  const match = CSI_U.exec(data);
  if (!match) return undefined;
  const codepoint = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(codepoint)) return undefined;
  const shiftedKey = match[2] ? Number.parseInt(match[2], 10) : undefined;
  const modValue = match[4] ? Number.parseInt(match[4], 10) : 1;
  const modifier = Number.isFinite(modValue) ? modValue - 1 : 0;
  if ((modifier & ~PRINTABLE_MODIFIERS) !== 0) return undefined;
  let effective = modifier & SHIFT && shiftedKey !== undefined ? shiftedKey : codepoint;
  effective = normalizeFunctional(effective);
  if (!Number.isFinite(effective) || effective < 32) return undefined;
  if (effective >= KITTY_FUNCTIONAL_PUA_START && effective <= KITTY_FUNCTIONAL_PUA_END)
    return undefined;
  return printable(effective);
}

function decodeModifyOtherKeysPrintable(data: string) {
  const parsed = parseModifyOtherKeys(data);
  if (!parsed) return undefined;
  if ((parsed.modifier & ~LOCK_MASK & ~SHIFT) !== 0) return undefined;
  if (!Number.isFinite(parsed.codepoint) || parsed.codepoint < 32) return undefined;
  return printable(parsed.codepoint);
}

/** The character a CSI-u or modifyOtherKeys sequence types, if any. */
export const decodePrintableKey = (data: string) =>
  decodeKittyPrintable(data) ?? decodeModifyOtherKeysPrintable(data);
