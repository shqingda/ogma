// Vertical and horizontal stacks: children laid out in a column or a row,
// sized by basis, grow, shrink, min and max like flexbox. Ported from pi-tui
// 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE);
// renders the same lines (tests/tui-components-parity.test.ts).
import { type Component, Container } from "../render/component.ts";
import { compositeTuiLine } from "../text/ansi.ts";
import { visibleWidth } from "../text/width.ts";
import { LAYOUT_NODE, type LayoutViewport } from "./layout-node.ts";

export interface StackEntryOptions {
  basis?: number | "auto";
  grow?: number;
  shrink?: number;
  minSize?: number;
  maxSize?: number;
  visible?: (viewport: LayoutViewport) => boolean;
}

export interface StackEntry extends StackEntryOptions {
  component: Component;
}

export type StackChild = Component | StackEntry;
type Align = "stretch" | "start" | "center" | "end";

export interface StackOptions {
  gap?: number;
  align?: Align;
}

const normalizeSize = (value: number | undefined, fallback: number) =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(0, Math.floor(value));

export abstract class Stack extends Container {
  protected readonly entries: StackEntry[] = [];
  protected readonly gap: number;
  protected readonly align: Align;
  protected abstract readonly layoutType: "vstack" | "hstack";

  constructor(children: StackChild[] = [], options: StackOptions = {}) {
    super();
    this.gap = normalizeSize(options.gap, 0);
    this.align = options.align ?? "stretch";
    for (const child of children)
      if ("render" in child) this.addChild(child);
      else this.addChild(child.component, child);
  }

  override addChild(
    component: Component,
    options: StackEntryOptions = {},
  ): void {
    super.addChild(component);
    const entry: StackEntry = { component };
    if (options.basis !== undefined) entry.basis = options.basis;
    if (options.grow !== undefined) entry.grow = normalizeSize(options.grow, 0);
    if (options.shrink !== undefined)
      entry.shrink = normalizeSize(options.shrink, 1);
    if (options.minSize !== undefined)
      entry.minSize = normalizeSize(options.minSize, 0);
    if (options.maxSize !== undefined)
      entry.maxSize = normalizeSize(options.maxSize, Number.MAX_SAFE_INTEGER);
    if (options.visible !== undefined) entry.visible = options.visible;
    this.entries.push(entry);
  }

  override removeChild(component: Component): void {
    super.removeChild(component);
    const index = this.entries.findIndex(
      (entry) => entry.component === component,
    );
    if (index !== -1) this.entries.splice(index, 1);
  }

  override clear(): void {
    super.clear();
    this.entries.length = 0;
  }

  [LAYOUT_NODE]() {
    return {
      type: this.layoutType,
      entries: this.entries,
      gap: this.gap,
      align: this.align,
    };
  }
}

export function visibleStackEntries(
  entries: readonly StackEntry[],
  viewport: LayoutViewport,
): StackEntry[] {
  return entries.filter((entry) => entry.visible?.(viewport) ?? true);
}

function clampSize(size: number, entry: StackEntry): number {
  const min = Math.max(0, Math.floor(entry.minSize ?? 0));
  const max = Math.max(
    min,
    Math.floor(entry.maxSize ?? Number.MAX_SAFE_INTEGER),
  );
  return Math.max(min, Math.min(max, Math.max(0, Math.floor(size))));
}

