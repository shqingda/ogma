// A single-line text field with horizontal scrolling, Emacs-style kill and
// yank, undo and bracketed paste. Ported from pi-tui 1.5.2 (MIT, Copyright (c)
// 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE); renders and edits the
// same (tests/tui-components-parity.test.ts).
import { getKeybindings } from "../input/keybindings.ts";
import { decodeKittyPrintable } from "../input/keys.ts";
import {
  type Component,
  CURSOR_MARKER,
  type Focusable,
  renderFakeCursor,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "../render/component.ts";
import {
  graphemeSegmenter as segmenter,
  isWhitespaceChar,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
} from "../text/width.ts";
import { KillRing } from "../vendor/pi-tui/kill-ring.ts";
import { UndoStack } from "../vendor/pi-tui/undo-stack.ts";
import {
  findWordBackward,
  findWordForward,
} from "../vendor/pi-tui/word-navigation.ts";

export interface InputOptions {
  prompt?: string;
  placeholder?: string;
  placeholderStyle?: (text: string) => string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Length of the grapheme ending at the end of `text` (1 if none). */
function lastGraphemeLength(text: string): number {
  return segmenter.segment(text).containing(text.length - 1)?.segment.length ?? 1;
}

/** Length of the grapheme starting `text` (1 if none). */
function firstGraphemeLength(text: string): number {
  return segmenter.segment(text).containing(0)?.segment.length ?? 1;
}

/** Whether `data` holds C0, DEL or C1 control characters. */
function hasControlChars(data: string): boolean {
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f))
      return true;
  }
  return false;
}

export class Input implements Component, Focusable {
  private value = "";
  private cursor = 0;
  private prompt: string;
  private placeholder: string;
  private placeholderStyle: (text: string) => string;
  private renderedStartColumn = 0;
  onSubmit?: (value: string) => void;
  onEscape?: () => void;
  /** Set by the TUI when focus changes. */
  focused = false;
  private pasteBuffer = "";
  private isInPaste = false;
  private killRing = new KillRing();
  private lastAction: "kill" | "yank" | "type-word" | null = null;
  private undoStack = new UndoStack<{ value: string; cursor: number }>();

  constructor(options: InputOptions = {}) {
    this.prompt = options.prompt ?? "> ";
    this.placeholder = options.placeholder ?? "";
    this.placeholderStyle = options.placeholderStyle ?? ((text) => text);
  }

  getValue(): string {
    return this.value;
  }

  setValue(value: string): void {
    this.value = value;
    this.cursor = Math.min(this.cursor, value.length);
  }

