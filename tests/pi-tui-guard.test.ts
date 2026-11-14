import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TUI_KEYBINDINGS } from "../packages/tui/src/input/keybindings.ts";

/**
 * pi-tui was removed (D8). The parity tests replay what it did from
 * tests/fixtures/pi-tui, through tests/helpers/pi-tui-recording.ts, the only
 * file that may still load it (when recording, which needs it back).
 */
const recorder = join("tests", "helpers", "pi-tui-recording.ts");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|mts|mjs|js)$/.test(entry.name) ? [path] : [];
  });
}

// Module specifiers only: the layout-node symbol and the recorded tables'
// notes still name pi-tui.
const importsPiTui = (path: string) =>
  /(?:\bfrom|\bimport|\brequire|\bresolve)\s*\(?\s*["'`]@earendil-works\/pi-tui/.test(
    readFileSync(path, "utf8"),
  );

it("never loads pi-tui outside the recorder", () => {
  const offenders = ["packages", "scripts", "tests"]
    .flatMap(sources)
    .filter((path) => path !== recorder && importsPiTui(path));
  expect(offenders).toEqual([]);
});

it("is not a dependency", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  expect({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  }).not.toHaveProperty("@earendil-works/pi-tui");
});

it("still defines the keybinding IDs Ogma uses", () => {
  for (const id of [
    "tui.editor.undo",
    "tui.editor.cursorUp",
    "tui.editor.cursorDown",
    "tui.editor.historyPrevious",
    "tui.editor.historyNext",
  ])
    expect(Object.hasOwn(TUI_KEYBINDINGS, id), id).toBe(true);
});