/** Hands out `amount` cells to (or takes them from) the flexible entries. */
function distribute(
  sizes: number[],
  entries: readonly StackEntry[],
  amount: number,
  grow: boolean,
): void {
  const weight = (entry: StackEntry, index: number) =>
    grow
      ? (entry.grow ?? 0)
      : (entry.shrink ?? 1) * Math.max(1, sizes[index]!);
  let remaining = amount;
  while (remaining > 0) {
    const candidates: number[] = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (
        grow
          ? (entry.grow ?? 0) > 0 &&
            sizes[index]! < (entry.maxSize ?? Number.MAX_SAFE_INTEGER)
          : (entry.shrink ?? 1) > 0 && sizes[index]! > (entry.minSize ?? 0)
      )
        candidates.push(index);
    }
    if (candidates.length === 0) return;
    let totalWeight = 0;
    for (const index of candidates)
      totalWeight += weight(entries[index]!, index);
    let distributed = 0;
    for (const index of candidates) {
      if (remaining <= 0) break;
      const entry = entries[index]!;
      const proposed = Math.max(
        1,
        Math.floor((remaining * weight(entry, index)) / totalWeight),
      );
      const capacity = grow
        ? (entry.maxSize ?? Number.MAX_SAFE_INTEGER) - sizes[index]!
        : sizes[index]! - (entry.minSize ?? 0);
      const delta = Math.min(remaining, proposed, capacity);
      if (delta <= 0) continue;
      sizes[index] = sizes[index]! + (grow ? delta : -delta);
      remaining -= delta;
      distributed += delta;
    }
    if (distributed === 0) return;
  }
}

export function allocateStackSizes(
  entries: readonly StackEntry[],
  intrinsicSizes: readonly number[],
  availableSize: number | undefined,
  gap: number,
): number[] {
  const sizes = entries.map((entry, index) =>
    clampSize(
      entry.basis === undefined || entry.basis === "auto"
        ? (intrinsicSizes[index] ?? 0)
        : entry.basis,
      entry,
    ),
  );
  if (availableSize === undefined) return sizes;
  const contentSize = Math.max(
    0,
    Math.floor(availableSize) - Math.max(0, entries.length - 1) * gap,
  );
  let total = 0;
  for (const size of sizes) total += size;
  if (total < contentSize) distribute(sizes, entries, contentSize - total, true);
  else if (total > contentSize)
    distribute(sizes, entries, total - contentSize, false);
  return sizes;
}

export class VStack extends Stack {
  protected readonly layoutType = "vstack";

  render(width: number): string[] {
    const viewport = {
      width: Math.max(1, width),
      height: Number.MAX_SAFE_INTEGER,
    };
    const entries = visibleStackEntries(this.entries, viewport);
    const rendered = entries.map((entry) =>
      entry.component.render(viewport.width),
    );
    const sizes = allocateStackSizes(
      entries,
      rendered.map((lines) => lines.length),
      undefined,
      this.gap,
    );
    const lines: string[] = [];
    for (let index = 0; index < entries.length; index++) {
      if (index > 0) for (let gap = 0; gap < this.gap; gap++) lines.push("");
      const child = rendered[index]!;
      const size = sizes[index]!;
      const count = Math.min(child.length, size);
      for (let row = 0; row < count; row++) lines.push(child[row]!);
      for (let row = count; row < size; row++) lines.push("");
    }
    return lines;
  }
}

export class HStack extends Stack {
  protected readonly layoutType = "hstack";

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const entries = visibleStackEntries(this.entries, {
      width: safeWidth,
      height: Number.MAX_SAFE_INTEGER,
    });
    if (entries.length === 0) return [];
    const intrinsic = entries.map((entry) => {
      let max = 0;
      for (const line of entry.component.render(safeWidth))
        max = Math.max(max, visibleWidth(line));
      return max;
    });
    const widths = allocateStackSizes(entries, intrinsic, safeWidth, this.gap);
    const rendered = entries.map((entry, index) =>
      widths[index] === 0 ? [] : entry.component.render(widths[index]!),
    );
    let height = 0;
    for (const lines of rendered) height = Math.max(height, lines.length);
    const result: string[] = new Array(height).fill("");
    let x = 0;
    for (let index = 0; index < rendered.length; index++) {
      const lines = rendered[index]!;
      const childWidth = widths[index]!;
      const offset =
        this.align === "center"
          ? Math.floor((height - lines.length) / 2)
          : this.align === "end"
            ? height - lines.length
            : 0;
      for (let row = 0; row < lines.length; row++) {
        const target = row + offset;
        if (target < 0 || target >= height) continue;
        result[target] = compositeTuiLine(
          result[target]!,
          lines[row]!,
          x,
          childWidth,
          safeWidth,
        );
      }
      x += childWidth + this.gap;
    }
    return result;
  }
}
