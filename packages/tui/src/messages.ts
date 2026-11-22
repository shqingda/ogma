import { stripVTControlCharacters } from "node:util";
import {
  Container,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "./primitives.ts";
import { Markdown } from "./text/markdown.ts";
import { OSC133_PROMPT_START_MARK } from "./render/layout.ts";

const createMarkdown = (...args: ConstructorParameters<typeof Markdown>) =>
  new Markdown(...args);
import { presentUserText } from "./image-chips.ts";
import {
  accent,
  bold,
  muted,
  error as errorText,
  markdownTheme as theme,
  working,
} from "./theme.ts";
import { sanitize } from "./text.ts";
const MESSAGE_PAGE_CHARS = 16_000;

/**
 * End of the last blank-line block boundary that later text cannot change: outside
 * fences, after the whole blank run, before a complete line that does not open a
 * list, table, quote or indented block. Reference definitions can restyle earlier
 * text, so their presence disables the split. Returns 0 when no boundary is safe.
 */
export function stableMarkdownBoundary(text: string) {
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return 0;
  let fence: string | undefined,
    boundary = 0;
  const line = /^.*$/gm;
  let blank = false;
  for (let match = line.exec(text); match; match = line.exec(text)) {
    const row = match[0];
    if (match.index === text.length) break;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(row)?.[1];
    if (fence) {
      if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        !row.trim().slice(marker.length).trim()
      )
        fence = undefined;
    } else if (!row.trim()) blank = true;
    else {
      if (
        blank &&
        match.index > 0 &&
        match.index + row.length < text.length &&
        !/^(\s|[-*+]\s|\d{1,9}[.)]\s|[|>])/.test(row)
      )
        boundary = match.index;
      blank = false;
      if (marker) fence = marker;
    }
    line.lastIndex = match.index + row.length + 1;
  }
  return boundary;
}

/** Streaming preview: only the tail after the stable boundary is parsed again per delta. */
class StreamingMarkdown implements Component {
  private prefixText = "";
  private prefix = createMarkdown("", 0, 0, theme);
  private tail = createMarkdown("", 0, 0, theme);
  private blank = true;
  private full = "";
  private dirty = false;
  private last?: { width: number; a: string[]; b: string[]; lines: string[] };
  setText(text: string) {
    if (this.full === text) return;
    this.full = text;
    this.blank = !text.trim();
    this.dirty = true;
  }
  /** Same lines as one Markdown(text, 0, 1): the parts omit vertical padding and this adds it once. */
  render(width: number) {
    if (this.dirty) {
      this.dirty = false;
      const split = stableMarkdownBoundary(this.full);
      const prefix = this.full.slice(0, split);
      if (prefix !== this.prefixText) {
        this.prefixText = prefix;
        this.prefix.setText(prefix);
      }
      this.tail.setText(this.full.slice(split));
    }
    const a = this.prefix.render(width),
      b = this.tail.render(width);
    if (this.last?.width === width && this.last.a === a && this.last.b === b)
      return this.last.lines;
    const content = [a, b].flatMap((part) =>
      part.length === 1 && part[0] === "" ? [] : part,
    );
    const pad = " ".repeat(width);
    const lines = this.blank
      ? []
      : content.length
        ? [pad, ...content, pad]
        : createMarkdown(this.full, 0, 1, theme).render(width);
    this.last = { width, a, b, lines };
    return lines;
  }
  invalidate() {
    this.dirty = true;
    this.last = undefined;
    this.prefix.invalidate();
    this.tail.invalidate();
  }
}

let textShapingWarm = false;
/**
 * The first emoji/CJK frame compiles the RGI_Emoji regex, loads marked and ICU
 * segmentation (~20–35 ms once per process). Pay it when the user submits, before
 * the run exists, instead of in the first streamed frame. Returns whether it ran.
 */
export function warmTextShaping() {
  if (textShapingWarm) return false;
  textShapingWarm = true;
  return warmTextShapingNow();
}
/** Whether the warmup has yet to run. */
warmTextShaping.pending = () => !textShapingWarm;
function warmTextShapingNow() {
  createMarkdown(
    sanitize(
      "## 中文 🙂\n\n**粗体** `code` 👍🏽 text, 한국어 かな.\n\n- 项目 🎉",
    ),
    1,
    1,
    theme,
  ).render(80);
  return true;
}

/** Keep Markdown parsing bounded and defer it until the renderer requests a frame. */
export class MessageComponent implements Component {
  onInspect?: () => void;
  private text: string;
  private page = 0;
  private dirty = true;
  private readGeneration = 0;
  private loadedPage?: { page: number; text: string };
  private body = new Container();
  private live?: StreamingMarkdown;
  private rendered?: { width: number; lines: string[] };
  /** When a live tool call started and finished, for its elapsed time. */
  private startedAt?: number;
  private endedAt?: number;

