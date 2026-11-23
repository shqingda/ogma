import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpCommand } from "../packages/cli/src/mcp-command.ts";
import { MCPConfig } from "../packages/tools/src/mcp.ts";
import {
  loadKeybindingsFile,
  parseKeybindings,
} from "../packages/tui/src/keybindings-file.ts";
import {
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  TUI_KEYBINDINGS,
} from "../packages/tui/src/input/keybindings.ts";

const cleanup: string[] = [];
afterEach(async () => {
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
  for (const path of cleanup.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function home() {
  const path = await mkdtemp(join(tmpdir(), "ogma-user-config-"));
  cleanup.push(path);
  return path;
}

it("adds, lists and removes MCP servers and keeps the rest of config.json", async () => {
  const dir = await home();
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ sandbox: { allowRead: ["~/go/bin"] } }),
  );
  const run = (...args: string[]) => mcpCommand(["--home", dir, ...args]);
  expect(await run("list")).toContain("No MCP servers configured");
  expect(
    await run(
      "add",
      "docs",
      "--env",
      "TOKEN=secret",
      "--",
      "npx",
      "-y",
      "docs@1",
    ),
  ).toContain("Added MCP server docs");
  await expect(run("add", "docs", "--", "other")).rejects.toThrow("--force");
  await run("add", "web", "--url", "https://example.com/mcp");
  const listed = await run("list");
  expect(listed).toContain("docs · npx -y docs@1 (env: TOKEN)");
  // Values in env can be secrets and are never printed.
  expect(listed).not.toContain("secret");
  expect(listed).toContain("web · https://example.com/mcp");
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  expect(config.sandbox).toEqual({ allowRead: ["~/go/bin"] });
  expect(MCPConfig.parse(config.mcpServers)).toMatchObject({
    docs: { command: "npx", args: ["-y", "docs@1"], env: { TOKEN: "secret" } },
    web: { url: "https://example.com/mcp" },
  });
  expect(await run("remove", "docs")).toContain("Removed MCP server docs");
  await expect(run("remove", "docs")).rejects.toThrow("No MCP server named");
  for (const args of [
    ["add", "bad.name", "--", "x"],
    ["add", "x"],
    ["add", "x", "--url", "ftp://example.com"],
    ["add", "x", "--url", "https://example.com", "--", "cmd"],
    ["add", "x", "--env", "NOEQUALS", "--", "cmd"],
    ["add", "x", "stray", "--", "cmd"],
    ["frobnicate"],
  ])
    await expect(run(...args)).rejects.toThrow();
  expect(await mcpCommand(["help"])).toContain("ogma mcp add NAME");
});

it("reads user keybindings, applies valid ones and reports the rest", async () => {
  const parsed = parseKeybindings(
    JSON.stringify({
      "tui.editor.undo": ["ctrl+-", "ctrl+z"],
      "tui.altScreen.lineUp": "Shift+Up",
      "tui.editor.yank": [],
      "tui.nope": "ctrl+x",
      "tui.editor.redo": 3,
      "tui.editor.cursorUp": "two words",
    }),
  );
  expect(parsed.bindings).toEqual({
    "tui.editor.undo": ["ctrl+-", "ctrl+z"],
    "tui.altScreen.lineUp": ["shift+up"],
    "tui.editor.yank": [],
  });
  expect(parsed.problems.join("\n")).toContain("unknown binding tui.nope");
  expect(parsed.problems.join("\n")).toContain("tui.editor.cursorUp");
  expect(parseKeybindings("{").problems[0]).toContain("not valid JSON");

  const dir = await home();
  expect(await loadKeybindingsFile(dir)).toBeUndefined();
  await writeFile(
    join(dir, "keybindings.json"),
    JSON.stringify({
      "tui.editor.undo": "ctrl+z",
      "tui.editor.yank": "ctrl+z",
    }),
  );
  const notice = await loadKeybindingsFile(dir);
  expect(notice).toContain("ctrl+z is bound to");
  expect(getKeybindings().getKeys("tui.editor.undo")).toEqual(["ctrl+z"]);
  expect(getKeybindings().matches("\x1a", "tui.editor.undo")).toBe(true);
  // Bindings the file does not name keep their defaults.
  expect(getKeybindings().getKeys("tui.input.submit")).toEqual(["enter"]);
});
