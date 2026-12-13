// Terminal width of text: grapheme widths, ANSI/OSC/APC sequences, tabs,
// truncation and column slices. Behaviour matches pi-tui 1.5.2's utils
// (MIT, Copyright (c) 2025 Mario Zechner; see ../LICENSE.pi-tui), from
// which the width rules are taken, so lines lay out exactly as before;
// tests/tui-text-parity.test.ts compares the two on a shared corpus.
//
// 导读：`visibleWidth` 量宽度，`truncateToWidth` 截断，`sliceByColumn` 按列取一段。
// 都以“用户看到的一个字符”（grapheme）为单位，并跳过颜色等转义序列。纯 ASCII 走
// 快速路径，因为每帧都会大量调用。
import { eastAsianWidth } from "./east-asian-width.ts";

export const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** The shared grapheme segmenter. */
export const getGraphemeSegmenter = () => graphemeSegmenter;
/** The shared word segmenter. */
export const getWordSegmenter = () => wordSegmenter;

export const cjkBreakRegex =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
// CJK letters stay part of words and paths; only punctuation separates prose from completions.
export const cjkPunctuationRegex = new RegExp(
  `(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
  "u",
);
export const autocompleteSeparatorRegex = new RegExp(
  `(?:\\s|${cjkPunctuationRegex.source})`,
  "u",
);
export const autocompleteBoundaryRegex = new RegExp(
  `(?:^|${autocompleteSeparatorRegex.source})`,
  "u",
);
export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

export function isWhitespaceChar(char: string): boolean {
  return /\s/.test(char);
}

// ---------------------------------------------------------------------------
// Grapheme widths (the string-width rules, with terminal adjustments)

// The v flag (set operations) is spelled out for the ES2023 compile target.
const zeroWidthRegex = new RegExp(
  String.raw`^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$`,
  "v",
);
const leadingNonPrintingRegex = new RegExp(
  String.raw`^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+`,
  "v",
);
const nonPrintingCharRegex = new RegExp(
  String.raw`^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$`,
  "v",
);
const markCharRegex = new RegExp(String.raw`^\p{Mark}$`, "v");
// Marks terminals give a cell even after a base character: spacing marks and
// the non-spacing exceptions of legacy wcwidth tables.
const terminalSpacingMarkRegex = new RegExp(
  String.raw`^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$`,
  "v",
);
const rgiEmojiRegex = new RegExp(String.raw`^\p{RGI_Emoji}$`, "v");

/** A cheap test that rules out most clusters before the RGI emoji regex. */
function couldBeEmoji(segment: string): boolean {
  const cp = segment.codePointAt(0)!;
  return (
    (cp >= 0x1f000 && cp <= 0x1fbff) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b50 && cp <= 0x2b55) ||
    segment.includes("️") ||
    segment.length > 2
  );
}

export function graphemeWidth(segment: string): number {
  if (segment.length === 1) {
    const code = segment.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code === 0x09) return 3;
  }
  if (terminalSpacingMarkRegex.test(segment)) return [...segment].length;
  if (zeroWidthRegex.test(segment)) return 0;
  if (couldBeEmoji(segment) && rgiEmojiRegex.test(segment)) return 2;
  const base = segment.replace(leadingNonPrintingRegex, "");
  const cp = base.codePointAt(0);
  if (cp === undefined) return 0;
  // Regional indicators render wide even alone (mid-stream flags).
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;
  let width: number = eastAsianWidth(cp);
  // A cluster can hold several code points terminals give cells to: Indic
  // consonants after marks, halfwidth/fullwidth forms, Thai/Lao AM vowels.
  let followsMark = false;
  let first = true;
  for (const char of base) {
    if (first) {
      first = false;
      continue;
    }
    if (terminalSpacingMarkRegex.test(char)) {
      width += 1;
      followsMark = false;
    } else if (markCharRegex.test(char)) followsMark = true;
    else if (!nonPrintingCharRegex.test(char)) {
      const c = char.codePointAt(0)!;
      if (followsMark || (c >= 0xff00 && c <= 0xffef))
        width += eastAsianWidth(c);
      else if (c === 0x0e33 || c === 0x0eb3) width += 1;
      followsMark = false;
    }
  }
  return width;
}

// ---------------------------------------------------------------------------
// Escape sequences

/** Length of the CSI, OSC or APC sequence at `pos`, or 0 when there is none. */
export function ansiCodeLength(str: string, pos: number): number {
  if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) return 0;
  const next = str[pos + 1];
  if (next === "[") {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      // m, G, K, H, J
      if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a)
        return j + 1 - pos;
    }
    return 0;
  }
  if (next === "]" || next === "_") {
    for (let j = pos + 2; j < str.length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07) return j + 1 - pos;
      if (c === 0x1b && str[j + 1] === "\\") return j + 2 - pos;
    }
  }
  return 0;
}

export function extractAnsiCode(
  str: string,
  pos: number,
): { code: string; length: number } | null {
  const length = ansiCodeLength(str, pos);
  return length > 0 ? { code: str.substring(pos, pos + length), length } : null;
}

/** Where the visible run starting at `from` ends: the next escape sequence (or tab). */
export function runEnd(str: string, from: number, tabs: boolean): number {
  for (let j = from; j < str.length; j++) {
    const code = str.charCodeAt(j);
    if (tabs && code === 0x09) return j;
    if (code === 0x1b && ansiCodeLength(str, j) > 0) return j;
  }
  return str.length;
}

/** The OSC 8 close for a hyperlink still open at the end of `prefix`. */
function activeOsc8Close(prefix: string): string {
  if (!prefix.includes("\x1b]8;")) return "";
  let terminator: string | null = null;
  let i = 0;
  while (i < prefix.length) {
    const ansi = extractAnsiCode(prefix, i);
    if (!ansi) {
      i++;
      continue;
    }
    const code = ansi.code;
    if (code.startsWith("\x1b]8;")) {
      const end = code.endsWith("\x07") ? "\x07" : "\x1b\\";
      const body = code.slice(4, end === "\x07" ? -1 : -2);
      const separator = body.indexOf(";");
      if (separator !== -1) terminator = body.slice(separator + 1) ? end : null;
    }
    i += ansi.length;
  }
  return terminator ? `\x1b]8;;${terminator}` : "";
}

// ---------------------------------------------------------------------------
// Width

/** Width of printable ASCII, tabs and escape sequences, or -1 for anything else. */
function asciiVisibleWidth(str: string): number {
  let width = 0;
  let i = 0;
  while (i < str.length) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      width++;
      i++;
    } else if (code === 0x09) {
      width += 3;
      i++;
    } else if (code === 0x1b) {
      const length = ansiCodeLength(str, i);
      if (length === 0) return -1;
      i += length;
    } else return -1;
  }
  return width;
}

const WIDTH_CACHE_SIZE = 512;
const widthCache = new Map<string, number>();

/** The width of a string in terminal columns. */
export function visibleWidth(str: string): number {
  if (str.length === 0) return 0;
  const ascii = asciiVisibleWidth(str);
  if (ascii !== -1) return ascii;
  const cached = widthCache.get(str);
  if (cached !== undefined) return cached;
  let clean = str.includes("\t") ? str.replace(/\t/g, "   ") : str;
  let escape = clean.indexOf("\x1b");
  if (escape !== -1) {
    let stripped = "";
    let copyFrom = 0;
    while (escape !== -1) {
      const length = ansiCodeLength(clean, escape);
      if (length > 0) {
        stripped += clean.slice(copyFrom, escape);
        escape += length;
        copyFrom = escape;
      } else escape++;
      escape = clean.indexOf("\x1b", escape);
    }
    clean = stripped + clean.slice(copyFrom);
  }
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(clean))
    width += graphemeWidth(segment);
  if (widthCache.size >= WIDTH_CACHE_SIZE)
    widthCache.delete(widthCache.keys().next().value!);
  widthCache.set(str, width);
  return width;
}

// ---------------------------------------------------------------------------
// Truncation

export function isPrintableAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/** The longest prefix of `text` that fits in `maxWidth` columns. */
function truncateFragment(
  text: string,
  maxWidth: number,
): { text: string; width: number } {
  if (maxWidth <= 0 || text.length === 0) return { text: "", width: 0 };
  if (isPrintableAscii(text)) {
    const clipped = text.slice(0, maxWidth);
    return { text: clipped, width: clipped.length };
  }
  let result = "";
  let width = 0;
  if (!text.includes("\x1b") && !text.includes("\t")) {
    for (const { segment } of graphemeSegmenter.segment(text)) {
      const w = graphemeWidth(segment);
      if (width + w > maxWidth) break;
      result += segment;
      width += w;
    }
    return { text: result, width };
  }
  let i = 0;
  let pendingAnsi = "";
  while (i < text.length) {
    const ansi = extractAnsiCode(text, i);
    if (ansi) {
      pendingAnsi += ansi.code;
      i += ansi.length;
      continue;
    }
    if (text[i] === "\t") {
      if (width + 3 > maxWidth) break;
      result += pendingAnsi + "\t";
      pendingAnsi = "";
      width += 3;
      i++;
      continue;
    }
    let end = i;
    while (
      end < text.length &&
      text[end] !== "\t" &&
      !extractAnsiCode(text, end)
    )
      end++;
    for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
      const w = graphemeWidth(segment);
      if (width + w > maxWidth) return { text: result, width };
      result += pendingAnsi + segment;
      pendingAnsi = "";
      width += w;
    }
    i = end;
  }
  return { text: result, width };
}

function finishTruncation(
  prefix: string,
  prefixWidth: number,
  ellipsis: string,
  ellipsisWidth: number,
  maxWidth: number,
  pad: boolean,
): string {
  const reset = "\x1b[0m";
  const close = activeOsc8Close(prefix);
  const result = ellipsis
    ? `${prefix}${close}${reset}${ellipsis}${reset}`
    : `${prefix}${close}${reset}`;
  return pad
    ? result + " ".repeat(Math.max(0, maxWidth - prefixWidth - ellipsisWidth))
    : result;
}

/**
 * `text` cut to `maxWidth` columns with `ellipsis` at the cut, keeping escape
 * sequences, closing an open hyperlink and resetting style; with `pad`,
 * filled with spaces to exactly `maxWidth`.
 */
export function truncateToWidth(
  text: string,
  maxWidth: number,
  ellipsis = "...",
  pad = false,
): string {
  if (maxWidth <= 0) return "";
  if (text.length === 0) return pad ? " ".repeat(maxWidth) : "";
  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    const textWidth = visibleWidth(text);
    if (textWidth <= maxWidth)
      return pad ? text + " ".repeat(maxWidth - textWidth) : text;
    const clipped = truncateFragment(ellipsis, maxWidth);
    if (clipped.width === 0) return pad ? " ".repeat(maxWidth) : "";
    return finishTruncation("", 0, clipped.text, clipped.width, maxWidth, pad);
  }
  if (isPrintableAscii(text)) {
    if (text.length <= maxWidth)
      return pad ? text + " ".repeat(maxWidth - text.length) : text;
    const target = maxWidth - ellipsisWidth;
    return finishTruncation(
      text.slice(0, target),
      target,
      ellipsis,
      ellipsisWidth,
      maxWidth,
      pad,
    );
  }
  const target = maxWidth - ellipsisWidth;
  let result = "";
  let pendingAnsi = "";
  let seen = 0;
  let kept = 0;
  let keeping = true;
  let overflowed = false;
  let i = 0;
  const plain = !text.includes("\x1b") && !text.includes("\t");
  outer: while (i < text.length) {
    if (!plain) {
      const length = ansiCodeLength(text, i);
      if (length > 0) {
        pendingAnsi += text.slice(i, i + length);
        i += length;
        continue;
      }
    }
    const end = plain ? text.length : runEnd(text, i, true);
    if (end === i) {
      // A tab: three columns.
      if (keeping && kept + 3 <= target) {
        result += pendingAnsi + "\t";
        pendingAnsi = "";
        kept += 3;
      } else {
        keeping = false;
        pendingAnsi = "";
      }
      seen += 3;
      if (seen > maxWidth) {
        overflowed = true;
        break;
      }
      i++;
      continue;
    }
    const run = text.slice(i, end);
    if (isPrintableAscii(run)) {
      // One column per character: take the run's columns at once.
      const taken = Math.min(run.length, maxWidth - seen + 1);
      const fit = keeping ? Math.min(taken, target - kept) : 0;
      if (fit > 0) {
        result += pendingAnsi + run.slice(0, fit);
        pendingAnsi = "";
        kept += fit;
      }
      if (fit < taken) {
        keeping = false;
        pendingAnsi = "";
      }
      seen += taken;
      if (seen > maxWidth) {
        overflowed = true;
        break;
      }
    } else
      for (const { segment } of graphemeSegmenter.segment(run)) {
        const width = graphemeWidth(segment);
        if (keeping && kept + width <= target) {
          result += pendingAnsi + segment;
          pendingAnsi = "";
          kept += width;
        } else {
          keeping = false;
          pendingAnsi = "";
        }
        seen += width;
        if (seen > maxWidth) {
          overflowed = true;
          break outer;
        }
      }
    i = end;
  }
  if (!overflowed && i >= text.length)
    return pad ? text + " ".repeat(Math.max(0, maxWidth - seen)) : text;
  return finishTruncation(result, kept, ellipsis, ellipsisWidth, maxWidth, pad);
}

// ---------------------------------------------------------------------------
// Column slices

/**
 * The visible columns [startCol, startCol + length) of a line, with the
 * escape sequences that style them. With `strict`, a wide character that
 * would cross the end is left out.
 */
export function sliceByColumn(
  line: string,
  startCol: number,
  length: number,
  strict = false,
): string {
  return slice(line, startCol, length, strict);
}

/** Like sliceByColumn, with the slice's visible width. */
export function sliceWithWidth(
  line: string,
  startCol: number,
  length: number,
  strict = false,
): { text: string; width: number } {
  const text = slice(line, startCol, length, strict);
  return { text, width: sliceWidth };
}

/** The visible width of the last slice, kept out of its result to save allocating. */
let sliceWidth = 0;

function slice(
  line: string,
  startCol: number,
  length: number,
  strict: boolean,
): string {
  sliceWidth = 0;
  if (length <= 0) return "";
  const endCol = startCol + length;
  let result = "";
  let width = 0;
  let col = 0;
  let i = 0;
  let pendingAnsi = "";
  while (i < line.length) {
    const length = ansiCodeLength(line, i);
    if (length > 0) {
      const code = line.slice(i, i + length);
      // Cursor markers (APC) are one-shot commands, not style: they never
      // carry over from before the range.
      if (col >= startCol && col < endCol) {
        result += pendingAnsi + code;
        pendingAnsi = "";
      } else if (col < startCol && !code.startsWith("\x1b_"))
        pendingAnsi += code;
      i += length;
      continue;
    }
    const textEnd = runEnd(line, i, false);
    const run = line.slice(i, textEnd);
    if (isPrintableAscii(run)) {
      // One column per character: the overlap with the range at once.
      const from = Math.max(0, startCol - col);
      const to = Math.min(run.length, endCol - col);
      if (to > from) {
        result += pendingAnsi + run.slice(from, to);
        pendingAnsi = "";
        width += to - from;
      }
      col += Math.min(run.length, endCol - col);
      i = textEnd;
      if (col >= endCol) break;
      continue;
    }
    for (const { segment } of graphemeSegmenter.segment(run)) {
      const w = graphemeWidth(segment);
      if (col >= startCol && col < endCol && (!strict || col + w <= endCol)) {
        result += pendingAnsi + segment;
        pendingAnsi = "";
        width += w;
      }
      col += w;
      if (col >= endCol) break;
    }
    i = textEnd;
    if (col >= endCol) break;
  }
  sliceWidth = width;
  return result;
}
