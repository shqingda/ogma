import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  PluginHost,
  ToolRegistry,
  type ProviderAdapter,
  type ToolDefinition,
} from "../packages/core/src/index.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import {
  CodemodeConfig,
  codemodeDescription,
  codemodePlugin,
  schemaType,
} from "../packages/tools/src/codemode.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(
  provider: ProviderAdapter = reply(),
  limits: Parameters<typeof codemodePlugin>[0] = {},
) {
  const store = await SQLiteStore.open(":memory:");
  const cwd = await mkdtemp(join(tmpdir(), "ogma-codemode-"));
  cleanups.push(async () => {
    await store.close?.();
    await rm(cwd, { recursive: true, force: true });
  });
  const session = await store.createSession(cwd);
  const tools = new ToolRegistry();
  tools.register({
    name: "echo",
    description: "echo",
    schema: z.object({ value: z.number(), note: z.string().optional() }),
    async execute({ value }) {
      return { text: String(value) };
    },
  });
  tools.register({
    name: "explode",
    description: "always throws",
    schema: z.object({}),
    async execute() {
      throw Error("disk on fire");
    },
  });
  await new PluginHost(tools).load(codemodePlugin(limits));
  const agent = new Agent({
    session,
    store,
    provider,
    tools,
    approve: async () => false,
    outputDirectory: cwd,
  });
  const run = (code: string) =>
    agent.invoke("codemode", { code }, new AbortController().signal);
  return { agent, run, cwd };
}

function reply(seen?: ToolDefinition[][]): ProviderAdapter {
  return {
    id: "test",
    model: "test",
    contextWindow: 10000,
    async *stream({ tools }) {
      seen?.push(tools);
      yield {
        type: "done",
        message: { role: "assistant", text: "ok", timestamp: 1 },
        usage: { input: 1, output: 1, cost: 0 },
      };
    },
  };
}

describe("codemode signatures", () => {
  it("types JSON Schemas compactly", () => {
    expect(
      schemaType(
        z.toJSONSchema(
          z.object({
            path: z.string(),
            limit: z.number().int().optional(),
            offset: z.number().default(1),
            mode: z.enum(["a", "b"]),
            tags: z.array(z.union([z.string(), z.number()])),
            "odd-key": z.boolean(),
            deep: z.object({ a: z.object({ b: z.object({ c: z.string() }) }) }),
          }),
        ),
      ),
    ).toBe(
      '{ path: string; limit?: number; offset?: number; mode: "a" | "b"; tags: (string | number)[]; "odd-key": boolean; deep: { a: { b: object } } }',
    );
    expect(schemaType(undefined)).toBe("unknown");
  });

  it("describes the tools each request carries, never itself", async () => {
    const seen: ToolDefinition[][] = [];
    const { agent } = await fixture(reply(seen));
    await agent.prompt("go");
    const codemode = seen[0]!.find((tool) => tool.name === "codemode")!;
    expect(codemode.description).toContain(
      "  echo(args: { value: number; note?: string }): R;",
    );
    expect(codemode.description).toContain("explode(args: object): R;");
    expect(codemode.description).not.toContain("codemode(args");
    expect(codemodeDescription([])).not.toContain("declare const tools");
  });
});

