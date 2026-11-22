import { expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { TuiAltScreen, type Terminal } from "../packages/tui/src/kernel.ts";
import { FileAutocompleteProvider } from "../packages/tui/src/file-autocomplete.ts";
import { OgmaView } from "../packages/tui/src/index.ts";
import {
  commandCompletions,
  commandHelp,
} from "../packages/tui/src/commands.ts";

it("shows one command and uses the overriding definition for argument completion", async () => {
  const override = vi.fn(async () => [{ value: "control", label: "Control" }]);
  const provider = new FileAutocompleteProvider(
    [
      { name: "permissions", description: "Workspace approval policy" },
      { value: "help", label: "Show help" },
      {
        name: "permissions",
        description: "Open permissions",
        getArgumentCompletions: override,
      },
      { name: "help", description: "Show commands" },
    ],
    process.cwd(),
  );
  const options = { signal: new AbortController().signal };
  const result = await provider.getSuggestions(["/per"], 0, 4, options);
  expect(result?.items).toEqual([
    {
      value: "permissions",
      label: "permissions",
      description: "Open permissions",
    },
  ]);
  expect(
    (await provider.getSuggestions(["/help"], 0, 5, options))?.items,
  ).toHaveLength(1);
  expect(
    (await provider.getSuggestions(["/permissions c"], 0, 14, options))?.items,
  ).toEqual([{ value: "control", label: "Control" }]);
  expect(override).toHaveBeenCalledWith("c");
});

it("lists everyday commands on a bare slash and low-frequency ones once a prefix is typed", async () => {
  const provider = new FileAutocompleteProvider(
    [
      ...commandCompletions("native"),
      { name: "skill:review", description: "Review a change" },
    ],
    process.cwd(),
  );
  const options = { signal: new AbortController().signal };
  const names = async (text: string) =>
    (await provider.getSuggestions([text], 0, text.length, options))?.items.map(
      (item) => item.value,
    ) ?? [];
  const bare = await names("/");
  for (const name of ["help", "model", "sessions", "settings", "skill:review"])
    expect(bare).toContain(name);
  for (const name of ["thinking", "resume", "rename", "paste-image", "older"])
    expect(bare).not.toContain(name);
  // Leading spaces still count as a bare slash.
  expect(await names("  /")).toEqual(bare);
  expect(await names("/th")).toContain("thinking");
  expect(await names("/resu")).toContain("resume");
  expect(await names("/old")).toContain("older");
  // /help still lists every low-frequency command.
  const help = commandHelp("native");
  for (const { name, typedOnly } of commandCompletions("native"))
    if (typedOnly) expect(help).toContain(`/${name}`);
});

it("uses the registered permissions command in attached views and keeps completion from submitting", async () => {
  const terminal: Terminal = {
    rows: 30,
    columns: 100,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiAltScreen(terminal);
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const onCommand = vi.fn(async () => {});
  const view = new OgmaView(tui, {
    cwd: process.cwd(),
    model: "shared host",
    onPrompt: async () => {},
    onCommand,
    onExit: () => {},
    commandMode: "attached",
    // A duplicate extra never replaces the registry entry.
    commands: [{ name: "permissions", description: "Open permissions" }],
  });
  tui.setFocus(view.editor);
  const screen = () =>
    stripVTControlCharacters(view.editor.render(100).join("\n"));
  try {
    view.editor.handleInput("/per");
    await vi.waitFor(() =>
      expect(screen()).toContain("Workspace approval policy"),
    );
    expect(screen()).not.toContain("Open permissions");
    view.editor.handleInput("\t");
    expect(view.editor.getText()).toBe("/permissions ");
    expect(onCommand).not.toHaveBeenCalled();
  } finally {
    view.dispose();
  }
});