  handleInput(data: string): void {
    if (data.includes(PASTE_START)) {
      this.isInPaste = true;
      this.pasteBuffer = "";
      data = data.replace(PASTE_START, "");
    }
    if (this.isInPaste) {
      this.pasteBuffer += data;
      const end = this.pasteBuffer.indexOf(PASTE_END);
      if (end !== -1) {
        this.handlePaste(this.pasteBuffer.substring(0, end));
        this.isInPaste = false;
        const remaining = this.pasteBuffer.substring(end + PASTE_END.length);
        this.pasteBuffer = "";
        if (remaining) this.handleInput(remaining);
      }
      return;
    }
    const kb = getKeybindings();
    if (kb.matches(data, "tui.select.cancel")) return this.onEscape?.();
    if (kb.matches(data, "tui.editor.undo")) return this.undo();
    if (kb.matches(data, "tui.input.submit") || data === "\n")
      return this.onSubmit?.(this.value);
    if (kb.matches(data, "tui.editor.deleteCharBackward"))
      return this.handleBackspace();
    if (kb.matches(data, "tui.editor.deleteCharForward"))
      return this.handleForwardDelete();
    if (kb.matches(data, "tui.editor.deleteWordBackward"))
      return this.deleteWordBackwards();
    if (kb.matches(data, "tui.editor.deleteWordForward"))
      return this.deleteWordForward();
    if (kb.matches(data, "tui.editor.deleteToLineStart"))
      return this.deleteToLineStart();
    if (kb.matches(data, "tui.editor.deleteToLineEnd"))
      return this.deleteToLineEnd();
    if (kb.matches(data, "tui.editor.yank")) return this.yank();
    if (kb.matches(data, "tui.editor.yankPop")) return this.yankPop();
    if (kb.matches(data, "tui.editor.cursorLeft")) {
      this.lastAction = null;
      if (this.cursor > 0)
        this.cursor -= lastGraphemeLength(this.value.slice(0, this.cursor));
      return;
    }
    if (kb.matches(data, "tui.editor.cursorRight")) {
      this.lastAction = null;
      if (this.cursor < this.value.length)
        this.cursor += firstGraphemeLength(this.value.slice(this.cursor));
      return;
    }
    if (kb.matches(data, "tui.editor.cursorLineStart")) {
      this.lastAction = null;
      this.cursor = 0;
      return;
    }
    if (kb.matches(data, "tui.editor.cursorLineEnd")) {
      this.lastAction = null;
      this.cursor = this.value.length;
      return;
    }
    if (kb.matches(data, "tui.editor.cursorWordLeft"))
      return this.moveWordBackwards();
    if (kb.matches(data, "tui.editor.cursorWordRight"))
      return this.moveWordForwards();
    // Kitty CSI-u printable keys contain ESC, so decode them before the
    // control-character check.
    const kittyPrintable = decodeKittyPrintable(data);
    if (kittyPrintable !== undefined)
      return this.insertCharacter(kittyPrintable);
    if (!hasControlChars(data)) this.insertCharacter(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "press" || event.button !== "left" || event.y !== 0)
      return undefined;
    const target = this.renderedStartColumn + Math.max(0, event.x - 2);
    let column = 0;
    this.cursor = this.value.length;
    for (const grapheme of segmenter.segment(this.value)) {
      const next = column + visibleWidth(grapheme.segment);
      if (target < next) {
        this.cursor = grapheme.index;
        break;
      }
      column = next;
    }
    this.lastAction = null;
    return { handled: true, focus: true };
  }

  private insertCharacter(char: string): void {
    // Consecutive word characters undo as one unit.
    if (isWhitespaceChar(char) || this.lastAction !== "type-word")
      this.pushUndo();
    this.lastAction = "type-word";
    this.value =
      this.value.slice(0, this.cursor) + char + this.value.slice(this.cursor);
    this.cursor += char.length;
  }

  private handleBackspace(): void {
    this.lastAction = null;
    if (this.cursor === 0) return;
    this.pushUndo();
    const length = lastGraphemeLength(this.value.slice(0, this.cursor));
    this.value =
      this.value.slice(0, this.cursor - length) +
      this.value.slice(this.cursor);
    this.cursor -= length;
  }

  private handleForwardDelete(): void {
    this.lastAction = null;
    if (this.cursor >= this.value.length) return;
    this.pushUndo();
    const length = firstGraphemeLength(this.value.slice(this.cursor));
    this.value =
      this.value.slice(0, this.cursor) +
      this.value.slice(this.cursor + length);
  }

  private deleteToLineStart(): void {
    if (this.cursor === 0) return;
    this.pushUndo();
    this.killRing.push(this.value.slice(0, this.cursor), {
      prepend: true,
      accumulate: this.lastAction === "kill",
    });
    this.lastAction = "kill";
    this.value = this.value.slice(this.cursor);
    this.cursor = 0;
  }

  private deleteToLineEnd(): void {
    if (this.cursor >= this.value.length) return;
    this.pushUndo();
    this.killRing.push(this.value.slice(this.cursor), {
      prepend: false,
      accumulate: this.lastAction === "kill",
    });
    this.lastAction = "kill";
    this.value = this.value.slice(0, this.cursor);
  }

  private deleteWordBackwards(): void {
    if (this.cursor === 0) return;
    const wasKill = this.lastAction === "kill";
    this.pushUndo();
    const from = findWordBackward(this.value, this.cursor);
    this.killRing.push(this.value.slice(from, this.cursor), {
      prepend: true,
      accumulate: wasKill,
    });
    this.lastAction = "kill";
    this.value = this.value.slice(0, from) + this.value.slice(this.cursor);
    this.cursor = from;
  }

