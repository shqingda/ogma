// Find in the transcript on the alternate screen: an index of the rendered
// lines, matched across line breaks and runs of spaces, and the search box.
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE); compared in tests/tui-kernel-parity.test.ts.
import { Input } from "../components/input.ts";
import { getKeybindings } from "../input/keybindings.ts";
import { stripTerminalSequences } from "../text/terminal-text.ts";
import { graphemeSegmenter, truncateToWidth, visibleWidth } from "../text/width.ts";
import type { Component, Focusable } from "./component.ts";

export type AltScreenSearchSegment = { row: number; startCol: number; endCol: number };
export type AltScreenSearchMatch = { segments: AltScreenSearchSegment[] };

type Span = {
  textStart: number;
  textEnd: number;
  row: number;
  startCol: number;
  endCol: number;
  /** One column per UTF-16 unit, so a match may start or end inside. */
  linearColumns: boolean;
};
type Corpus = { text: string; spans: Span[] };

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const WHITESPACE = /^\s+$/u;
const WHITESPACE_RUNS = /\s+/gu;
const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/** The lines' text with each run of blanks, line breaks included, as one space. */
function buildSearchCorpus(lines: readonly string[]): Corpus {
  const chunks: string[] = [];
  const spans: Span[] = [];
  let textLength = 0;
  let pendingSeparator = false;
  const appendSeparator = () => {
    if (!pendingSeparator) return;
    chunks.push(" ");
    textLength += 1;
    pendingSeparator = false;
  };
  for (let row = 0; row < lines.length; row++) {
    const line = stripTerminalSequences(lines[row] ?? "");
    let column = 0;
    if (PRINTABLE_ASCII.test(line)) {
      // Mostly ASCII: index whole words instead of one span per cell.
      let index = 0;
      while (index < line.length) {
        if (line.charCodeAt(index) === 0x20) {
          if (textLength > 0) pendingSeparator = true;
          column += 1;
          index += 1;
          continue;
        }
        let end = index + 1;
        while (end < line.length && line.charCodeAt(end) !== 0x20) end += 1;
        appendSeparator();
        const text = line.slice(index, end);
        chunks.push(text);
        spans.push({
          textStart: textLength,
          textEnd: textLength + text.length,
          row,
          startCol: column,
          endCol: column + text.length,
          linearColumns: true,
        });
        textLength += text.length;
        column += text.length;
        index = end;
      }
    } else {
      for (const { segment: text } of graphemeSegmenter.segment(line)) {
        const width = visibleWidth(text);
        if (WHITESPACE.test(text)) {
          if (textLength > 0) pendingSeparator = true;
          column += width;
          continue;
        }
        appendSeparator();
        chunks.push(text);
        spans.push({
          textStart: textLength,
          textEnd: textLength + text.length,
          row,
          startCol: column,
          endCol: column + width,
          linearColumns: false,
        });
        textLength += text.length;
        column += width;
      }
    }
    if (textLength > 0) pendingSeparator = true;
  }
  return { text: chunks.join(""), spans };
}

const normalizeQuery = (query: string) => query.replace(WHITESPACE_RUNS, " ").trim();

function findCorpusMatches(corpus: Corpus, normalizedQuery: string) {
  if (!normalizedQuery) return [];
  const expression = new RegExp(normalizedQuery.replace(REGEXP_SPECIALS, "\\$&"), "giu");
  const matches: AltScreenSearchMatch[] = [];
  const spans = corpus.spans;
  let spanIndex = 0;
  for (const match of corpus.text.matchAll(expression)) {
    const start = match.index;
    const end = start + match[0].length;
    while (spanIndex < spans.length && spans[spanIndex]!.textEnd <= start) spanIndex += 1;
    const segments: AltScreenSearchSegment[] = [];
    for (let index = spanIndex; index < spans.length; index++) {
      const span = spans[index]!;
      if (span.textStart >= end) break;
      if (span.textEnd <= start) continue;
      const startCol = span.linearColumns ? span.startCol + Math.max(start, span.textStart) - span.textStart : span.startCol;
      const endCol = span.linearColumns ? span.startCol + Math.min(end, span.textEnd) - span.textStart : span.endCol;
      const previous = segments[segments.length - 1];
      if (previous && previous.row === span.row && startCol <= previous.endCol)
        previous.endCol = Math.max(previous.endCol, endCol);
      else segments.push({ row: span.row, startCol, endCol });
    }
    while (spanIndex < spans.length && spans[spanIndex]!.textEnd <= end) spanIndex += 1;
    if (segments.length > 0) matches.push({ segments });
  }
  return matches;
}

/** Keeps the corpus and matches while the rendered lines stay the same. */
export class AltScreenSearchIndex {
  private sourceLines: string[] | undefined;
  private corpus: Corpus | undefined;
  private normalizedQuery: string | undefined;
  private matches: AltScreenSearchMatch[] = [];

  search(lines: readonly string[], query: string) {
    let sourceChanged = this.sourceLines?.length !== lines.length;
    if (!sourceChanged && this.sourceLines)
      for (let index = 0; index < lines.length; index++)
        if (this.sourceLines[index] !== lines[index]) {
          sourceChanged = true;
          break;
        }
    if (sourceChanged || !this.corpus) {
      this.sourceLines = Array.from(lines);
      this.corpus = buildSearchCorpus(lines);
    }
    const normalizedQuery = normalizeQuery(query);
    const changed = sourceChanged || normalizedQuery !== this.normalizedQuery;
    if (changed) {
      this.normalizedQuery = normalizedQuery;
      this.matches = findCorpusMatches(this.corpus, normalizedQuery);
    }
    return { matches: this.matches, changed };
  }
}

