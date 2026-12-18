// Ogma's own key bindings and editor completion against pi-tui 1.5.2's: the
// same tables, resolution, matches, suggestions and applied completions.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { piTui, recorded } from "./helpers/pi-tui-recording.ts";
const piKeys = await piTui("dist/keybindings.js");
const { CombinedAutocompleteProvider: PiProvider } = await piTui("dist/autocomplete.js");
import "../packages/tui/src/kernel.ts";
import * as ownKeys from "../packages/tui/src/input/keybindings.ts";
import { CombinedAutocompleteProvider } from "../packages/tui/src/input/autocomplete.ts";

const KEY_DATA = [
  "a", "\r", "\n", "\t", "\x1b", "\x03", "\x7f", "\x08", "\x1b[A", "\x1b[B",
  "\x1b[C", "\x1b[D", "\x1b[1;3D", "\x1b[1;5C", "\x1bb", "\x1bf", "\x01", "\x05",
  "\x0b", "\x15", "\x17", "\x19", "\x1by", "\x1bd", "\x1b[3~", "\x1b[3;3~",
  "\x04", "\x1f", "\x1a", "\x1b[5~", "\x1b[6~", "\x1b[5;5~", "\x1b[H", "\x1b[F",
  "\x1b[1;5H", "\x1b[1;5F", "\x1d", "\x1b\x1d", "\x0a", "\x1b[13;2u", "\x1b[1;6A",
  "\x1b[1;5A", "\x1b[1;5B", "\x1b[102;6u", "\x07", "\x1b[103;6u", "\x1b[97u",
];

describe("key bindings", () => {
  it("defines the same bindings", () => {
    expect(ownKeys.TUI_KEYBINDINGS).toEqual(piKeys.TUI_KEYBINDINGS);
  });

  it("resolves and matches the same", () => {
    const configs = [
      {},
      { "tui.editor.undo": ["ctrl+-", "ctrl+z", "ctrl+z"] },
      { "tui.select.up": "ctrl+p", "tui.editor.cursorUp": ["ctrl+p", "up"] },
      { "tui.altScreen.lineUp": "alt+up", "unknown.id": "a" },
      { "tui.input.submit": [], "tui.select.confirm": "enter" },
    ];
    for (const config of configs) {
      const ours = new ownKeys.KeybindingsManager(
        ownKeys.TUI_KEYBINDINGS,
        config,
      );
      const theirs = new piKeys.KeybindingsManager(
        piKeys.TUI_KEYBINDINGS,
        config as never,
      );
      expect(ours.getResolvedBindings()).toEqual(theirs.getResolvedBindings());
      expect(ours.getConflicts()).toEqual(theirs.getConflicts());
      expect(ours.getUserBindings()).toEqual(theirs.getUserBindings());
      for (const id of Object.keys(piKeys.TUI_KEYBINDINGS)) {
        expect(ours.getKeys(id)).toEqual(theirs.getKeys(id as never));
        expect(ours.getDefinition(id)).toEqual(theirs.getDefinition(id as never));
        for (const data of KEY_DATA)
          expect([id, data, ours.matches(data, id)]).toEqual([
            id,
            data,
            theirs.matches(data, id as never),
          ]);
      }
      for (const data of KEY_DATA)
        for (const [index, count] of [[0, 0], [3, 10], [9, 10], [0, 1]])
          expect(
            ownKeys.getSelectPageIndex(ours, data, index!, count!, 4),
          ).toBe(piKeys.getSelectPageIndex(theirs, data, index!, count!, 4));
      ours.setUserBindings({ "tui.editor.yank": "ctrl+v" });
      theirs.setUserBindings({ "tui.editor.yank": "ctrl+v" });
      expect(ours.getResolvedBindings()).toEqual(theirs.getResolvedBindings());
    }
  });

});

