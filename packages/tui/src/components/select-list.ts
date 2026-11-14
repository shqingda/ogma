// A scrolling list of choices with an optional description column. Ported
// from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE); renders and responds the same
// (tests/tui-components-parity.test.ts).
import { getKeybindings, getSelectPageIndex } from "../input/keybindings.ts";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "../render/component.ts";
import { truncateToWidth, visibleWidth } from "../text/width.ts";

export interface SelectItem {
  value: string;
  label: string;
  description?: string;
}

export interface SelectListTheme {
  selectedPrefix: (text: string) => string;
  selectedText: (text: string) => string;
  description: (text: string) => string;
  scrollInfo: (text: string) => string;
  noMatch: (text: string) => string;
}

export interface SelectListTruncatePrimaryContext {
  text: string;
  maxWidth: number;
  columnWidth: number;
  item: SelectItem;
  isSelected: boolean;
}

export interface SelectListLayoutOptions {
  minPrimaryColumnWidth?: number;
  maxPrimaryColumnWidth?: number;
  truncatePrimary?: (context: SelectListTruncatePrimaryContext) => string;
}

const DEFAULT_PRIMARY_COLUMN_WIDTH = 32;
const PRIMARY_COLUMN_GAP = 2;
const MIN_DESCRIPTION_WIDTH = 10;

const singleLine = (text: string) => text.replace(/[\r\n]+/g, " ").trim();
const displayValue = (item: SelectItem) => item.label || item.value;

export class SelectList implements Component {
  readonly capturesViewportInput = true;
  private filteredItems: SelectItem[];
  private selectedIndex = 0;
  private mousePressedIndex: number | undefined;
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
  onSelectionChange?: (item: SelectItem) => void;

  constructor(
    private items: SelectItem[],
    private maxVisible: number,
    private theme: SelectListTheme,
    private layout: SelectListLayoutOptions = {},
  ) {
    this.filteredItems = items;
  }

  setFilter(filter: string): void {
    const prefix = filter.toLowerCase();
    this.filteredItems = this.items.filter((item) =>
      item.value.toLowerCase().startsWith(prefix),
    );
    this.selectedIndex = 0;
  }