export function findAltScreenSearchMatches(lines: readonly string[], query: string) {
  const normalizedQuery = normalizeQuery(query);
  return normalizedQuery ? findCorpusMatches(buildSearchCorpus(lines), normalizedQuery) : [];
}

export function getAltScreenSearchMatchKey(match: AltScreenSearchMatch) {
  const first = match.segments[0];
  const last = match.segments[match.segments.length - 1];
  return first && last ? `${first.row}:${first.startCol}:${last.row}:${last.endCol}` : "";
}

function formatKey(key: string | undefined) {
  if (!key) return "Unbound";
  return key
    .split("+")
    .map((part) =>
      process.platform === "darwin" && part.toLowerCase() === "alt" ? "Option" : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("+");
}

/** The boxed search field with the match count and previous/next buttons. */
export class AltScreenSearchComponent implements Component, Focusable {
  private readonly input = new Input({
    prompt: " ",
    placeholder: "Find in transcript",
    placeholderStyle: (text) => `\x1b[2m${text}\x1b[22m`,
  });
  private resultCount = 0;
  private resultIndex = -1;
  private previousButtonStart = -1;
  private previousButtonEnd = -1;
  private nextButtonStart = -1;
  private nextButtonEnd = -1;
  private hoveredNavigationDirection: -1 | 1 | undefined;
  private isFocused = false;

  constructor(
    private readonly onQueryChange: (query: string) => void,
    private readonly navigationButtonStyle: (text: string, hovered: boolean) => string = (text) => text,
  ) {}

  get focused() {
    return this.isFocused;
  }
  set focused(value: boolean) {
    this.isFocused = value;
    this.input.focused = value;
  }

  setResult(index: number, count: number) {
    this.resultIndex = index;
    this.resultCount = count;
  }

  /** -1 or 1 when (row, column) is on the previous or next button. */
  getNavigationDirectionAt(row: number, column: number): -1 | 1 | undefined {
    if (row !== 2) return undefined;
    if (column >= this.previousButtonStart && column < this.previousButtonEnd) return -1;
    if (column >= this.nextButtonStart && column < this.nextButtonEnd) return 1;
    return undefined;
  }

  setHoveredNavigationDirection(direction: -1 | 1 | undefined) {
    if (direction === this.hoveredNavigationDirection) return false;
    this.hoveredNavigationDirection = direction;
    return true;
  }

  handleInput(data: string) {
    const previous = this.input.getValue();
    this.input.handleInput(data);
    const query = this.input.getValue();
    if (query !== previous) this.onQueryChange(query);
  }

  invalidate() {
    this.input.invalidate();
  }

  render(width: number) {
    const safeWidth = Math.max(1, width);
    const innerWidth = Math.max(0, safeWidth - 2);
    const keybindings = getKeybindings();
    const previousKey = formatKey(keybindings.getKeys("tui.altScreen.searchPrevious")[0]);
    const nextKey = formatKey(keybindings.getKeys("tui.altScreen.searchNext")[0]);
    const query = this.input.getValue();
    const result = !query ? "" : this.resultCount === 0 ? "No matches" : `${this.resultIndex + 1}/${this.resultCount}`;
    const visibleResult = truncateToWidth(result, Math.max(0, innerWidth - 3), "");
    const resultText = visibleResult ? `\x1b[2m ${visibleResult} \x1b[22m` : "";
    const inputWidth = Math.max(0, innerWidth - visibleWidth(resultText));
    const inputLine = truncateToWidth(this.input.render(Math.max(1, inputWidth))[0] ?? "", inputWidth, "");
    const content = `${inputLine}${" ".repeat(Math.max(0, inputWidth - visibleWidth(inputLine)))}${resultText}`;
    let previousButton = `↑ ${previousKey}`;
    let nextButton = `↓ ${nextKey}`;
    let separator = " · ";
    const outerGapWidth = 1;
    const availableControlsWidth = Math.max(0, innerWidth - outerGapWidth * 2 - 1);
    let controlsWidth = visibleWidth(previousButton) + visibleWidth(separator) + visibleWidth(nextButton);
    if (controlsWidth > availableControlsWidth) {
      previousButton = "↑";
      nextButton = "↓";
      separator = " ";
      controlsWidth = visibleWidth(previousButton) + visibleWidth(separator) + visibleWidth(nextButton);
    }
    const showButtons = controlsWidth <= availableControlsWidth;
    const renderedButtons = showButtons
      ? this.navigationButtonStyle(previousButton, this.hoveredNavigationDirection === -1) +
        separator +
        this.navigationButtonStyle(nextButton, this.hoveredNavigationDirection === 1)
      : "";
    const outerGapsWidth = showButtons ? outerGapWidth * 2 : 0;
    const rightRuleWidth = renderedButtons && innerWidth > controlsWidth + outerGapsWidth ? 1 : 0;
    const leftRuleWidth = Math.max(0, innerWidth - (showButtons ? controlsWidth : 0) - outerGapsWidth - rightRuleWidth);
    const previousStart = 1 + leftRuleWidth + outerGapWidth;
    this.previousButtonStart = showButtons ? previousStart : -1;
    this.previousButtonEnd = showButtons ? previousStart + visibleWidth(previousButton) : -1;
    this.nextButtonStart = showButtons ? this.previousButtonEnd + visibleWidth(separator) : -1;
    this.nextButtonEnd = showButtons ? this.nextButtonStart + visibleWidth(nextButton) : -1;
    if (safeWidth === 1) return ["┌", "│", "└"];
    const gap = renderedButtons ? " " : "";
    return [
      `┌${"─".repeat(innerWidth)}┐`,
      `│${content}│`,
      `└${"─".repeat(leftRuleWidth)}${gap}${renderedButtons}${gap}${"─".repeat(rightRuleWidth)}┘`,
    ];
  }
}
