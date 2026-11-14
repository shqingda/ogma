import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TUI_KEYBINDINGS } from "@earendil-works/pi-tui/dist/keybindings.js";

/** Guards Ogma's independence from pi-tui and the vendored editor's provenance. */

const vendor = join("packages", "tui", "src", "vendor", "pi-tui");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

it("runs without pi-tui: no package source imports it", () => {
  // Since D7 the kernel is Ogma's own; pi-tui stays only for the parity
  // tests and benchmarks until D8 removes it.
  const offenders = sources("packages").filter((path) =>
    // Module specifiers only: the layout-node symbol shares pi-tui's name.
    /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']@earendil-works\/pi-tui/.test(readFileSync(path, "utf8")),
  );
  expect(offenders).toEqual([]);
});

it("vendors the editor from the installed pi-tui version", () => {
  const installed = JSON.parse(
    readFileSync("node_modules/@earendil-works/pi-tui/package.json", "utf8"),
  ).version;
  const recorded = /Upstream version: \*\*([^*]+)\*\*/.exec(
    readFileSync(join(vendor, "README.md"), "utf8"),
  )?.[1];
  // On failure, follow "Upgrading pi-tui" in the vendor README.
  expect(recorded).toBe(installed);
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