  readonly streaming: boolean;
  constructor(
    readonly number: number,
    readonly role: "user" | "assistant" | "tool",
    text: string,
    streaming = false,
    private options: {
      label?: string;
      tool?: { name: string; target: string; state: string };
      details?: boolean;
      manual?: boolean;
      textLength?: number;
      read?: (offset: number, limit: number) => Promise<string>;
      timestamp?: number;
    } = {},
  ) {
    this.text = role === "tool" ? sanitize(text) : text;
    this.streaming = streaming;
    if (options.tool?.state === "Running") this.startedAt = Date.now();
  }
  setText(text: string) {
    const next = this.role === "tool" ? sanitize(text) : text;
    if (this.text === next) return;
    this.text = next;
    this.dirty = true;
  }
  setDetails(details: boolean) {
    details ||= this.options.manual === true;
    if (this.options.details === details) return;
    this.options.details = details;
    this.dirty = true;
  }
  completeTool(text: string, state: string, manual = false) {
    if (manual) {
      this.options.manual = true;
      this.options.details = true;
    }
    if (this.options.tool) this.options.tool.state = state;
    if (this.startedAt !== undefined) this.endedAt ??= Date.now();
    this.setText(text);
    this.dirty = true;
  }
  get toolState() {
    return this.options.tool?.state;
  }
  get toolName() {
    return this.options.tool?.name;
  }
  get summary() {
    return this.options.tool
      ? `${this.options.tool.state} ${this.options.tool.name} ${this.options.tool.target}`
      : sanitize(this.text).replace(/\s+/g, " ").slice(0, 100);
  }
  async readPart(page: number) {
    const index = Math.max(0, Math.min(this.pages - 1, page));
    return sanitize(
      this.options.read
        ? await this.options.read(
            index * MESSAGE_PAGE_CHARS,
            MESSAGE_PAGE_CHARS,
          )
        : this.text.slice(
            index * MESSAGE_PAGE_CHARS,
            (index + 1) * MESSAGE_PAGE_CHARS,
          ),
    );
  }
  handleMouse(event: TuiMouseEvent) {
    if (
      event.type === "click" &&
      event.button === "left" &&
      event.y === 0 &&
      this.onInspect
    ) {
      this.onInspect();
      return { handled: true };
    }
  }
  get pages() {
    return Math.max(
      1,
      Math.ceil(
        (this.options.textLength ?? this.text.length) / MESSAGE_PAGE_CHARS,
      ),
    );
  }
  async selectPage(page: number) {
    const next = Math.min(this.pages - 1, Math.max(0, page));
    const generation = ++this.readGeneration;
    if (this.options.read) {
      const text = await this.options.read(
        next * MESSAGE_PAGE_CHARS,
        MESSAGE_PAGE_CHARS,
      );
      if (generation !== this.readGeneration) return;
      this.loadedPage = { page: next, text: sanitize(text) };
    }
    this.page = next;
    this.dirty = true;
  }
  render(width: number) {
    if (!this.dirty && this.rendered?.width === width)
      return this.rendered.lines;
    if (this.rendered && this.rendered.width !== width) this.dirty = true;
    const inner = Math.max(1, width - MARGIN - 1);
    if (this.dirty) {
      this.body.clear();

      // A start that only moves in 2k steps keeps the stable Markdown prefix reusable.
      const text = this.streaming
        ? this.text.slice(
            Math.ceil(
              Math.max(0, this.text.length - MESSAGE_PAGE_CHARS) / 2000,
            ) * 2000,
          )
        : this.loadedPage?.page === this.page
          ? this.loadedPage.text
          : this.text.slice(
              this.page * MESSAGE_PAGE_CHARS,
              (this.page + 1) * MESSAGE_PAGE_CHARS,
            );
      if (this.options.tool) {
        const lines = [this.toolRow(width)];
        if (!this.options.details) {
          if (this.options.tool.state === "Failed" && this.text.trim())
            lines.push(
              ...new Text(
                errorText(
                  sanitize(this.text.slice(0, 200)).replace(/[\r\n]+/g, " "),
                ),
                0,
                0,
              )
                .render(Math.max(1, inner - 2))
                .map((line) => " ".repeat(MARGIN + 2) + line),
            );
          this.dirty = false;
          this.rendered = { width, lines };
          return lines;
        }
      }
      if (this.options.label && !this.options.tool)
        this.body.addChild(new Text(muted(sanitize(this.options.label)), 0, 0));
      if (this.role === "tool") this.body.addChild(new Text(muted(text), 0, 1));
      else if (this.streaming) {
        this.live ??= new StreamingMarkdown();
        this.live.setText(sanitize(text));
        this.body.addChild(this.live);
      } else {
        const body =
          this.role === "user"
            ? presentUserText(sanitize(text)).text
            : sanitize(text);
        this.body.addChild(createMarkdown(body, 0, 1, theme));
      }
      if (this.streaming && this.text.length > MESSAGE_PAGE_CHARS) {
        this.body.addChild(
          new Text(
            muted(
              "Streaming preview · full response is available when the turn finishes",
            ),
            0,
            0,
          ),
        );
      } else if (this.pages > 1) {
        this.body.addChild(
          new Text(
            muted(
              `Message ${this.number} · part ${this.page + 1}/${this.pages} · /read ${this.number} PART`,
            ),
            0,
            1,
          ),
        );
      }
      this.dirty = false;
    }
    // One blank line above each message, none below, so turns sit one line apart.
    const rendered = this.body.render(inner);
    let first = 0,
      last = rendered.length;
    while (first < last && isBlank(rendered[first]!)) first++;
    while (last > first && isBlank(rendered[last - 1]!)) last--;
    const body = ["", ...rendered.slice(first, last)];
    const gutter = " ".repeat(MARGIN);
    // The speaker's mark sits in the margin beside the first line of text.
    // That line also carries the prompt mark Alt+↑/↓ jumps to; it is never painted.
    let marked = this.role !== "user";
    const lines = body.map((line) => {
      if (!marked && !isBlank(line)) {
        marked = true;
        return `${OSC133_PROMPT_START_MARK} ${accent("›")} ${line}`;
      }
      return gutter + line;
    });
    // An expanded tool call: its row, then the output below it.
    if (this.options.tool) lines.splice(0, 1, this.toolRow(width));
    this.rendered = { width, lines };
    return lines;
  }
  /** One muted line: status in the margin, then the tool, its target and how long it took. */
  private toolRow(width: number) {
    const { name, target, state } = this.options.tool!;
    const ms =
      this.startedAt !== undefined && state !== "Running"
        ? (this.endedAt ?? Date.now()) - this.startedAt
        : 0;
    // Instant calls show no time: a column of 0.0s says nothing.
    const elapsed = ms >= 100 ? formatElapsed(ms) : "";
    const tail = [target, elapsed].filter(Boolean).join("  ");
    const row = truncateToWidth(
      sanitize(`${name}${tail ? `  ${tail}` : ""}`),
      Math.max(1, width - MARGIN - 1),
    );
    return ` ${toolMark(state)} ${muted(row)}`;
  }
  invalidate() {
    this.dirty = true;
    this.body.invalidate();
  }
}

