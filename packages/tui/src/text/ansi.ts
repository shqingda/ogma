// Styled text across line breaks: SGR/OSC 8 state tracking, word wrapping
// that keeps styles, background fill, and compositing one line over another.
// Behaviour matches pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../LICENSE.pi-tui), from which it is ported, so text wraps exactly as
// before; tests/tui-text-parity.test.ts compares the two.
//
// 导读：`wrapTextWithAnsi` 折行并把样式带到下一行，`compositeTuiLine` 把一行叠到
// 另一行上。折行后每行都要能单独输出，所以行尾关掉样式，下一行开头重新打开。
import {
  ansiCodeLength,
  cjkBreakRegex,
  graphemeSegmenter,
  graphemeWidth,
  isPrintableAscii,
  runEnd,
  sliceByColumn,
  sliceWithWidth,
  visibleWidth,
} from "./width.ts";

type Hyperlink = { params: string; url: string; terminator: string };

/** An OSC 8 hyperlink: the link, null for a close, undefined for other codes. */
function parseOsc8(code: string): Hyperlink | null | undefined {
  if (!code.startsWith("\x1b]8;")) return undefined;
  const terminator = code.endsWith("\x07") ? "\x07" : "\x1b\\";
  const body = code.slice(4, terminator === "\x07" ? -1 : -2);
  const separator = body.indexOf(";");
  if (separator === -1) return undefined;
  const url = body.slice(separator + 1);
  return url ? { params: body.slice(0, separator), url, terminator } : null;
}

