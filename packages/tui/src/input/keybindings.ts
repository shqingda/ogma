// The editor, input, list and full-screen key bindings, with user overrides.
// Same ids, default keys and resolution as pi-tui 1.5.2 (MIT, Copyright (c)
// 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE), from which it is ported;
// tests/tui-input-parity.test.ts compares the two. kernel.ts hands this
// manager to pi-tui as well, so its alternate screen sees the same bindings.
import { matchesKey } from "../kernel.ts";

export interface KeybindingDefinition {
  defaultKeys: string | string[];
  description: string;
}

const binding = (
  defaultKeys: string | string[],
  description: string,
): KeybindingDefinition => ({ defaultKeys, description });

export const TUI_KEYBINDINGS = {
  "tui.editor.cursorUp": binding("up", "Move cursor up"),
  "tui.editor.cursorDown": binding("down", "Move cursor down"),
  "tui.editor.historyPrevious": binding(
    [],
    "Select previous prompt history entry",
  ),
  "tui.editor.historyNext": binding([], "Select next prompt history entry"),
  "tui.editor.cursorLeft": binding(["left", "ctrl+b"], "Move cursor left"),
  "tui.editor.cursorRight": binding(["right", "ctrl+f"], "Move cursor right"),
  "tui.editor.cursorWordLeft": binding(
    ["alt+left", "ctrl+left", "alt+b"],
    "Move cursor word left",
  ),
  "tui.editor.cursorWordRight": binding(
    ["alt+right", "ctrl+right", "alt+f"],
    "Move cursor word right",
  ),
  "tui.editor.cursorLineStart": binding(["home", "ctrl+a"], "Move to line start"),
  "tui.editor.cursorLineEnd": binding(["end", "ctrl+e"], "Move to line end"),
  "tui.editor.jumpForward": binding("ctrl+]", "Jump forward to character"),
  "tui.editor.jumpBackward": binding("ctrl+alt+]", "Jump backward to character"),
  "tui.editor.pageUp": binding(["pageUp", "ctrl+pageUp"], "Page up"),
  "tui.editor.pageDown": binding(["pageDown", "ctrl+pageDown"], "Page down"),
  "tui.editor.deleteCharBackward": binding(
    "backspace",
    "Delete character backward",
  ),
  "tui.editor.deleteCharForward": binding(
    ["delete", "ctrl+d"],
    "Delete character forward",
  ),
  "tui.editor.deleteWordBackward": binding(
    ["ctrl+w", "alt+backspace"],
    "Delete word backward",
  ),
  "tui.editor.deleteWordForward": binding(
    ["alt+d", "alt+delete"],
    "Delete word forward",
  ),
  "tui.editor.deleteToLineStart": binding("ctrl+u", "Delete to line start"),
  "tui.editor.deleteToLineEnd": binding("ctrl+k", "Delete to line end"),
  "tui.editor.yank": binding("ctrl+y", "Yank"),
  "tui.editor.yankPop": binding("alt+y", "Yank pop"),
  "tui.editor.undo": binding("ctrl+-", "Undo"),
  "tui.input.newLine": binding(["shift+enter", "ctrl+j"], "Insert newline"),
  "tui.input.submit": binding("enter", "Submit input"),
  "tui.input.tab": binding("tab", "Tab / autocomplete"),
  "tui.input.copy": binding("ctrl+c", "Copy selection"),
  "tui.select.up": binding("up", "Move selection up"),
  "tui.select.down": binding("down", "Move selection down"),
  "tui.select.pageUp": binding("pageUp", "Selection page up"),
  "tui.select.pageDown": binding("pageDown", "Selection page down"),
  "tui.select.confirm": binding("enter", "Confirm selection"),
  "tui.select.cancel": binding(["escape", "ctrl+c"], "Cancel selection"),
  // These shadow the unmodified editor bindings on the alternate screen.
  "tui.altScreen.pageUp": binding("pageUp", "Scroll viewport up one page"),
  "tui.altScreen.pageDown": binding("pageDown", "Scroll viewport down one page"),
  "tui.altScreen.halfPageUp": binding([], "Scroll viewport up half a page"),
  "tui.altScreen.halfPageDown": binding([], "Scroll viewport down half a page"),
  "tui.altScreen.lineUp": binding([], "Scroll viewport up one line"),
  "tui.altScreen.lineDown": binding([], "Scroll viewport down one line"),
  "tui.altScreen.previousPrompt": binding(
    ["ctrl+shift+up", "ctrl+up"],
    "Jump to previous semantic prompt",
  ),
  "tui.altScreen.nextPrompt": binding(
    ["ctrl+shift+down", "ctrl+down"],
    "Jump to next semantic prompt",
  ),
  "tui.altScreen.search": binding(
    "ctrl+shift+f",
    "Search the primary scroll view",
  ),
  "tui.altScreen.searchNext": binding(
    ["enter", "ctrl+g"],
    "Select the next search match",
  ),
  "tui.altScreen.searchPrevious": binding(
    ["shift+enter", "ctrl+shift+g"],
    "Select the previous search match",
  ),
  "tui.altScreen.searchClose": binding("escape", "Close transcript search"),
  "tui.altScreen.top": binding("ctrl+home", "Scroll viewport to top"),
  "tui.altScreen.bottom": binding("ctrl+end", "Scroll viewport to bottom"),
} satisfies Record<string, KeybindingDefinition>;

