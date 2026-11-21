import type { MarkdownTheme } from "./primitives.ts";
import { highlightCode } from "./highlight.ts";

let light = false;
let trueColor = true;
const color = (text: string, start: string, end = "\x1b[39m") =>
  process.env.NO_COLOR === undefined ? start + text + end : text;

/**
 * Without truecolor support, RGB colors become their nearest xterm-256
 * entry. The truecolor output is unchanged, so recorded parity stays exact.
 */
export function setTrueColor(enabled: boolean) {
  trueColor = enabled;
}
const CUBE = [0, 95, 135, 175, 215, 255];
function xterm256(r: number, g: number, b: number) {
  const level = (v: number) =>
    CUBE.reduce(
      (best, c, i) => (Math.abs(c - v) < Math.abs(CUBE[best]! - v) ? i : best),
      0,
    );
  const [ri, gi, bi] = [level(r), level(g), level(b)];
  const distance = (x: number, y: number, z: number) =>
    (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  const cube = distance(CUBE[ri]!, CUBE[gi]!, CUBE[bi]!);
  const grayIndex = Math.max(
    0,
    Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)),
  );
  const gray = 8 + grayIndex * 10;
  return distance(gray, gray, gray) < cube
    ? 232 + grayIndex
    : 16 + 36 * ri + 6 * gi + bi;
}
/** SGR parameters for an "r;g;b" color: `38;2;…` or, without truecolor, `38;5;N`. */
export function rgb(value: string, layer: "fg" | "bg" = "fg") {
  const prefix = layer === "fg" ? "38" : "48";
  if (trueColor) return `${prefix};2;${value}`;
  const [r, g, b] = value.split(";").map(Number) as [number, number, number];
  return `${prefix};5;${xterm256(r, g, b)}`;
}

/** Terminal background remains untouched; only small semantic accents are colored. */
export function setColorScheme(isLight: boolean) {
  light = isLight;
}
export function isLightScheme() {
  return light;
}
/** Ogma Blue #2B5FA6 on light terminals, Night #7AA8EA on dark ones (both >= 5.9:1). */
const accentRgb = () => (light ? "43;95;166" : "122;168;234");
export const accent = (text: string) =>
  color(text, `\x1b[${rgb(accentRgb())}m`);
export const muted = (text: string) =>
  color(
    text,
    light ? `\x1b[${rgb("98;98;90")}m` : `\x1b[${rgb("167;167;156")}m`,
  );
export const bold = (text: string) => color(text, "\x1b[1m", "\x1b[22m");
export const error = (text: string) => color(text, "\x1b[31m");
/** The running indicator uses the same blue as the accent and the brand. */
export const working = (text: string) =>
  color(text, `\x1b[${rgb(accentRgb())}m`);
/** Grok-style image chip. Green on both the day and night conversation bars. */
export const imageChip = (text: string) =>
  color(
    text,
    light ? `\x1b[${rgb("22;140;62")}m` : `\x1b[${rgb("86;214;126")}m`,
  );

/**
 * Under NO_COLOR, focus is still visible: reverse video is an attribute, not
 * a color, and keeps the width the same.
 */
const inverse = (text: string) => `\x1b[7m${text}\x1b[27m`;
// One NO_COLOR read per call: process.env access is slow in a render loop.
export const selected = (text: string) =>
  process.env.NO_COLOR !== undefined
    ? inverse(text)
    : `\x1b[${rgb("43;95;166", "bg")}m\x1b[${rgb("255;255;255")}m${text}\x1b[49m\x1b[39m`;

/** Subtle full-width surface tint for the composer body; untouched under NO_COLOR. */
export const composerSurface = (text: string) =>
  color(
    text,
    light
      ? `\x1b[${rgb("242;244;248", "bg")}m`
      : `\x1b[${rgb("31;34;42", "bg")}m`,
    "\x1b[49m",
  );

export const editorTheme = {
  borderColor: muted,
  selectList: {
    selectedPrefix: accent,
    selectedText: selected,
    description: muted,
    scrollInfo: muted,
    noMatch: muted,
  },
};

const identity = (text: string) => text;
export const markdownTheme: MarkdownTheme = {
  heading: bold,
  link: accent,
  linkUrl: muted,
  code: accent,
  codeBlock: identity,
  codeBlockBorder: muted,
  highlightCode,
  quote: muted,
  quoteBorder: muted,
  hr: muted,
  listBullet: accent,
  bold,
  italic: (text) => color(text, "\x1b[3m", "\x1b[23m"),
  strikethrough: identity,
  underline: identity,
};

export const neutralSelected = (text: string) =>
  process.env.NO_COLOR !== undefined
    ? inverse(text)
    : `${
        light
          ? `\x1b[${rgb("225;225;220", "bg")}m\x1b[${rgb("18;18;15")}m`
          : `\x1b[${rgb("55;55;50", "bg")}m\x1b[${rgb("245;245;240")}m`
      }${text}\x1b[49m\x1b[39m`;
