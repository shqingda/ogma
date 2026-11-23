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
  for (const name of [
    "help",
    "model",
    "sessions",
    "settings",
    "skill:review",
    "worktree",
    "fork",
    "export",
    "search",
    "resources",
    "market",
  ])
    expect(bare).toContain(name);
  for (const name of [
    "thinking",
    "resume",
    "rename",
    "paste-image",
    "older",
    "questions",
    "storage",
    "tools",
  ])
    expect(bare).not.toContain(name);
  // Leading spaces still count as a bare slash.
  expect(await names("  /")).toEqual(bare);
  expect(await names("/th")).toContain("thinking");
  expect(await names("/resu")).toContain("resume");
  // Scrolling pages history; /older, /newer and /latest stay typed aliases only.
  expect(await names("/old")).not.toContain("older");
  expect(await names("/lat")).not.toContain("latest");
  expect(await names("/to")).toContain("tools");
  expect(await names("/sto")).toContain("storage");
  // /steer and /questions stay dispatchable via /help, but do not appear in completion.
  expect(bare).not.toContain("steer");
  expect(await names("/st")).not.toContain("steer");
  expect(await names("/qu")).not.toContain("questions");
  // Commands with fixed options complete their argument values.
  expect(await names("/thinking ")).toEqual([
    "auto",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "default",
  ]);
  expect(await names("/thinking hi")).toEqual(["high", "xhigh"]);
  expect(await names("/permissions ")).toEqual(["ask", "auto", "full"]);
  expect(await names("/speed ")).toEqual([
    "auto",
    "priority",
    "flex",
    "default",
  ]);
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
    // Commands with fixed options open their option list right after Tab completion.
    view.editor.setText("");
    view.editor.handleInput("/per");
    await vi.waitFor(() => expect(screen()).toContain("permissions"));
    view.editor.handleInput("\t");
    expect(view.editor.getText()).toBe("/permissions ");
    await vi.waitFor(() => {
      const rendered = screen();
      expect(rendered).toContain("ask");
      expect(rendered).toContain("auto");
      expect(rendered).toContain("full");
    });
    expect(onCommand).not.toHaveBeenCalled();
    // Typing "/thinking " directly also pops up thinking level options.
    view.editor.setText("");
    view.editor.handleInput("/thinking ");
    await vi.waitFor(() => {
      const rendered = screen();
      expect(rendered).toContain("auto");
      expect(rendered).toContain("off");
      expect(rendered).toContain("low");
      expect(rendered).toContain("medium");
      expect(rendered).toContain("(1/9)");
    });
  } finally {
    view.dispose();
  }
});