describe("completion", () => {
  // Nested, so "../" lists a directory no other test writes to.
  const outer = mkdtempSync(join(tmpdir(), "ogma-complete-"));
  const root = join(outer, "work");
  mkdirSync(root);
  writeFileSync(join(outer, "sibling.txt"), "");
  afterAll(() => rmSync(outer, { recursive: true, force: true }));
  for (const dir of ["src", "src/deep", "Docs", "app/[slug]", "with space", "中文目录", ".hidden"])
    mkdirSync(join(root, dir), { recursive: true });
  for (const file of [
    "README.md", "readme.txt", "src/index.ts", "src/Index.test.ts",
    "src/deep/x.ts", "Docs/guide.md", "app/[slug]/page.tsx", "with space/a b.txt",
    "中文目录/文件.md", ".hidden/h", ".env", "a=b.txt",
  ])
    writeFileSync(join(root, file), "");
  symlinkSync(join(root, "src"), join(root, "link-dir"));
  symlinkSync(join(root, "missing"), join(root, "broken-link"));

  const commands = [
    { name: "help", description: "Show help" },
    { name: "model", argumentHint: "<id>", description: "Pick a model",
      getArgumentCompletions: (prefix: string) =>
        ["gpt-5", "grok-4", "glm"].filter((m) => m.startsWith(prefix))
          .map((m) => ({ value: m, label: m })) },
    { name: "empty", argumentHint: "<x>", getArgumentCompletions: () => null },
    { name: "skill:review", description: "Review code" },
    { name: "skill:help-me" },
    { value: "plain", label: "Plain", description: "item form" },
  ];
  const texts = [
    "", "/", "/h", "/he", "/mod", "/model ", "/model g", "/model gr", "/empty ",
    "/review", "/skill", "/nothing", "  /help", "/plain", "look at ", "look at s",
    "src/", "src/i", "src/I", "./src/", "./src/de", "../", "./",
    "Docs/", "docs/", "(src/in", "[src/", "`src/i",
    "app/[slug]/p", "\"with sp", "\"with space/", "@src/in", "@\"with",
    "x @README", "a=b", "key=src/", "中文，src/", "中文目录/", "中文目录/文",
    "with space/", "foo", "foo bar", ".", ".h", ".hidden/", "link-dir/",
    "broken", "README", "\"src/\" and src/", "\"quoted\" \"src/", "say \"",
    "a\tsrc/", "'src/i", "x=\"src/",
  ];

  it("suggests and completes the same", { timeout: 60_000 }, async () => {
    const ours = new CombinedAutocompleteProvider(commands, root);
    const theirs = new PiProvider(commands, root);
    const signal = new AbortController().signal;
    for (const text of texts)
      for (const after of ["", "\" tail", " rest"])
        for (const force of [false, true]) {
          const lines = ["first line", text + after, "last"];
          const col = text.length;
          const a = await ours.getSuggestions(lines, 1, col, { signal, force });
          const b = await theirs.getSuggestions(lines, 1, col, { signal, force });
          if (text === "/" && force && a && b) {
            // Host root "/" varies across machines (e.g. /pkg on local Mac vs CI runner).
            expect(a.prefix).toBe(b.prefix);
            const common = new Set(["Applications/", "System/", "Users/", "bin/", "usr/"]);
            expect(a.items.filter((i: { label: string }) => common.has(i.label))).toEqual(
              b.items.filter((i: { label: string }) => common.has(i.label)),
            );
          } else {
            expect([text, after, force, a]).toEqual([text, after, force, b]);
          }
          expect(ours.shouldTriggerFileCompletion(lines, 1, col)).toBe(
            theirs.shouldTriggerFileCompletion(lines, 1, col),
          );
          for (const item of [
            ...(b?.items ?? []),
            { value: "dir/", label: "dir/" },
            { value: '"a b/"', label: "a b/" },
            { value: '@"a b.txt"', label: "a b.txt" },
          ])
            for (const prefix of [b?.prefix ?? text, text, `@${text}`, `"${text}`])
              if (prefix.length <= col)
                expect(ours.applyCompletion(lines, 1, col, item, prefix)).toEqual(
                  theirs.applyCompletion(lines, 1, col, item, prefix),
                );
        }
  });
});
