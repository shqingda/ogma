import { ExecutionGroup, MessageComponent } from "./messages.ts";
import { Container, type Component } from "./primitives.ts";

/** 往上或往下翻页时，最多同时保留这么多条消息。 */
export const MAX_VISIBLE_ITEMS = 40;
/** Tool rows kept across all execution groups, bounding memory in long runs. */
const MAX_TOOL_ROWS = 200;
/** User prompts that stay loaded however long the run, newest first. */
const KEPT_PROMPTS = 3;

/**
 * 对话里已加载的行，以及它们在存储中的位置。
 *
 * 长任务会不断产生新行，全部留着内存会一直涨，所以只保留一段，另外两头都能从
 * 存储读回来。这里只管哪些行留下；何时翻页、翻页后滚到哪里由 `OgmaView` 决定。
 */
export class TranscriptRows {
  readonly content = new Container();
  /** 工具行，按调用 ID。行被移除时这里也要删掉，否则行不会被释放。 */
  readonly tools = new Map<string, MessageComponent>();
  /** Storage order of the message being shown from history, if any. */
  showingSeq?: number;
  private readonly seqOf = new WeakMap<Component, number>();

  remember(component: Component) {
    if (this.showingSeq !== undefined)
      this.seqOf.set(component, this.showingSeq);
  }

  /** 追加一行之后调用。移除了旧行时返回 true。 */
  trim() {
    // A run of tool calls is one row, so a long task keeps its prompt in
    // reach. The recent prompts themselves are never trimmed: the oldest other
    // rows go first, so the transcript stays bounded on a long run.
    const kept = this.recentPrompts();
    let trimmed = false;
    let toolCount = this.content.children.reduce(
      (n, item) =>
        n + (item instanceof ExecutionGroup ? item.messages.length : 0),
      0,
    );
    while (
      this.content.children.length > MAX_VISIBLE_ITEMS + kept.size ||
      toolCount > MAX_TOOL_ROWS
    ) {
      const removed = this.content.children.find((item) => !kept.has(item));
      if (!removed) break;
      const group = removed instanceof ExecutionGroup ? removed : undefined;
      if (group && toolCount > MAX_TOOL_ROWS && group.messages.length > 1) {
        const message = group.messages.shift();
        toolCount--;
        for (const [id, component] of this.tools)
          if (component === message) this.tools.delete(id);
      } else {
        this.content.removeChild(removed);
        toolCount -= group?.messages.length ?? 0;
        const gone = new Set<unknown>(group ? group.messages : [removed]);
        for (const [id, component] of this.tools)
          if (gone.has(component)) this.tools.delete(id);
      }
      trimmed = true;
    }
    return trimmed;
  }

  /** The last KEPT_PROMPTS user prompts in the transcript. */
  private recentPrompts() {
    const prompts = new Set<unknown>();
    const children = this.content.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const item = children[i];
      if (item instanceof MessageComponent && item.role === "user")
        prompts.add(item);
      if (prompts.size === KEPT_PROMPTS) break;
    }
    return prompts;
  }
  /** The storage order of the oldest or newest message shown from history. */
  shownSeq(end: "first" | "last") {
    const rows = this.content.children.flatMap((item) =>
      item instanceof ExecutionGroup ? [item, ...item.messages] : [item],
    );
    if (end === "last") rows.reverse();
    for (const row of rows) {
      const seq = this.seqOf.get(row);
      if (seq !== undefined) return seq;
    }
  }

  /** 从下面去掉多出来的行，用于往上翻页之后。 */
  dropNewest() {
    let trimmed = false;
    while (this.count() > MAX_VISIBLE_ITEMS) {
      const last = this.content.children.at(-1)!;
      const message =
        last instanceof ExecutionGroup ? last.messages.pop() : last;
      if (!(last instanceof ExecutionGroup) || !last.messages.length)
        this.content.removeChild(last);
      for (const [id, component] of this.tools)
        if (component === message) this.tools.delete(id);
      trimmed = true;
    }
    return trimmed;
  }

  /** 从上面去掉多出来的行，用于往下翻页之后。 */
  dropOldest() {
    while (this.count() > MAX_VISIBLE_ITEMS) {
      const first = this.content.children[0]!;
      this.content.removeChild(first);
      const messages =
        first instanceof ExecutionGroup ? [first, ...first.messages] : [first];
      for (const [id, component] of this.tools)
        if (messages.includes(component)) this.tools.delete(id);
    }
  }

  /**
   * 量出现有各行的高度。之后调用返回的函数，得到期间减少了多少行高，
   * 视图据此保持原来的位置。
   */
  measureAbove(width: number) {
    const before = [...this.content.children];
    const heights = new Map(
      before.map((row) => [row, row.render(width).length]),
    );
    return () => {
      const still = new Set(this.content.children);
      let removed = 0;
      let trimmed = false;
      before.forEach((row, i) => {
        const height = heights.get(row)!;
        if (!still.has(row)) {
          removed += height;
          trimmed = true;
        } else if (i < before.length - 1)
          removed += Math.max(0, height - row.render(width).length);
      });
      return { removed, trimmed };
    };
  }

  private count() {
    return this.content.children.reduce(
      (n, item) =>
        n + (item instanceof ExecutionGroup ? item.messages.length : 1),
      0,
    );
  }
}
