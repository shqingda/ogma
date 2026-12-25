// Finding tools by words, and shortening long output around its middle.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { truncatedResult } from "../packages/core/src/history-rules.ts";
import { ToolRegistry } from "../packages/core/src/tool-registry.ts";
import { toolSearchTool } from "../packages/runtime/src/tool-search.ts";
import { runProcess } from "../packages/tools/src/process.ts";

function registry() {
  const tools = new ToolRegistry();
  for (const [name, description] of [
    ["github_list_pulls", "List pull requests"],
    ["github_add_comment", "Comment on an issue; can also create a review"],
    ["github_create_issue", "Open a ticket in a repository"],
  ])
    tools.register({
      name: name!,
      description: description!,
      deferred: true,
      schema: z.object({}),
      execute: async () => ({ text: "" }),
    });
  return tools;
}
const names = (query: string) =>
  registry()
    .search(query)
    .map((t) => t.name);

it("finds tools by words in any order, the best first", () => {
  expect(names("create issue")).toEqual([
    "github_create_issue",
    "github_add_comment",
  ]);
  expect(names("Create a GitHub issue")[0]).toBe("github_create_issue");
  expect(names("issue tracker create")[0]).toBe("github_create_issue");
  expect(names("ticket")).toEqual(["github_create_issue"]);
  expect(names("weather")).toEqual([]);
  expect(names("")).toHaveLength(3);
});

it("names what there is when nothing matches", async () => {
  const search = toolSearchTool(registry(), (name) => !name.includes("pulls"));
  const result = await search.execute({ query: "weather" }, {} as never);
  expect(result.data).toEqual([]);
  expect(result.text).toContain("github_create_issue");
  expect(result.text).not.toContain("github_list_pulls");
});

it("keeps the start and the end of long command output", async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), "ogma-output-"));
  try {
    const script =
      'console.log("FIRST");for(let i=0;i<9000;i++)console.log("line "+i);console.log("REAL ERROR")';
    const run = (keepEnd: boolean) =>
      runProcess(
        process.execPath,
        ["-e", script],
        {
          cwd: outputDirectory,
          signal: new AbortController().signal,
          outputDirectory,
        },
        { limit: 10_000, keepEnd },
      );
    const both = await run(true);
    expect(both.text.startsWith("FIRST\nline 0\n")).toBe(true);
    expect(both.text).toContain("line 8999\nREAL ERROR\n");
    expect(both.text.length).toBeLessThanOrEqual(10_000);
    const log = await readFile(
      (both.data as { artifact: string }).artifact,
      "utf8",
    );
    const omitted = Number(
      /\[… (\d+) characters omitted …\]/.exec(both.text)![1],
    );
    const [head, rest] = both.text.split(/\n\[… \d+ characters omitted …\]\n/);
    const tail = rest!.split("\n[Output truncated")[0]!;
    expect(head!.length + tail.length + omitted).toBe(log.length);
    expect(log.startsWith(head!) && log.endsWith(tail)).toBe(true);
    // Callers that parse the output still get an unbroken start.
    expect((await run(false)).text).not.toContain("omitted");
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});

it("shortens any large result around its middle", () => {
  const { text } = truncatedResult(
    { text: "START" + "😀".repeat(40_000) + "END" },
    undefined,
  );
  expect(text.startsWith("START")).toBe(true);
  expect(text).toContain("END\n[Output truncated]");
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
});