const MARGIN = 3;
const isBlank = (line: string) => !stripVTControlCharacters(line).trim();
/** Tool calls in a group shown one per line before the finished ones fold. */
const GROUP_ROWS = 6;

function toolMark(state: string) {
  if (state === "Running") return working("●");
  if (state === "Failed") return errorText("✗");
  if (state === "Done") return muted("✓");
  if (state === "Stopped") return muted("■");
  return muted("?");
}

/** 0.4s, 12s, 3m 05s. */
export function formatElapsed(ms: number) {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export class ExecutionGroup implements Component {
  readonly messages: MessageComponent[] = [];
  private expanded = false;
  private rows: Array<{
    start: number;
    end: number;
    message: MessageComponent;
  }> = [];
  constructor(
    private refresh: () => void,
    private inspect: (messages: MessageComponent[]) => void,
  ) {}
  add(message: MessageComponent) {
    this.messages.push(message);
  }
  setDetails(expanded: boolean) {
    this.expanded = expanded;
    for (const message of this.messages) message.setDetails(expanded);
  }
  render(width: number) {
    if (this.messages.length === 1)
      return ["", ...this.messages[0]!.render(width)];
    this.rows = [];
    const lines = [""];
    // A short run shows every call; a long one folds the finished calls into a count.
    const folded = this.messages.length > GROUP_ROWS;
    if (folded || this.expanded) {
      const counts = new Map<string, number>();
      for (const message of this.messages) {
        const name = message.toolName ?? "tool";
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const states = this.messages.map((message) => message.toolState);
      const state = states.includes("Running")
        ? "Running"
        : states.includes("Failed")
          ? "Failed"
          : "Done";
      const summary = [...counts]
        .map(([name, count]) => `${count} ${name}`)
        .join(" · ");
      lines.push(
        ` ${toolMark(state)} ${muted(
          truncateToWidth(
            `${this.messages.length} tool calls ${this.expanded ? "▾" : "▸"} ${summary}`,
            Math.max(1, width - MARGIN - 1),
          ),
        )}`,
      );
    }
    for (const message of this.messages) {
      if (folded && !this.expanded && message.toolState === "Done") continue;
      const start = lines.length;
      lines.push(...message.render(width));
      this.rows.push({ start, end: lines.length, message });
    }
    return lines;
  }
  handleInput(data: string) {
    if (data === " " || matchesKey(data, "right") || matchesKey(data, "left")) {
      this.setDetails(
        data === " " ? !this.expanded : matchesKey(data, "right"),
      );
      this.refresh();
    } else if (matchesKey(data, "enter")) this.inspect(this.messages);
  }
  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left") return;
    if (event.y === 0) return { handled: true };
    if (this.messages.length === 1)
      return this.messages[0]!.handleMouse({ ...event, y: event.y - 1 });
    if (event.y === 1 && (this.expanded || this.messages.length > GROUP_ROWS)) {
      this.setDetails(!this.expanded);
      this.refresh();
      return { handled: true, focus: true };
    }
    const row = this.rows.find(
      (row) => event.y >= row.start && event.y < row.end,
    );
    if (row) {
      row.message.onInspect?.();
      return { handled: true };
    }
  }
  invalidate() {
    for (const message of this.messages) message.invalidate();
  }
}