  setSelectedIndex(index: number): void {
    this.selectedIndex = Math.max(
      0,
      Math.min(index, this.filteredItems.length - 1),
    );
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.filteredItems.length === 0)
      return [this.theme.noMatch("  No matching commands")];
    const lines: string[] = [];
    const primaryWidth = this.primaryColumnWidth();
    const { startIndex, endIndex } = this.visibleRange();
    for (let i = startIndex; i < endIndex; i++) {
      const item = this.filteredItems[i];
      if (!item) continue;
      lines.push(
        this.renderItem(
          item,
          i === this.selectedIndex,
          width,
          item.description ? singleLine(item.description) : undefined,
          primaryWidth,
        ),
      );
    }
    if (startIndex > 0 || endIndex < this.filteredItems.length)
      lines.push(
        this.theme.scrollInfo(
          truncateToWidth(
            `  (${this.selectedIndex + 1}/${this.filteredItems.length})`,
            width - 2,
            "",
          ),
        ),
      );
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.filteredItems.length === 0) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      const previous = this.selectedIndex;
      this.selectedIndex = Math.max(
        0,
        Math.min(
          this.filteredItems.length - 1,
          this.selectedIndex + (event.wheelDelta < 0 ? -1 : 1),
        ),
      );
      const moved = this.selectedIndex !== previous;
      if (moved) this.notifySelectionChange();
      return { handled: true, render: moved };
    }
    // Hover must not change the selection: the visible range centers on it.
    if (
      event.button !== "left" ||
      (event.type !== "press" && event.type !== "click")
    )
      return undefined;
    const { startIndex, endIndex } = this.visibleRange();
    const index = startIndex + event.y;
    if (index < startIndex || index >= endIndex) return undefined;
    if (event.type === "press") {
      this.mousePressedIndex = index;
      if (this.selectedIndex !== index) {
        this.selectedIndex = index;
        this.notifySelectionChange();
      }
      return { handled: true, focus: true };
    }
    const clicked = this.mousePressedIndex ?? index;
    this.mousePressedIndex = undefined;
    const changed = this.selectedIndex !== clicked;
    this.selectedIndex = clicked;
    if (changed) this.notifySelectionChange();
    const selected = this.filteredItems[this.selectedIndex];
    if (selected) this.onSelect?.(selected);
    return { handled: true };
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    const count = this.filteredItems.length;
    const pageIndex = getSelectPageIndex(
      kb,
      keyData,
      this.selectedIndex,
      count,
      this.maxVisible,
    );
    if (kb.matches(keyData, "tui.select.up")) {
      // Wraps to the bottom at the top, and back.
      this.selectedIndex =
        this.selectedIndex === 0 ? count - 1 : this.selectedIndex - 1;
      this.notifySelectionChange();
    } else if (kb.matches(keyData, "tui.select.down")) {
      this.selectedIndex =
        this.selectedIndex === count - 1 ? 0 : this.selectedIndex + 1;
      this.notifySelectionChange();
    } else if (pageIndex !== undefined) {
      if (count === 0 || pageIndex === this.selectedIndex) return;
      this.selectedIndex = pageIndex;
      this.notifySelectionChange();
    } else if (kb.matches(keyData, "tui.select.confirm")) {
      const selected = this.filteredItems[this.selectedIndex];
      if (selected) this.onSelect?.(selected);
    } else if (kb.matches(keyData, "tui.select.cancel")) this.onCancel?.();
  }

  private visibleRange(): { startIndex: number; endIndex: number } {
    const count = this.filteredItems.length;
    const startIndex = Math.max(
      0,
      Math.min(
        this.selectedIndex - Math.floor(this.maxVisible / 2),
        count - this.maxVisible,
      ),
    );
    return {
      startIndex,
      endIndex: Math.min(startIndex + this.maxVisible, count),
    };
  }

  private renderItem(
    item: SelectItem,
    selected: boolean,
    width: number,
    description: string | undefined,
    primaryWidth: number,
  ): string {
    const prefix = selected ? "→ " : "  ";
    const prefixWidth = visibleWidth(prefix);
    if (description && width > 40) {
      const columnWidth = Math.max(
        1,
        Math.min(primaryWidth, width - prefixWidth - 4),
      );
      const value = this.truncatePrimary(
        item,
        selected,
        Math.max(1, columnWidth - PRIMARY_COLUMN_GAP),
        columnWidth,
      );
      const valueWidth = visibleWidth(value);
      const spacing = " ".repeat(Math.max(1, columnWidth - valueWidth));
      const remaining = width - prefixWidth - valueWidth - spacing.length - 2;
      if (remaining > MIN_DESCRIPTION_WIDTH) {
        const desc = truncateToWidth(description, remaining, "");
        return selected
          ? this.theme.selectedText(`${prefix}${value}${spacing}${desc}`)
          : prefix + value + this.theme.description(spacing + desc);
      }
    }
    const maxWidth = width - prefixWidth - 2;
    const value = this.truncatePrimary(item, selected, maxWidth, maxWidth);
    return selected
      ? this.theme.selectedText(`${prefix}${value}`)
      : prefix + value;
  }

  private primaryColumnWidth(): number {
    const { minPrimaryColumnWidth: min, maxPrimaryColumnWidth: max } =
      this.layout;
    const rawMin = min ?? max ?? DEFAULT_PRIMARY_COLUMN_WIDTH;
    const rawMax = max ?? min ?? DEFAULT_PRIMARY_COLUMN_WIDTH;
    let widest = 0;
    for (const item of this.filteredItems)
      widest = Math.max(
        widest,
        visibleWidth(displayValue(item)) + PRIMARY_COLUMN_GAP,
      );
    return Math.max(
      Math.max(1, Math.min(rawMin, rawMax)),
      Math.min(widest, Math.max(1, Math.max(rawMin, rawMax))),
    );
  }

  private truncatePrimary(
    item: SelectItem,
    isSelected: boolean,
    maxWidth: number,
    columnWidth: number,
  ): string {
    const text = displayValue(item);
    const truncated = this.layout.truncatePrimary
      ? this.layout.truncatePrimary({
          text,
          maxWidth,
          columnWidth,
          item,
          isSelected,
        })
      : truncateToWidth(text, maxWidth, "");
    return truncateToWidth(truncated, maxWidth, "");
  }

  private notifySelectionChange(): void {
    const selected = this.filteredItems[this.selectedIndex];
    if (selected) this.onSelectionChange?.(selected);
  }

  getSelectedItem(): SelectItem | null {
    return this.filteredItems[this.selectedIndex] ?? null;
  }
}
