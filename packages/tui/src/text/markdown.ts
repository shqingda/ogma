// Markdown rendered for the terminal: headings, paragraphs, lists with tasks,
// fenced code with highlighting, block quotes, GFM tables that wrap to the
// width, links (OSC 8 where supported), strikethrough, inline HTML as text,
// and LaTeX math. Parsing is marked's (CommonMark + GFM) with CJK-friendly
// emphasis; rendering is ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025
// Mario Zechner; see ../LICENSE.pi-tui) and gives the same lines
// (tests/tui-markdown-parity.test.ts).
//
// 导读：`render` 先用 marked 解析，再逐块转成终端行，按文本和宽度缓存。行的内容由
// 对照测试固定，改动排版前先看上面那个测试文件。
import { createRequire } from "node:module";
import type {
  Marked,
  Token,
  Tokens,
  TokensList,
  TokenizerExtension,
} from "marked";
import type { Component } from "../render/component.ts";
import { getCapabilities } from "../terminal/image.ts";
import {
  applyBackgroundToLine,
  flattenLines,
  isImageLine,
  wrapTextWithAnsi,
} from "./ansi.ts";
import { renderLatex } from "./latex.ts";
import { cjkPunctuationRegex, visibleWidth } from "./width.ts";

/** Styling applied to all text unless Markdown formatting overrides it. */
export interface DefaultTextStyle {
  color?: (text: string) => string;
  /** Applied when lines are padded, so it spans the width. */
  bgColor?: (text: string) => string;
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
}

/** Style functions for Markdown elements, each returning ANSI-styled text. */
export interface MarkdownTheme {
  heading: (text: string) => string;
  link: (text: string) => string;
  linkUrl: (text: string) => string;
  code: (text: string) => string;
  codeBlock: (text: string) => string;
  codeBlockBorder: (text: string) => string;
  quote: (text: string) => string;
  quoteBorder: (text: string) => string;
  hr: (text: string) => string;
  listBullet: (text: string) => string;
  bold: (text: string) => string;
  italic: (text: string) => string;
  strikethrough: (text: string) => string;
  underline: (text: string) => string;
  /** Highlighted lines of a code block, reused for the same code until invalidate(). */
  highlightCode?: (code: string, lang?: string) => string[];
  /** Prefix of each code block line (default: two spaces). */
  codeBlockIndent?: string;
}

export interface MarkdownOptions {
  /** Keep the source's list markers instead of normalizing them. */
  preserveOrderedListMarkers?: boolean;
  /** Keep the source's backslash escapes. */
  preserveBackslashEscapes?: boolean;
  /** Rewrites the source before parsing, given the content width. */
  transform?: (markdown: string, availableWidth: number) => string;
  /** Render supported LaTeX as Unicode text (default: true). */
  renderLatex?: boolean;
}

interface LatexToken {
  type: "latex" | "latexBlock";
  raw: string;
  text: string;
  pending?: boolean;
}

interface StyleContext {
  applyText: (text: string) => string;
  stylePrefix: string;
}

interface Block {
  width: number;
  nextTokenType: string | undefined;
  lines: string[];
  highlightedCode: Map<string, string[]>;
}

const hyperlink = (text: string, url: string) =>
  `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

const STRICT_STRIKETHROUGH_REGEX =
  /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function findClosingDelimiter(
  source: string,
  closing: string,
  start: number,
): number {
  let index = source.indexOf(closing, start);
  while (index >= 0 && isEscaped(source, index))
    index = source.indexOf(closing, index + closing.length);
  return index;
}

/** Whether an unclosed "$" starts math rather than, say, a price. */
const looksLikePendingDollarMath = (source: string) =>
  /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);

function tokenizeInlineLatex(source: string): LatexToken | undefined {
  let opening: string;
  let closing: string;
  if (source.startsWith("$$")) opening = closing = "$$";
  else if (source.startsWith("\\(")) [opening, closing] = ["\\(", "\\)"];
  else if (source.startsWith("\\[")) [opening, closing] = ["\\[", "\\]"];
  else if (source.startsWith("$") && !/^\$\s/.test(source))
    opening = closing = "$";
  else return undefined;
  const close = findClosingDelimiter(source, closing, opening.length);
  if (close >= 0 && opening === "$") {
    const inner = source.slice(1, close);
    const after = source.slice(close + 1);
    // Not math: "$5 and $6", "$HOME/$USER", or code inside.
    if (
      /\s$/.test(inner) ||
      /^\d/.test(after) ||
      (/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(inner) &&
        /^[A-Za-z_][A-Za-z0-9_]*/.test(after)) ||
      inner.includes("`")
    )
      return undefined;
  }
  if (close < 0) {
    const pending = source.slice(opening.length);
    return opening.startsWith("\\") || looksLikePendingDollarMath(pending)
      ? { type: "latex", raw: source, text: pending, pending: true }
      : undefined;
  }
  const text = source.slice(opening.length, close);
  if (!text || text.includes("\n")) return undefined;
  return {
    type: "latex",
    raw: source.slice(0, close + closing.length),
    text,
  };
}

