import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fileDiff,
  gitPatch,
  gitQuote,
} from "../packages/cli/src/acp-v2-diff.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

it("quotes paths the way Git does", () => {
  expect(gitQuote("/a/plain.txt")).toBe("/a/plain.txt");
  expect(gitQuote("/a/sp ace.txt")).toBe("/a/sp ace.txt");
  expect(gitQuote('/a/q"t.txt')).toBe('"/a/q\\"t.txt"');
  expect(gitQuote("/a/ü.txt")).toBe('"/a/\\303\\274.txt"');
  expect(gitQuote("/a/tab\t.txt")).toBe('"/a/tab\\t.txt"');
});

it("writes patches that git applies, with absolute paths", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-patch-")));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const cases: Array<[string, string | undefined, string | undefined]> = [
    ["changed.txt", "a\nb\nc\n", "a\nB\nc\n"],
    ["sp ace.txt", "one\n", "two\n"],
    ['q"t.txt', "x\n", "y"],
    ["new.txt", undefined, "fresh\nno-eol"],
    ["gone.txt", "bye\n", undefined],
  ];
  for (const [name, before] of cases)
    if (before !== undefined) await writeFile(join(root, name), before);
  for (const [name, before, after] of cases) {
    const path = join(root, name);
    const patch = gitPatch(path, before, after);
    expect(patch).toMatch(/^diff --git /);
    expect(patch.endsWith("\n")).toBe(true);
    // Absolute paths with no a/ b/ prefix: apply from / with -p0.
    execFileSync(
      "git",
      ["apply", "-p0", "--unsafe-paths", "--directory=/", "--check", "-"],
      {
        cwd: "/",
        input: patch
          .replaceAll(`${root}/`, `${root.slice(1)}/`)
          .replaceAll(` /${root.slice(1)}`, ` ${root.slice(1)}`),
      },
    );
  }
  expect(fileDiff(join(root, "gone.txt"), "bye\n", undefined)).toMatchObject({
    changes: [{ operation: "delete" }],
  });
  expect(() => gitPatch("relative.txt", "a", "b")).toThrow(/absolute/);
});