  private deleteWordForward(): void {
    if (this.cursor >= this.value.length) return;
    const wasKill = this.lastAction === "kill";
    this.pushUndo();
    const to = findWordForward(this.value, this.cursor);
    this.killRing.push(this.value.slice(this.cursor, to), {
      prepend: false,
      accumulate: wasKill,
    });
    this.lastAction = "kill";
    this.value = this.value.slice(0, this.cursor) + this.value.slice(to);
  }

  private yank(): void {
    const text = this.killRing.peek();
    if (!text) return;
    this.pushUndo();
    this.insertYank(text);
  }

  private yankPop(): void {
    if (this.lastAction !== "yank" || this.killRing.length <= 1) return;
    this.pushUndo();
    // Replace the previous yank, still the newest entry, with the next one.
    const previous = this.killRing.peek() || "";
    this.value =
      this.value.slice(0, this.cursor - previous.length) +
      this.value.slice(this.cursor);
    this.cursor -= previous.length;
    this.killRing.rotate();
    this.insertYank(this.killRing.peek() || "");
  }

  private insertYank(text: string): void {
    this.value =
      this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
    this.cursor += text.length;
    this.lastAction = "yank";
  }

  private pushUndo(): void {
    this.undoStack.push({ value: this.value, cursor: this.cursor });
  }

  private undo(): void {
    const snapshot = this.undoStack.pop();
    if (!snapshot) return;
    this.value = snapshot.value;
    this.cursor = snapshot.cursor;
    this.lastAction = null;
  }

  private moveWordBackwards(): void {
    if (this.cursor === 0) return;
    this.lastAction = null;
    this.cursor = findWordBackward(this.value, this.cursor);
  }

  private moveWordForwards(): void {
    if (this.cursor >= this.value.length) return;
    this.lastAction = null;
    this.cursor = findWordForward(this.value, this.cursor);
  }

  private handlePaste(pasted: string): void {
    this.lastAction = null;
    this.pushUndo();
    const clean = pasted.replace(/\r\n|\r|\n/g, "").replace(/\t/g, "    ");
    this.value =
      this.value.slice(0, this.cursor) + clean + this.value.slice(this.cursor);
    this.cursor += clean.length;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const available = width - visibleWidth(this.prompt);
    if (available <= 0) return [truncateToWidth(this.prompt, width, "")];
    const marker = this.focused ? CURSOR_MARKER : "";
    if (this.value.length === 0 && this.placeholder) {
      const placeholder = truncateToWidth(this.placeholder, available, "");
      const at = placeholder
        ? placeholder.slice(0, firstGraphemeLength(placeholder))
        : " ";
      const text =
        marker +
        renderFakeCursor(this.placeholderStyle(at)) +
        this.placeholderStyle(placeholder.slice(at.length));
      return [
        this.prompt +
          text +
          " ".repeat(Math.max(0, available - visibleWidth(text))),
      ];
    }
    let visible = this.value;
    let cursor = this.cursor;
    this.renderedStartColumn = 0;
    const total = visibleWidth(this.value);
    if (total >= available) {
      // Scroll horizontally, keeping a column for a cursor at the end.
      const scrollWidth =
        this.cursor === this.value.length ? available - 1 : available;
      if (scrollWidth > 0) {
        const cursorCol = visibleWidth(this.value.slice(0, this.cursor));
        const half = Math.floor(scrollWidth / 2);
        const start =
          cursorCol < half
            ? 0
            : cursorCol > total - half
              ? Math.max(0, total - scrollWidth)
              : Math.max(0, cursorCol - half);
        this.renderedStartColumn = start;
        visible = sliceByColumn(this.value, start, scrollWidth, true);
        cursor = sliceByColumn(
          this.value,
          start,
          Math.max(0, cursorCol - start),
          true,
        ).length;
      } else {
        visible = "";
        cursor = 0;
      }
    }
    const rest = visible.slice(cursor);
    const at = rest ? rest.slice(0, firstGraphemeLength(rest)) : " ";
    // The marker precedes the fake cursor so IMEs open at the cursor.
    const text =
      visible.slice(0, cursor) +
      marker +
      renderFakeCursor(at) +
      visible.slice(cursor + at.length);
    return [
      this.prompt +
        text +
        " ".repeat(Math.max(0, available - visibleWidth(text))),
    ];
  }
}
