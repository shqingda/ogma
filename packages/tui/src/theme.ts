import type { MarkdownTheme } from "./primitives.ts";
import { highlightCode } from "./highlight.ts";

let light = false;
const color = (text: string, start: string, end = "\x1b[39m") =>
  process.env.NO_COLOR === undefined ? start + text + end : text;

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
  color(text, `\x1b[38;2;${accentRgb()}m`);
export const muted = (text: string) =>
  color(text, light ? "\x1b[38;2;98;98;90m" : "\x1b[38;2;167;167;156m");
export const bold = (text: string) => color(text, "\x1b[1m", "\x1b[22m");
export const error = (text: string) => color(text, "\x1b[31m");
/** The running indicator uses the same blue as the accent and the brand. */
export const working = (text: string) =>
  color(text, `\x1b[38;2;${accentRgb()}m`);
/** Grok-style image chip. Green on both the day and night conversation bars. */
export const imageChip = (text: string) =>
  color(text, light ? "\x1b[38;2;22;140;62m" : "\x1b[38;2;86;214;126m");

/** User turns keep a full-width bar in a quiet blue wash until the margin layout (TODO E1) replaces it. */
export function userMessageStyle() {
  if (process.env.NO_COLOR !== undefined) return;
  return light
    ? {
        background: "\x1b[48;2;228;235;245m",
        foreground: "\x1b[38;2;26;34;51m",
      }
    : {
        background: "\x1b[48;2;31;42;58m",
        foreground: "\x1b[38;2;238;242;248m",
      };
}
export const selected = (text: string) =>
  color(text, "\x1b[48;2;43;95;166m\x1b[38;2;255;255;255m", "\x1b[49m\x1b[39m");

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
  color(
    text,
    light
      ? "\x1b[48;2;225;225;220m\x1b[38;2;18;18;15m"
      : "\x1b[48;2;55;55;50m\x1b[38;2;245;245;240m",
    "\x1b[49m\x1b[39m",
  );