const SGR = /\x1b\[([\d;]*)m/;

/** The SGR attributes and hyperlink in effect, to carry styles across breaks. */
export class AnsiCodeTracker {
  private bold = false;
  private dim = false;
  private italic = false;
  private underline = false;
  private blink = false;
  private inverse = false;
  private hidden = false;
  private strikethrough = false;
  private fgColor: string | null = null;
  private bgColor: string | null = null;
  private activeHyperlink: Hyperlink | null = null;

  process(code: string): void {
    // Hyperlinks keep their terminator: some terminals only make
    // BEL-terminated links clickable.
    const hyperlink = parseOsc8(code);
    if (hyperlink !== undefined) {
      this.activeHyperlink = hyperlink;
      return;
    }
    if (!code.endsWith("m")) return;
    const match = code.match(SGR);
    if (!match) return;
    const params = match[1]!;
    if (params === "" || params === "0") {
      this.reset();
      return;
    }
    const parts = params.split(";");
    let i = 0;
    while (i < parts.length) {
      const value = Number.parseInt(parts[i]!, 10);
      if (value === 38 || value === 48) {
        const color =
          parts[i + 1] === "5" && parts[i + 2] !== undefined
            ? parts.slice(i, i + 3)
            : parts[i + 1] === "2" && parts[i + 4] !== undefined
              ? parts.slice(i, i + 5)
              : undefined;
        if (color) {
          if (value === 38) this.fgColor = color.join(";");
          else this.bgColor = color.join(";");
          i += color.length;
          continue;
        }
      }
      switch (value) {
        case 0:
          this.reset();
          break;
        case 1:
          this.bold = true;
          break;
        case 2:
          this.dim = true;
          break;
        case 3:
          this.italic = true;
          break;
        case 4:
          this.underline = true;
          break;
        case 5:
          this.blink = true;
          break;
        case 7:
          this.inverse = true;
          break;
        case 8:
          this.hidden = true;
          break;
        case 9:
          this.strikethrough = true;
          break;
        case 21:
          this.bold = false;
          break;
        case 22:
          this.bold = false;
          this.dim = false;
          break;
        case 23:
          this.italic = false;
          break;
        case 24:
          this.underline = false;
          break;
        case 25:
          this.blink = false;
          break;
        case 27:
          this.inverse = false;
          break;
        case 28:
          this.hidden = false;
          break;
        case 29:
          this.strikethrough = false;
          break;
        case 39:
          this.fgColor = null;
          break;
        case 49:
          this.bgColor = null;
          break;
        default:
          if ((value >= 30 && value <= 37) || (value >= 90 && value <= 97))
            this.fgColor = String(value);
          else if (
            (value >= 40 && value <= 47) ||
            (value >= 100 && value <= 107)
          )
            this.bgColor = String(value);
      }
      i++;
    }
  }

  /** SGR reset; an open hyperlink stays open. */
  reset(): void {
    this.bold = this.dim = this.italic = this.underline = false;
    this.blink = this.inverse = this.hidden = this.strikethrough = false;
    this.fgColor = this.bgColor = null;
  }

  clear(): void {
    this.reset();
    this.activeHyperlink = null;
  }

  /** The codes that reopen the current style and hyperlink. */
  getActiveCodes(): string {
    const codes: string[] = [];
    if (this.bold) codes.push("1");
    if (this.dim) codes.push("2");
    if (this.italic) codes.push("3");
    if (this.underline) codes.push("4");
    if (this.blink) codes.push("5");
    if (this.inverse) codes.push("7");
    if (this.hidden) codes.push("8");
    if (this.strikethrough) codes.push("9");
    if (this.fgColor) codes.push(this.fgColor);
    if (this.bgColor) codes.push(this.bgColor);
    let result = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
    const link = this.activeHyperlink;
    if (link) result += `\x1b]8;${link.params};${link.url}${link.terminator}`;
    return result;
  }

  getActiveBackgroundCode(): string {
    return this.bgColor ? `\x1b[${this.bgColor}m` : "";
  }

  /**
   * What must end at a line break so it does not bleed into padding:
   * underline, strikethrough and an open hyperlink (all reopened on the
   * next line by getActiveCodes).
   */
  getLineEndReset(): string {
    let result = "";
    if (this.underline) result += "\x1b[24m";
    if (this.strikethrough) result += "\x1b[29m";
    if (this.activeHyperlink)
      result += `\x1b]8;;${this.activeHyperlink.terminator}`;
    return result;
  }
}

function updateTracker(text: string, tracker: AnsiCodeTracker): void {
  let i = text.indexOf("\x1b");
  while (i !== -1) {
    const length = ansiCodeLength(text, i);
    if (length > 0) {
      tracker.process(text.substring(i, i + length));
      i += length;
    } else i++;
    i = text.indexOf("\x1b", i);
  }
}

/** Only the escape sequences of a string. */
function extractAnsiCodes(str: string): string {
  let result = "";
  let i = str.indexOf("\x1b");
  while (i !== -1) {
    const length = ansiCodeLength(str, i);
    if (length > 0) {
      result += str.substring(i, i + length);
      i += length;
    } else i++;
    i = str.indexOf("\x1b", i);
  }
  return result;
}

const WHITESPACE = /\s/;

/** Whether a token's visible text is only whitespace (its codes skipped). */
function isWhitespaceToken(token: string): boolean {
  let i = 0;
  while (i < token.length) {
    const code = token.charCodeAt(i);
    if (code === 0x1b) {
      const length = ansiCodeLength(token, i);
      if (length === 0) return false; // a lone ESC is visible
      i += length;
    } else if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) i++;
    else if (code < 0x80 || !WHITESPACE.test(token[i]!)) return false;
    else i++;
  }
  return true;
}

/**
 * Words, runs of spaces and single CJK characters, each with the codes that
 * precede it attached.
 */
function tokens(text: string): string[] {
  const result: string[] = [];
  let current = "";
  let pendingAnsi = "";
  let currentIsSpace = false;
  let i = 0;
  while (i < text.length) {
    const length = ansiCodeLength(text, i);
    if (length > 0) {
      pendingAnsi += text.slice(i, i + length);
      i += length;
      continue;
    }
    const end = runEnd(text, i + 1, false);
    const chunk = text.slice(i, end);
    i = end;
    if (isPrintableAscii(chunk)) {
      // Whole runs of spaces or of other characters at once.
      let j = 0;
      while (j < chunk.length) {
        const space = chunk.charCodeAt(j) === 0x20;
        let k = j + 1;
        while (k < chunk.length && (chunk.charCodeAt(k) === 0x20) === space)
          k++;
        if (current && currentIsSpace !== space) {
          result.push(current);
          current = "";
        }
        current += pendingAnsi + chunk.slice(j, k);
        pendingAnsi = "";
        currentIsSpace = space;
        j = k;
      }
      continue;
    }
    for (const { segment } of graphemeSegmenter.segment(chunk)) {
      const space = segment === " ";
      if (!space && cjkBreakRegex.test(segment)) {
        if (current) result.push(current);
        current = "";
        result.push(pendingAnsi + segment);
        pendingAnsi = "";
        continue;
      }
      if (current && currentIsSpace !== space) {
        result.push(current);
        current = "";
      }
      current += pendingAnsi + segment;
      pendingAnsi = "";
      currentIsSpace = space;
    }
  }
  if (pendingAnsi) {
    if (current) current += pendingAnsi;
    else if (result.length > 0) result[result.length - 1] += pendingAnsi;
    else current = pendingAnsi;
  }
  if (current) result.push(current);
  return result;
}

