// Short messages ("Copied!") shown at the top right of the alternate screen.
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE).
import { truncateToWidth } from "../text/width.ts";
import type { Component } from "./component.ts";

const DEFAULT_DURATION_MS = 1000;

type FlashEntry = { id: number; message: string; timer: ReturnType<typeof setTimeout> };

export class AltScreenFlashContainer implements Component {
  private readonly entries: FlashEntry[] = [];
  private nextId = 0;

  constructor(private readonly requestRender: () => void) {}

  flash(message: string, durationMs = DEFAULT_DURATION_MS) {
    const id = this.nextId++;
    const timer = setTimeout(
      () => {
        const index = this.entries.findIndex((entry) => entry.id === id);
        if (index === -1) return;
        this.entries.splice(index, 1);
        this.requestRender();
      },
      Math.max(0, durationMs),
    );
    timer.unref();
    this.entries.push({ id, message, timer });
    this.requestRender();
  }

  dispose() {
    for (const entry of this.entries) clearTimeout(entry.timer);
    this.entries.length = 0;
  }

  invalidate() {}

  render(width: number) {
    return this.entries.map((entry) => `\x1b[7m${truncateToWidth(` ${entry.message} `, width, "")}\x1b[27m`);
  }
}
