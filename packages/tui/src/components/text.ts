// Multi-line text, word-wrapped to the width with styles kept across breaks,
// padded and optionally given a background. Ported from pi-tui 1.5.2 (MIT,
// Copyright (c) 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE); renders
// the same lines (tests/tui-components-parity.test.ts).
import type { Component } from "../render/component.ts";
import {
  applyBackgroundToLine,
  flattenLines,
  wrapTextWithAnsi,
} from "../text/ansi.ts";
import { visibleWidth } from "../text/width.ts";

export class Text implements Component {
  private cachedText: string | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    private text = "",
    private paddingX = 1,
    private paddingY = 1,
    private customBgFn?: (text: string) => string,
  ) {}

  setText(text: string): void {
    // Renderers often set the same text on every update; keep the lines then.
    if (text === this.text) return;
    this.text = text;
    this.invalidate();
  }

  setCustomBgFn(customBgFn?: (text: string) => string): void {
    this.customBgFn = customBgFn;
    this.invalidate();
  }

  setPaddingX(paddingX: number): void {
    this.paddingX = paddingX;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedText = this.cachedWidth = this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (
      this.cachedLines &&
      this.cachedText === this.text &&
      this.cachedWidth === width
    )
      return this.cachedLines;
    this.cachedText = this.text;
    this.cachedWidth = width;
    if (!this.text || this.text.trim() === "") return (this.cachedLines = []);
    // Margins shrink so content and padding fit the width.
    const paddingX = Math.min(
      this.paddingX,
      Math.max(0, Math.floor((width - 1) / 2)),
    );
    const margin = " ".repeat(paddingX);
    const bg = this.customBgFn;
    const result: string[] = [];
    const empty = " ".repeat(width);
    const emptyLine = bg ? applyBackgroundToLine(empty, width, bg) : empty;
    for (let i = 0; i < this.paddingY; i++) result.push(emptyLine);
    for (const wrapped of wrapTextWithAnsi(
      this.text.replace(/\t/g, "   "),
      Math.max(1, width - paddingX * 2),
    )) {
      const line = margin + wrapped + margin;
      result.push(
        bg
          ? applyBackgroundToLine(line, width, bg)
          : line + " ".repeat(Math.max(0, width - visibleWidth(line))),
      );
    }
    for (let i = 0; i < this.paddingY; i++) result.push(emptyLine);
    flattenLines(result);
    return (this.cachedLines = result);
  }
}