describe("codemode errors", () => {
  it("reports script errors at the script's own line", async () => {
    const { run } = await fixture();
    const thrown = await run("const a = 1;\nnull.x;");
    expect(thrown.isError).toBe(true);
    expect(thrown.text).toContain(
      "TypeError: cannot read property 'x' of null (line 2:5)",
    );
    const syntax = await run("const x = ;");
    expect(syntax.text).toMatch(/SyntaxError: .* \(line 1:\d+\)/);
    expect(syntax.text).not.toContain('"stack"');
  });

  it("names the tool and its arguments when a call fails", async () => {
    const { run } = await fixture();
    // Unknown keys are dropped by the schema; the label shows what the script sent.
    const ignored = await run("await tools.explode({ why: 'x'.repeat(500) });");
    expect(ignored.text).toContain("(No printed output)");
    expect(ignored.text).toContain("1 tool call failed:");
    expect(ignored.text).toContain('explode({"why":"xxx');
    expect(ignored.text).toContain("…) failed: disk on fire");
    const checked = await run(
      "const r = await tools.explode({}); print(r.isError, r.text);",
    );
    expect(checked.text).toContain("true explode({}) failed: disk on fire");
    const invalid = await run(
      "const r = await tools.echo({ value: 'seven' }); print(r.isError, r.text);",
    );
    expect(invalid.isError).not.toBe(true);
    expect(invalid.text).toMatch(
      /^true echo\(\{.*seven.*\}\) failed: Invalid arguments/,
    );
    expect(invalid.text).toContain("1 tool call failed:");
  });
});

describe("codemode output and limits", () => {
  it("keeps long output in an artifact and returns its head", async () => {
    const { run, cwd } = await fixture(reply(), { outputChars: 1000 });
    const result = await run(
      "for (let i = 0; i < 500; i++) print('line ' + i);",
    );
    expect(result.isError).not.toBe(true);
    expect(result.text.startsWith("line 0\nline 1\n")).toBe(true);
    const artifact = (result.data as { artifact: string }).artifact;
    expect(artifact.startsWith(cwd)).toBe(true);
    expect(result.text).toContain(`complete output: ${artifact}`);
    const saved = await readFile(artifact, "utf8");
    expect(saved.split("\n")).toHaveLength(500);
    expect(saved.endsWith("line 499")).toBe(true);
  });

  it("drops prints past the cap instead of failing the script", async () => {
    const { run } = await fixture(reply(), { outputCapBytes: 100 });
    const result = await run(
      "for (let i = 0; i < 100; i++) print('0123456789'); const r = await tools.echo({ value: 3 }); print(r.text);",
    );
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("Printing stopped at 0 KB");
    expect(result.text).not.toContain("\n3\n");
  });

  it("applies configured concurrency and argument limits", async () => {
    const { run } = await fixture(reply(), {
      concurrency: 2,
      argumentBytes: 50,
    });
    const busy = await run(
      "await Promise.all([1, 2, 3].map((value) => tools.echo({ value })));",
    );
    expect(busy.text).toContain("At most 2 tool calls can run at once");
    const big = await run(
      "await tools.echo({ value: 1, note: 'x'.repeat(80) });",
    );
    expect(big.text).toContain("echo arguments exceed 50 bytes");
  });
});

it("says how to raise the timeout when a script runs out of time", async () => {
  const { run } = await fixture(reply(), { timeoutMs: 300 });
  const looping = await run("while (true) {}");
  expect(looping.isError).toBe(true);
  expect(looping.text).toContain(
    "Codemode timed out after 0.3 s; split the work, or raise codemode.timeoutMs",
  );
});

it("validates codemode settings from config.json", () => {
  expect(CodemodeConfig.parse({ timeoutMs: 300000 })).toEqual({
    timeoutMs: 300000,
  });
  expect(() => CodemodeConfig.parse({ concurrency: 0 })).toThrow();
  expect(() => CodemodeConfig.parse({ outputChars: 100000 })).toThrow();
  expect(() => CodemodeConfig.parse({ timeout: 5 })).toThrow();
});

it("leaves Ogma's codemode out when the provider runs its own", async () => {
  for (const [codemode, offered] of [
    ["native", false],
    ["none", false],
    ["local", true],
    [undefined, true],
  ] as const) {
    const seen: ToolDefinition[][] = [];
    const { agent } = await fixture({ ...reply(seen), codemode });
    await agent.prompt("go");
    expect(
      seen[0]!.some((tool) => tool.name === "codemode"),
      String(codemode),
    ).toBe(offered);
    expect(seen[0]!.some((tool) => tool.name === "echo")).toBe(true);
  }
});