const TABLE_DELIMITER_ROW_REGEX =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/**
 * Whether a GFM table starts in `source`: a header row followed by a
 * delimiter row. Without a pipe in either it is a thematic break.
 */
function containsTableStart(source: string): boolean {
  const lines = source.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const delimiter = lines[i + 1]!;
    if (
      (delimiter.includes("|") || lines[i]!.includes("|")) &&
      TABLE_DELIMITER_ROW_REGEX.test(delimiter)
    )
      return true;
  }
  return false;
}

/** Display math, which never spans a table (an unclosed "$$" would swallow it). */
function tokenizeBlockLatex(source: string): LatexToken | undefined {
  const dollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(
    source,
  );
  if (dollar?.[1] && !containsTableStart(dollar[1]))
    return { type: "latexBlock", raw: dollar[0], text: dollar[1].trim() };
  const bracket =
    /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
  if (bracket?.[1] && !containsTableStart(bracket[1]))
    return { type: "latexBlock", raw: bracket[0], text: bracket[1].trim() };
  const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
  if (pendingBracket?.[1] && !containsTableStart(pendingBracket[1]))
    return {
      type: "latexBlock",
      raw: pendingBracket[0],
      text: pendingBracket[1],
      pending: true,
    };
  const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
  if (
    pendingDollar?.[1] &&
    looksLikePendingDollarMath(pendingDollar[1]) &&
    !containsTableStart(pendingDollar[1])
  )
    return {
      type: "latexBlock",
      raw: pendingDollar[0],
      text: pendingDollar[1],
      pending: true,
    };
  return undefined;
}

const LATEX_EXTENSIONS: TokenizerExtension[] = [
  {
    name: "latexBlock",
    level: "block",
    start(source) {
      const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(source);
      return match
        ? match.index + (match[0].startsWith("\n") ? 1 : 0)
        : undefined;
    },
    tokenizer: tokenizeBlockLatex as TokenizerExtension["tokenizer"],
  },
  {
    name: "latex",
    level: "inline",
    start(source) {
      let first = -1;
      for (const marker of ["$", "\\(", "\\["]) {
        const index = source.indexOf(marker);
        if (index >= 0 && (first < 0 || index < first)) first = index;
      }
      return first < 0 ? undefined : first;
    },
    tokenizer: tokenizeInlineLatex as TokenizerExtension["tokenizer"],
  },
];

/**
 * Drops a streamed, partial closing fence from the last code block, so the
 * block does not shrink and grow back when the final fence arrives.
 */
