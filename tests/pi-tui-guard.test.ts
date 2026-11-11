import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as piTui from "@earendil-works/pi-tui/dist/tui.js";
import { TUI_KEYBINDINGS } from "@earendil-works/pi-tui/dist/keybindings.js";
import {
  Editor,
  FAKE_CURSOR_START,
  FAKE_CURSOR_END,
} from "../packages/tui/src/primitives.ts";
import { editorTheme } from "../packages/tui/src/theme.ts";

/** Guards against pi-tui upgrades silently breaking what Hikaro relies on. */

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

it("imports pi-tui only through primitives.ts", () => {
  const offenders = sources("packages").filter(
    (path) =>
      path !== join("packages", "tui", "src", "primitives.ts") &&
      readFileSync(path, "utf8").includes("@earendil-works/pi-tui"),
  );
  expect(offenders).toEqual([]);
});

it("keeps the copied fake-cursor markers equal to pi-tui's", () => {
  expect(FAKE_CURSOR_START).toBe(piTui.FAKE_CURSOR_START);
  expect(FAKE_CURSOR_END).toBe(piTui.FAKE_CURSOR_END);
});

it("still exposes the private Editor segmenter ActivityEditor wraps", () => {
  const tui = { requestRender() {}, terminal: { rows: 24, columns: 80 } };
  const editor = new Editor(tui as any, editorTheme);
  expect(typeof (editor as any).segment).toBe("function");
});

it("still defines the keybinding IDs Hikaro uses", () => {
  for (const id of [
    "tui.editor.undo",
    "tui.editor.cursorUp",
    "tui.editor.cursorDown",
    "tui.editor.historyPrevious",
    "tui.editor.historyNext",
  ])
    expect(Object.hasOwn(TUI_KEYBINDINGS, id), id).toBe(true);
});
