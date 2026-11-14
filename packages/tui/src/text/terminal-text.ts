// Terminal-line helpers for the render loop and the alternate screen: plain
// text of a styled line, the cells of the grapheme under a column, the OSC 8
// link under a column, the background active at a line's end, and output
// normalization. Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario
// Zechner; see ../vendor/pi-tui/LICENSE); compared in
// tests/tui-kernel-parity.test.ts.
import { AnsiCodeTracker } from "./ansi.ts";
import { ansiCodeLength, extractAnsiCode, graphemeSegmenter, graphemeWidth, runEnd } from "./width.ts";

/** The visible text of a line: CSI, OSC and APC sequences removed. */
export function stripTerminalSequences(text: string) {
  if (!text.includes("\x1b")) return text;
  let result = "";
  let i = 0;
  while (i < text.length) {
    const length = ansiCodeLength(text, i);
    if (length > 0) {
      i += length;
      continue;
    }
    const end = runEnd(text, i + 1, false);
    result += text.slice(i, end);
    i = end;
  }
  return result;
}

/** The cells of the grapheme at visible `column`. */
export function getGraphemeCellRange(line: string, column: number) {
  let current = 0;
  let i = 0;
  while (i < line.length) {
    const length = ansiCodeLength(line, i);
    if (length > 0) {
      i += length;
      continue;
    }
    const end = runEnd(line, i, false);
    for (const { segment } of graphemeSegmenter.segment(line.slice(i, end))) {
      const width = graphemeWidth(segment);
      if (width > 0 && column >= current && column < current + width)
        return { start: current, end: current + width };
      current += width;
    }
    i = end;
  }
  return undefined;
}

const OSC8 = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)$/;

/** The OSC 8 hyperlink covering visible `column`. */
export function getOsc8LinkAtColumn(line: string, column: number) {
  let url: string | undefined;
  let current = 0;
  let i = 0;
  while (i < line.length) {
    const ansi = extractAnsiCode(line, i);
    if (ansi) {
      const link = OSC8.exec(ansi.code);
      if (link) url = link[1] || undefined;
      i += ansi.length;
      continue;
    }
    const end = runEnd(line, i, false);
    for (const { segment } of graphemeSegmenter.segment(line.slice(i, end))) {
      const width = segment === "\t" ? 3 : graphemeWidth(segment);
      if (column >= current && column < current + width) return url;
      current += width;
    }
    i = end;
  }
  return undefined;
}

/** The background color still active at the end of a styled line. */
export function getActiveBackgroundAnsi(text: string) {
  const tracker = new AnsiCodeTracker();
  let i = text.indexOf("\x1b");
  while (i !== -1) {
    const length = ansiCodeLength(text, i);
    if (length > 0) {
      tracker.process(text.substring(i, i + length));
      i += length;
    } else i++;
    i = text.indexOf("\x1b", i);
  }
  return tracker.getActiveBackgroundCode();
}

const THAI_LAO_AM = /[ำຳ]/;
const THAI_LAO_AM_GLOBAL = /[ำຳ]/g;

/**
 * Text as written to the terminal: Thai/Lao AM vowels decomposed (some
 * terminals leave stale cells repainting the precomposed form), and visible
 * tabs as three spaces, the width layout gives them, so terminal tab stops
 * cannot wrap a line. Tabs inside escape sequences stay.
 */
export function normalizeTerminalOutput(text: string) {
  let normalized = text;
  if (THAI_LAO_AM.test(normalized))
    normalized = normalized.replace(THAI_LAO_AM_GLOBAL, (char) =>
      char === "ำ" ? "ํา" : "ໍາ",
    );
  if (!normalized.includes("\t")) return normalized;
  let result = "";
  let i = 0;
  while (i < normalized.length) {
    const length = ansiCodeLength(normalized, i);
    if (length > 0) {
      result += normalized.substring(i, i + length);
      i += length;
      continue;
    }
    result += normalized[i] === "\t" ? "   " : normalized[i];
    i++;
  }
  return result;
}