function trimPartialClosingFences(tokens: Token[]): void {
  const token = tokens[tokens.length - 1];
  if (token?.type === "list") {
    const items = (token as Tokens.List).items;
    trimPartialClosingFences(items[items.length - 1]?.tokens ?? []);
    return;
  }
  if (token?.type === "blockquote") {
    trimPartialClosingFences((token as Tokens.Blockquote).tokens ?? []);
    return;
  }
  if (token?.type !== "code") return;
  const code = token as Tokens.Code;
  const marker = /^(`{3,}|~{3,})/.exec(code.raw)?.[1];
  const last = code.raw.split("\n").pop();
  if (
    !marker ||
    !last ||
    last.length >= marker.length ||
    last !== marker[0]!.repeat(last.length)
  )
    return;
  code.text = code.text.slice(0, -last.length).replace(/\n$/, "");
}

/** An unclosed comment runs to the end of the block, so streamed ones stay hidden. */
const HTML_COMMENT_REGEX = /<!--[\s\S]*?(?:-->|$)/g;
const stripHtmlComments = (html: string) =>
  html.replace(HTML_COMMENT_REGEX, "");

/**
 * Removes HTML blocks holding only comments, with a blank line next to them
 * when it would leave a double gap or a gap at the start or end.
 */
function removeHtmlCommentBlocks(tokens: Token[]): void {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (token.type === "list")
      for (const item of (token as Tokens.List).items)
        removeHtmlCommentBlocks(item.tokens);
    else if (token.type === "blockquote")
      removeHtmlCommentBlocks((token as Tokens.Blockquote).tokens ?? []);
    else if (
      token.type === "html" &&
      stripHtmlComments(token.raw).trim() === ""
    ) {
      tokens.splice(i, 1);
      if (
        tokens[i]?.type === "space" &&
        (i === 0 || tokens[i - 1]?.type === "space")
      )
        tokens.splice(i, 1);
      else if (i === tokens.length && tokens[i - 1]?.type === "space")
        tokens.splice(--i, 1);
    }
  }
}

let parser: Marked | undefined;

/**
 * The parser, made on first use: marked loads with the first rendered
 * message rather than at startup.
 */
function getParser(): Marked {
  if (parser) return parser;
  const require = createRequire(import.meta.url);
  const { Marked, Tokenizer } = require("marked") as typeof import("marked");
  const markedCjkFriendly = (
    require("marked-cjk-friendly") as typeof import("marked-cjk-friendly")
  ).default;
  class MarkdownTokenizer extends Tokenizer {
    override url(src: string): Tokens.Link | undefined {
      const token = super.url(src);
      if (!token) return undefined;
      // Bare URLs stop at CJK punctuation; explicit links and angle autolinks
      // have their own tokenizers and may still contain it.
      const punctuation = token.raw.search(cjkPunctuationRegex);
      return punctuation < 0
        ? token
        : super.url(token.raw.slice(0, punctuation));
    }

    override del(src: string): Tokens.Del | undefined {
      const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
      if (!match) return undefined;
      const text = match[2]!;
      return {
        type: "del",
        raw: match[0],
        text,
        tokens: this.lexer.inlineTokens(text),
      };
    }
  }

  parser = new Marked();
  parser.setOptions({ tokenizer: new MarkdownTokenizer() });
  parser.use({
    tokenizer: { emStrong: markedCjkFriendly().tokenizer?.emStrong },
    extensions: LATEX_EXTENSIONS,
  });
  return parser;
}

/** Each line of `text` styled on its own, so styles end at line breaks. */
function applyLines(applyText: (text: string) => string, text: string): string {
  if (!text.includes("\n")) return applyText(text);
  return text
    .split("\n")
    .map((line) => applyText(line))
    .join("\n");
}

/** The codes a style function puts before its text. */
function stylePrefixOf(style: (text: string) => string): string {
  const styled = style("\u0000");
  const index = styled.indexOf("\u0000");
  return index >= 0 ? styled.slice(0, index) : "";
}

export class Markdown implements Component {
  private options: MarkdownOptions;
  private defaultStylePrefix: string | undefined;
  private cachedText: string | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  // Tokens depend only on the source, so they survive theme and width
  // changes. Held weakly: a token tree is about ten times its source, and
  // every message of a long transcript keeps a Markdown component.
  private cachedTokens:
    | WeakRef<{ source: string; tokens: TokensList }>
    | undefined;
  // The last render's top-level blocks, by source. While a message streams
  // only its last block changes, so only that block is styled and wrapped
  // again. Held weakly like the tokens.
  private blocks: WeakRef<Map<string, Block>> | undefined;
  // The block being rendered's highlighted code, only during renderBlock.
  private blockHighlightedCode: Map<string, string[]> | undefined;
  // Style contexts, made once: renders create no functions per token. Their
  // prefixes depend on the theme, so invalidate() drops them.
  private styles:
    | {
        default: StyleContext;
        heading1: StyleContext;
        heading: StyleContext;
        quote: StyleContext;
        quoteInner: StyleContext;
      }
    | undefined;

  constructor(
    private text: string,
    private paddingX: number,
    private paddingY: number,
    private theme: MarkdownTheme,
    private defaultTextStyle?: DefaultTextStyle,
    options?: MarkdownOptions,
  ) {
    this.options = options ? { ...options } : {};
  }

  setText(text: string): void {
    this.text = text;
    this.clearRenderCache();
  }

  invalidate(): void {
    this.clearRenderCache();
    // A theme change restyles every line and the default style's prefix.
    this.blocks = undefined;
    this.defaultStylePrefix = undefined;
    this.styles = undefined;
  }

  private getStyles() {
    if (this.styles) return this.styles;
    const context = (applyText: (text: string) => string): StyleContext => ({
      applyText,
      stylePrefix: stylePrefixOf(applyText),
    });
    const quote = context((text) => this.theme.quote(this.theme.italic(text)));
    return (this.styles = {
      default: {
        applyText: (text) => this.applyDefaultStyle(text),
        stylePrefix: this.getDefaultStylePrefix(),
      },
      heading1: context((text) =>
        this.theme.heading(this.theme.bold(this.theme.underline(text))),
      ),
      heading: context((text) => this.theme.heading(this.theme.bold(text))),
      quote,
      // The default message style does not apply inside quotes.
      quoteInner: { applyText: (text) => text, stylePrefix: quote.stylePrefix },
    });
  }

  private clearRenderCache(): void {
    this.cachedText = this.cachedWidth = this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (
      this.cachedLines &&
      this.cachedText === this.text &&
      this.cachedWidth === width
    )
      return this.cachedLines;
    const contentWidth = Math.max(1, width - this.paddingX * 2);
    const text = this.options.transform?.(this.text, contentWidth) ?? this.text;
    this.cachedText = this.text;
    this.cachedWidth = width;
    if (!text || text.trim() === "") {
      this.blocks = undefined;
      return (this.cachedLines = []);
    }
    const source = text.replace(/\t/g, "   ");
    const cached = this.cachedTokens?.deref();
    let tokens = cached?.source === source ? cached.tokens : undefined;
    if (!tokens) {
      tokens = getParser().lexer(source);
      trimPartialClosingFences(tokens);
      removeHtmlCommentBlocks(tokens);
      this.cachedTokens = new WeakRef({ source, tokens });
    }
    // A reference link resolves through a definition anywhere in the text,
    // so equal sources may render differently; such texts do not reuse blocks.
    const reuse = Object.keys(tokens.links).length === 0;
    const previous = this.blocks?.deref();
    const blocks = new Map<string, Block>();
    this.blocks = new WeakRef(blocks);
    const content: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      const nextTokenType = tokens[i + 1]?.type;
      const block = (reuse
        ? (blocks.get(token.raw) ?? previous?.get(token.raw))
        : undefined) ?? {
        width: -1,
        nextTokenType,
        lines: [],
        highlightedCode: new Map(),
      };
      if (block.width !== width || block.nextTokenType !== nextTokenType)
        this.renderBlock(block, token, nextTokenType, width, contentWidth);
      if (reuse) blocks.set(token.raw, block);
      for (const line of block.lines) content.push(line);
    }
    const bg = this.defaultTextStyle?.bgColor;
    const empty = " ".repeat(width);
    const emptyLine = bg ? applyBackgroundToLine(empty, width, bg) : empty;
    const padding: string[] = [];
    for (let i = 0; i < this.paddingY; i++) padding.push(emptyLine);
    flattenLines(padding);
    const result = (this.cachedLines = padding.concat(content, padding));
    return result.length > 0 ? result : [""];
  }

  /** One top-level block's lines: wrapped, with margins, padded to the width. */
  private renderBlock(
    block: Block,
    token: Token,
    nextTokenType: string | undefined,
    width: number,
    contentWidth: number,
  ): void {
    this.blockHighlightedCode = block.highlightedCode;
    const margin = " ".repeat(this.paddingX);
    const bg = this.defaultTextStyle?.bgColor;
    const lines: string[] = [];
    for (const line of this.renderToken(token, contentWidth, nextTokenType)) {
      if (isImageLine(line)) {
        lines.push(line);
        continue;
      }
      for (const wrapped of wrapTextWithAnsi(line, contentWidth)) {
        const withMargins = margin + wrapped + margin;
        lines.push(
          bg
            ? applyBackgroundToLine(withMargins, width, bg)
            : withMargins +
                " ".repeat(Math.max(0, width - visibleWidth(withMargins))),
        );
      }
    }
    this.blockHighlightedCode = undefined;
    flattenLines(lines);
    block.lines = lines;
    block.width = width;
    block.nextTokenType = nextTokenType;
  }

  /** The default style without its background, which padding applies. */
  private applyDefaultStyle(text: string): string {
    const style = this.defaultTextStyle;
    if (!style) return text;
    let styled = text;
    if (style.color) styled = style.color(styled);
    if (style.bold) styled = this.theme.bold(styled);
    if (style.italic) styled = this.theme.italic(styled);
    if (style.strikethrough) styled = this.theme.strikethrough(styled);
    if (style.underline) styled = this.theme.underline(styled);
    return styled;
  }

  private getDefaultStylePrefix(): string {
    if (!this.defaultTextStyle) return "";
    return (this.defaultStylePrefix ??= stylePrefixOf((text) =>
      this.applyDefaultStyle(text),
    ));
  }

  private renderToken(
    token: Token,
    width: number,
    nextTokenType: string | undefined,
    styleContext?: StyleContext,
  ): string[] {
    const lines: string[] = [];
    // Blocks other than lists and tables are followed by a blank line unless
    // a space token, which renders one itself, comes next.
    const gap = nextTokenType !== undefined && nextTokenType !== "space";
    switch (token.type) {
      case "heading": {
        const { depth } = token as Tokens.Heading;
        // Inline tokens restore the heading style after their own resets.
        const styles = this.getStyles();
        const context = depth === 1 ? styles.heading1 : styles.heading;
        const text = this.renderInlineTokens(
          (token as Tokens.Heading).tokens || [],
          context,
        );
        lines.push(
          depth >= 3
            ? context.applyText(`${"#".repeat(depth)} `) + text
            : text,
        );
        if (gap) lines.push("");
        break;
      }
      case "paragraph":
        lines.push(
          this.renderInlineTokens(
            (token as Tokens.Paragraph).tokens || [],
            styleContext,
          ),
        );
        if (
          nextTokenType &&
          nextTokenType !== "list" &&
          nextTokenType !== "space"
        )
          lines.push("");
        break;
      case "text":
        lines.push(this.renderInlineTokens([token], styleContext));
        break;
      case "latexBlock": {
        const latex = token as unknown as LatexToken;
        let rendered =
          !latex.pending && this.options.renderLatex !== false
            ? renderLatex(latex.text, { display: true })
            : undefined;
        // A 2D layout cannot be wrapped row by row; show the source instead.
        if (
          rendered === undefined ||
          rendered.split("\n").some((line) => visibleWidth(line) > width)
        )
          rendered = latex.raw.trim();
        for (const line of rendered.split("\n"))
          lines.push(this.applyDefaultStyle(line));
        if (gap) lines.push("");
        break;
      }
      case "code": {
        const code = token as Tokens.Code;
        const indent = this.theme.codeBlockIndent ?? "  ";
        lines.push(this.theme.codeBlockBorder(`\`\`\`${code.lang || ""}`));
        if (this.theme.highlightCode) {
          const key = `${code.lang ?? ""}\0${code.text}`;
          let highlighted = this.blockHighlightedCode?.get(key);
          if (!highlighted) {
            highlighted = this.theme.highlightCode(code.text, code.lang);
            this.blockHighlightedCode?.set(key, highlighted);
          }
          for (const line of highlighted) lines.push(`${indent}${line}`);
        } else
          for (const line of code.text.split("\n"))
            lines.push(`${indent}${this.theme.codeBlock(line)}`);
        lines.push(this.theme.codeBlockBorder("```"));
        if (gap) lines.push("");
        break;
      }
      case "list":
        // A following space token supplies the gap.
        lines.push(
          ...this.renderList(token as Tokens.List, 0, width, styleContext),
        );
        break;
      case "table":
        lines.push(
          ...this.renderTable(
            token as Tokens.Table,
            width,
            nextTokenType,
            styleContext,
          ),
        );
        break;
      case "blockquote":
        // Too narrow for a border: the content alone, without the gap.
        if (
          this.renderBlockquote(
            token as Tokens.Blockquote,
            width,
            styleContext,
            lines,
          )
        )
          if (gap) lines.push("");
        break;
      case "hr":
        lines.push(this.theme.hr("─".repeat(Math.min(width, 80))));
        if (gap) lines.push("");
        break;
      case "html":
        // As plain text, without its comments.
        if (typeof token.raw === "string")
          lines.push(
            this.applyDefaultStyle(stripHtmlComments(token.raw).trim()),
          );
        break;
      case "space":
        lines.push("");
        break;
      default:
        if ("text" in token && typeof token.text === "string")
          lines.push(token.text);
    }
    return lines;
  }

  private renderBlockquote(
    token: Tokens.Blockquote,
    width: number,
    styleContext: StyleContext | undefined,
    lines: string[],
  ): boolean {
    const children = token.tokens || [];
    // Without room for another border and a column, nested content goes
    // without one; otherwise each level re-wraps every line at width 1 and
    // the output grows exponentially with depth.
    if (width < 3) {
      for (let i = 0; i < children.length; i++)
        lines.push(
          ...this.renderToken(
            children[i]!,
            width,
            children[i + 1]?.type,
            styleContext,
          ),
        );
      return false;
    }
    const { quote, quoteInner: context } = this.getStyles();
    const style = quote.applyText;
    const prefix = quote.stylePrefix;
    const contentWidth = width - 2;
    const rendered: string[] = [];
    for (let i = 0; i < children.length; i++)
      rendered.push(
        ...this.renderToken(
          children[i]!,
          contentWidth,
          children[i + 1]?.type,
          context,
        ),
      );
    while (rendered.length > 0 && rendered[rendered.length - 1] === "")
      rendered.pop();
    for (const line of rendered) {
      // Reapply the quote style after each full reset inside the line.
      const styled = style(
        prefix ? line.replace(/\x1b\[0m/g, `\x1b[0m${prefix}`) : line,
      );
      for (const wrapped of wrapTextWithAnsi(styled, contentWidth))
        lines.push(this.theme.quoteBorder("│ ") + wrapped);
    }
    return true;
  }

  private renderInlineTokens(
    tokens: Token[],
    styleContext?: StyleContext,
  ): string {
    let result = "";
    const context = styleContext ?? this.getStyles().default;
    const { applyText, stylePrefix } = context;
    // After a hidden HTML comment, the next text drops its leading space when
    // the text before ended with one: "a <!-- c --> b" renders "a b".
    let dropLeadingSpace = false;
    for (let i = 0; i < tokens.length; i++) {
      let token = tokens[i]!;
      if (
        dropLeadingSpace &&
        token.type === "text" &&
        !(token as Tokens.Text).tokens?.length &&
        /^[ \t]/.test((token as Tokens.Text).text)
      )
        token = {
          ...token,
          text: (token as Tokens.Text).text.replace(/^[ \t]+/, ""),
        } as Tokens.Text;
      dropLeadingSpace = false;
      switch (token.type) {
        case "latex": {
          const latex = token as unknown as LatexToken;
          result += applyLines(applyText, 
            !latex.pending && this.options.renderLatex !== false
              ? (renderLatex(latex.text) ?? latex.raw)
              : latex.raw,
          );
          break;
        }
        case "escape":
          result += applyLines(applyText, 
            this.options.preserveBackslashEscapes
              ? token.raw
              : (token as Tokens.Escape).text,
          );
          break;
        case "text": {
          // List item text may hold inline formatting.
          const text = token as Tokens.Text;
          result += text.tokens?.length
            ? this.renderInlineTokens(text.tokens, context)
            : applyLines(applyText, text.text);
          break;
        }
        case "paragraph":
          result += this.renderInlineTokens(
            (token as Tokens.Paragraph).tokens || [],
            context,
          );
          break;
        case "strong":
          result +=
            this.theme.bold(
              this.renderInlineTokens(
                (token as Tokens.Strong).tokens || [],
                context,
              ),
            ) + stylePrefix;
          break;
        case "em":
          result +=
            this.theme.italic(
              this.renderInlineTokens(
                (token as Tokens.Em).tokens || [],
                context,
              ),
            ) + stylePrefix;
          break;
        case "codespan":
          result +=
            this.theme.code((token as Tokens.Codespan).text) + stylePrefix;
          break;
        case "link":
          result += this.renderLink(token as Tokens.Link, context);
          break;
        case "br":
          result += "\n";
          break;
        case "del":
          result +=
            this.theme.strikethrough(
              this.renderInlineTokens(
                (token as Tokens.Del).tokens || [],
                context,
              ),
            ) + stylePrefix;
          break;
        case "html":
          // Inline HTML as plain text; comments hidden.
          if (token.raw.startsWith("<!--"))
            dropLeadingSpace = i === 0 || /[ \t]$/.test(tokens[i - 1]!.raw);
          else result += applyLines(applyText, token.raw);
          break;
        default:
          if ("text" in token && typeof token.text === "string")
            result += applyLines(applyText, token.text);
      }
    }
    while (stylePrefix && result.endsWith(stylePrefix))
      result = result.slice(0, -stylePrefix.length);
    return result;
  }

  private renderLink(token: Tokens.Link, context: StyleContext): string {
    const styled = this.theme.link(
      this.theme.underline(this.renderInlineTokens(token.tokens || [], context)),
    );
    // OSC 8 links show only their text.
    if (getCapabilities().hyperlinks)
      return hyperlink(styled, token.href) + context.stylePrefix;
    // Otherwise the URL follows unless the text already is it (autolinked
    // emails have text "a@b" and href "mailto:a@b").
    const href = token.href.startsWith("mailto:")
      ? token.href.slice(7)
      : token.href;
    return token.text === token.href || token.text === href
      ? styled + context.stylePrefix
      : styled + this.theme.linkUrl(` (${token.href})`) + context.stylePrefix;
  }

  private renderList(
    token: Tokens.List,
    depth: number,
    width: number,
    styleContext: StyleContext | undefined,
  ): string[] {
    const lines: string[] = [];
    const indent = "    ".repeat(depth);
    const start = typeof token.start === "number" ? token.start : 1;
    const preserve = this.options.preserveOrderedListMarkers;
    for (let i = 0; i < token.items.length; i++) {
      const item = token.items[i]!;
      const bullet = token.ordered
        ? ((preserve &&
            /^(?: {0,3})(\d{1,9}[.)])[ \t]+/.exec(item.raw)?.[1]?.concat(
              " ",
            )) ||
          `${start + i}. `)
        : ((preserve &&
            /^(?: {0,3})([-+*])(?:[ \t]+|(?=\r?\n|$))/
              .exec(item.raw)?.[1]
              ?.concat(" ")) ||
          "- ");
      const marker = bullet + (item.task ? `[${item.checked ? "x" : " "}] ` : "");
      const first = indent + this.theme.listBullet(marker);
      const continuation = indent + " ".repeat(visibleWidth(marker));
      const itemWidth = Math.max(1, width - visibleWidth(first));
      let rendered = false;
      for (const child of item.tokens) {
        if (child.type === "list") {
          lines.push(
            ...this.renderList(
              child as Tokens.List,
              depth + 1,
              width,
              styleContext,
            ),
          );
          rendered = true;
          continue;
        }
        for (const line of this.renderToken(
          child,
          itemWidth,
          undefined,
          styleContext,
        ))
          for (const wrapped of wrapTextWithAnsi(line, itemWidth)) {
            lines.push((rendered ? continuation : first) + wrapped);
            rendered = true;
          }
      }
      if (!rendered) lines.push(first);
      if (token.loose && i < token.items.length - 1) lines.push("");
    }
    return lines;
  }

  /** A cell's lines, ending styles before the padding and border. */
  private wrapCellText(
    text: string,
    maxWidth: number,
    stylePrefix = "",
  ): string[] {
    const lines = wrapTextWithAnsi(text, Math.max(1, maxWidth));
    return lines.map(
      (line, index) =>
        `${line}${index < lines.length - 1 ? "\x1b[22;23;24;25;27;28;29;39m" : ""}${stylePrefix}`,
    );
  }

  /** A table whose cells wrap to fit the width. */
  private renderTable(
    token: Tokens.Table,
    availableWidth: number,
    nextTokenType: string | undefined,
    styleContext: StyleContext | undefined,
  ): string[] {
    const lines: string[] = [];
    const columns = token.header.length;
    if (columns === 0) return lines;
    // "│ " + (n-1) × " │ " + " │"
    const borderOverhead = 3 * columns + 1;
    const forCells = availableWidth - borderOverhead;
    if (forCells < columns) {
      // Too narrow for a stable table: the source, wrapped.
      const fallback = token.raw
        ? wrapTextWithAnsi(token.raw, availableWidth)
        : [];
      if (nextTokenType && nextTokenType !== "space") fallback.push("");
      return fallback;
    }
    const cellText = (cell: Tokens.TableCell) =>
      this.renderInlineTokens(cell.tokens || [], styleContext);
    const longestWord = (text: string) => {
      let longest = 0;
      for (const word of text.split(/\s+/))
        if (word) longest = Math.max(longest, visibleWidth(word));
      return Math.min(longest, 30);
    };
    const natural: number[] = [];
    const minWords: number[] = [];
    for (let i = 0; i < columns; i++) {
      const text = cellText(token.header[i]!);
      natural[i] = visibleWidth(text);
      minWords[i] = Math.max(1, longestWord(text));
    }
    for (const row of token.rows)
      for (let i = 0; i < row.length; i++) {
        const text = cellText(row[i]!);
        natural[i] = Math.max(natural[i] || 0, visibleWidth(text));
        minWords[i] = Math.max(minWords[i] || 1, longestWord(text));
      }
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    let minWidths = minWords;
    let minTotal = sum(minWidths);
    if (minTotal > forCells) {
      // Words cannot stay whole: share what is left by word length.
      minWidths = new Array(columns).fill(1);
      const remaining = forCells - columns;
      if (remaining > 0) {
        const totalWeight = minWords.reduce(
          (total, w) => total + Math.max(0, w - 1),
          0,
        );
        const growth = minWords.map((w) =>
          totalWeight > 0
            ? Math.floor((Math.max(0, w - 1) / totalWeight) * remaining)
            : 0,
        );
        for (let i = 0; i < columns; i++) minWidths[i]! += growth[i] ?? 0;
        let leftover = remaining - sum(growth);
        for (let i = 0; leftover > 0 && i < columns; i++) {
          minWidths[i]!++;
          leftover--;
        }
      }
      minTotal = sum(minWidths);
    }
    let widths: number[];
    if (sum(natural) + borderOverhead <= availableWidth)
      widths = natural.map((w, i) => Math.max(w, minWidths[i]!));
    else {
      // Shrink: each column grows past its minimum by its share of need.
      const potential = natural.reduce(
        (total, w, i) => total + Math.max(0, w - minWidths[i]!),
        0,
      );
      const extra = Math.max(0, forCells - minTotal);
      widths = minWidths.map(
        (min, i) =>
          min +
          (potential > 0
            ? Math.floor(
                (Math.max(0, natural[i]! - min) / potential) * extra,
              )
            : 0),
      );
      // Rounding leftovers go to columns still below their natural width.
      let remaining = forCells - sum(widths);
      while (remaining > 0) {
        let grew = false;
        for (let i = 0; i < columns && remaining > 0; i++)
          if (widths[i]! < natural[i]!) {
            widths[i]!++;
            remaining--;
            grew = true;
          }
        if (!grew) break;
      }
    }
    const rule = (left: string, middle: string, right: string) =>
      `${left}─${widths.map((w) => "─".repeat(w)).join(`─${middle}─`)}─${right}`;
    const pad = (text: string, i: number) =>
      text + " ".repeat(Math.max(0, widths[i]! - visibleWidth(text)));
    const renderRow = (
      cells: Tokens.TableCell[],
      style: (text: string) => string,
    ) => {
      const cellLines = cells.map((cell, i) =>
        this.wrapCellText(cellText(cell), widths[i]!, styleContext?.stylePrefix),
      );
      const height = Math.max(...cellLines.map((c) => c.length));
      for (let line = 0; line < height; line++)
        lines.push(
          `│ ${cellLines.map((c, i) => style(pad(c[line] || "", i))).join(" │ ")} │`,
        );
    };
    lines.push(rule("┌", "┬", "┐"));
    renderRow(token.header, (text) => this.theme.bold(text));
    const separator = rule("├", "┼", "┤");
    lines.push(separator);
    for (let r = 0; r < token.rows.length; r++) {
      renderRow(token.rows[r]!, (text) => text);
      if (r < token.rows.length - 1) lines.push(separator);
    }
    lines.push(rule("└", "┴", "┘"));
    if (nextTokenType && nextTokenType !== "space") lines.push("");
    return lines;
  }
}