export type Keybinding = keyof typeof TUI_KEYBINDINGS;
export type KeybindingsConfig = Partial<Record<string, string | string[]>>;

/** The keys in order, each once. */
function normalizeKeys(keys: string | string[] | undefined): string[] {
  if (keys === undefined) return [];
  return [...new Set(Array.isArray(keys) ? keys : [keys])];
}

export class KeybindingsManager {
  private keysById = new Map<string, string[]>();
  private conflicts: { key: string; keybindings: string[] }[] = [];

  constructor(
    private readonly definitions: Record<string, KeybindingDefinition>,
    private userBindings: KeybindingsConfig = {},
  ) {
    this.rebuild();
  }

  private rebuild(): void {
    this.keysById.clear();
    // A key two user bindings claim is a conflict; both keep it.
    const claims = new Map<string, Set<string>>();
    for (const [id, keys] of Object.entries(this.userBindings)) {
      if (!(id in this.definitions)) continue;
      for (const key of normalizeKeys(keys)) {
        const claimants = claims.get(key) ?? new Set<string>();
        claimants.add(id);
        claims.set(key, claimants);
      }
    }
    this.conflicts = [];
    for (const [key, ids] of claims)
      if (ids.size > 1) this.conflicts.push({ key, keybindings: [...ids] });
    for (const [id, definition] of Object.entries(this.definitions)) {
      const user = this.userBindings[id];
      this.keysById.set(
        id,
        normalizeKeys(user === undefined ? definition.defaultKeys : user),
      );
    }
  }

  matches(data: string, keybinding: string): boolean {
    for (const key of this.keysById.get(keybinding) ?? [])
      if (matchesKey(data, key as never)) return true;
    return false;
  }

  getKeys(keybinding: string): string[] {
    return [...(this.keysById.get(keybinding) ?? [])];
  }

  getDefinition(keybinding: string): KeybindingDefinition | undefined {
    return this.definitions[keybinding];
  }

  getConflicts(): { key: string; keybindings: string[] }[] {
    return this.conflicts.map((conflict) => ({
      ...conflict,
      keybindings: [...conflict.keybindings],
    }));
  }

  setUserBindings(userBindings: KeybindingsConfig): void {
    this.userBindings = userBindings;
    this.rebuild();
  }

  getUserBindings(): KeybindingsConfig {
    return { ...this.userBindings };
  }

  getResolvedBindings(): Record<string, string | string[]> {
    const resolved: Record<string, string | string[]> = {};
    for (const id of Object.keys(this.definitions)) {
      const keys = this.keysById.get(id) ?? [];
      resolved[id] = keys.length === 1 ? keys[0]! : [...keys];
    }
    return resolved;
  }
}

let globalKeybindings: KeybindingsManager | null = null;

export function setKeybindings(keybindings: KeybindingsManager): void {
  globalKeybindings = keybindings;
}

export function getKeybindings(): KeybindingsManager {
  return (globalKeybindings ??= new KeybindingsManager(TUI_KEYBINDINGS));
}

/**
 * The selection after a page key, moved by `pageSize` and clamped to the
 * list; undefined for other keys, and 0 on an empty list, so callers still
 * check that the list has items.
 */
export function getSelectPageIndex(
  keybindings: KeybindingsManager,
  data: string,
  selectedIndex: number,
  itemCount: number,
  pageSize: number,
): number | undefined {
  const direction = keybindings.matches(data, "tui.select.pageUp")
    ? -1
    : keybindings.matches(data, "tui.select.pageDown")
      ? 1
      : 0;
  if (direction === 0) return undefined;
  return Math.max(
    0,
    Math.min(itemCount - 1, selectedIndex + direction * pageSize),
  );
}