/** A word wider than a line, broken at grapheme boundaries. */
function breakLongWord(
  word: string,
  width: number,
  tracker: AnsiCodeTracker,
): string[] {
  const lines: string[] = [];
  let line = tracker.getActiveCodes();
  let lineWidth = 0;
  const place = (grapheme: string) => {
    if (!grapheme) return;
    const w = visibleWidth(grapheme);
    if (lineWidth + w > width) {
      line += tracker.getLineEndReset();
      lines.push(line);
      line = tracker.getActiveCodes();
      lineWidth = 0;
    }
    line += grapheme;
    lineWidth += w;
  };
  let i = 0;
  while (i < word.length) {
    const length = ansiCodeLength(word, i);
    if (length > 0) {
      const code = word.slice(i, i + length);
      line += code;
      tracker.process(code);
      i += length;
      continue;
    }
    const end = runEnd(word, i, false);
    for (const { segment } of graphemeSegmenter.segment(word.slice(i, end)))
      place(segment);
    i = end;
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

function wrapSingleLine(line: string, width: number): string[] {
  if (!line) return [""];
  if (visibleWidth(line) <= width) return [line];
  const wrapped: string[] = [];
  const tracker = new AnsiCodeTracker();
  let current = "";
  let currentWidth = 0;
  for (const token of tokens(line)) {
    const tokenWidth = visibleWidth(token);
    const whitespace = isWhitespaceToken(token);
    if (tokenWidth > width && !whitespace) {
      if (current) {
        // Trim before the reset, which would otherwise block the final trim.
        wrapped.push(current.trimEnd() + tracker.getLineEndReset());
        current = "";
      }
      const broken = breakLongWord(token, width, tracker);
      wrapped.push(...broken.slice(0, -1));
      current = broken[broken.length - 1]!;
      currentWidth = visibleWidth(current);
      continue;
    }
    const needed = currentWidth + tokenWidth;
    if (needed > width && currentWidth > 0) {
      let done = current.trimEnd();
      if (whitespace) {
        // The dropped space's codes (closing a styled word) end the style
        // on this line rather than reopening it on the next.
        done += extractAnsiCodes(token);
        updateTracker(token, tracker);
      }
      wrapped.push(done + tracker.getLineEndReset());
      if (whitespace) {
        current = tracker.getActiveCodes();
        currentWidth = 0;
        continue;
      }
      current = tracker.getActiveCodes() + token;
      currentWidth = tokenWidth;
    } else if (whitespace && needed > width && token.includes("\x1b"))
      // Whitespace wider than an empty line: keep only its codes, which
      // would otherwise block the final trim.
      current += extractAnsiCodes(token);
    else {
      current += token;
      currentWidth += tokenWidth;
    }
    updateTracker(token, tracker);
  }
  if (current) wrapped.push(current);
  return wrapped.length > 0 ? wrapped.map((l) => l.trimEnd()) : [""];
}

/**
 * Word-wraps text to `width` columns, keeping styles across breaks and
 * newlines. Lines are not padded.
 */
export function wrapTextWithAnsi(text: string, width: number): string[] {
  if (!text) return [""];
  const result: string[] = [];
  const tracker = new AnsiCodeTracker();
  for (const input of text.split(/\r\n|\r|\n/)) {
    const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
    result.push(...wrapSingleLine(prefix + input, width));
    updateTracker(input, tracker);
  }
  return result.length > 0 ? result : [""];
}

/** The line padded to `width` and passed through a background style. */
export function applyBackgroundToLine(
  line: string,
  width: number,
  bgFn: (text: string) => string,
): string {
  return bgFn(line + " ".repeat(Math.max(0, width - visibleWidth(line))));
}

/**
 * Flattens cached lines: V8 keeps a concatenated string as a tree of parts
 * until it is read whole, and a cached tree retains several times its size.
 * Converting to a number reads it whole; the values do not change.
 */
export function flattenLines(lines: string[]): void {
  for (const line of lines) Number(line);
}

// ---------------------------------------------------------------------------
// Compositing

const styleTracker = new AnsiCodeTracker();

/**
 * The parts of a line before column `beforeEnd` and from `afterStart` for
 * `afterLen` columns, the latter opened with the style in effect there.
 */
export function extractSegments(
  line: string,
  beforeEnd: number,
  afterStart: number,
  afterLen: number,
  strictAfter = false,
): { before: string; beforeWidth: number; after: string; afterWidth: number } {
  let before = "";
  let beforeWidth = 0;
  let after = "";
  let afterWidth = 0;
  let col = 0;
  let i = 0;
  let pendingBefore = "";
  let afterStarted = false;
  const afterEnd = afterStart + afterLen;
  const done = () => (afterLen <= 0 ? col >= beforeEnd : col >= afterEnd);
  styleTracker.clear();
  while (i < line.length) {
    const length = ansiCodeLength(line, i);
    if (length > 0) {
      const code = line.slice(i, i + length);
      styleTracker.process(code);
      if (col < beforeEnd) pendingBefore += code;
      else if (
        col >= afterStart &&
        col < afterEnd &&
        // Styling is prepended when "after" starts; zero-width markers
        // (APC) are kept at the boundary too.
        (afterStarted || code.startsWith("\x1b_"))
      )
        after += code;
      i += length;
      continue;
    }
    const textEnd = runEnd(line, i, false);
    for (const { segment } of graphemeSegmenter.segment(
      line.slice(i, textEnd),
    )) {
      const w = graphemeWidth(segment);
      if (col < beforeEnd && col + w <= beforeEnd) {
        before += pendingBefore + segment;
        pendingBefore = "";
        beforeWidth += w;
      } else if (
        col >= afterStart &&
        col < afterEnd &&
        (!strictAfter || col + w <= afterEnd)
      ) {
        if (!afterStarted) {
          after += styleTracker.getActiveCodes();
          afterStarted = true;
        }
        after += segment;
        afterWidth += w;
      }
      col += w;
      if (done()) break;
    }
    i = textEnd;
    if (done()) break;
  }
  return { before, beforeWidth, after, afterWidth };
}

const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";
export const isImageLine = (line: string) =>
  line.includes("\x1b_G") || line.includes("\x1b]1337;File=");

/** `overlayLine` drawn over `baseLine` at `startCol`, `overlayWidth` wide. */
export function compositeTuiLine(
  baseLine: string,
  overlayLine: string,
  startCol: number,
  overlayWidth: number,
  totalWidth: number,
): string {
  if (isImageLine(baseLine)) return baseLine;
  const afterStart = startCol + overlayWidth;
  const base = extractSegments(
    baseLine,
    startCol,
    afterStart,
    totalWidth - afterStart,
    true,
  );
  const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);
  const beforeWidth = Math.max(startCol, base.beforeWidth);
  const overlayActual = Math.max(overlayWidth, overlay.width);
  const afterTarget = Math.max(0, totalWidth - beforeWidth - overlayActual);
  const result =
    base.before +
    " ".repeat(Math.max(0, startCol - base.beforeWidth)) +
    SEGMENT_RESET +
    overlay.text +
    " ".repeat(Math.max(0, overlayWidth - overlay.width)) +
    SEGMENT_RESET +
    base.after +
    " ".repeat(Math.max(0, afterTarget - base.afterWidth));
  return visibleWidth(result) <= totalWidth
    ? result
    : sliceByColumn(result, 0, totalWidth, true);
}
