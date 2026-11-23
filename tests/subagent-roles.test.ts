import { afterEach, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";
import type { ProviderAdapter } from "../packages/core/src/types.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** A local fixture provider that records what each child request carried. */
function recorder() {
  const calls: Array<{ model: string; system: string; tools: string[] }> = [];
  const adapter = (model: string): ProviderAdapter => ({
    id: "fixture",
    model,
    contextWindow: 32000,
    async *stream(input) {
      calls.push({
        model,
        system: input.system,
        tools: input.tools.map((t) => t.name),
      });
      yield {
        type: "done",
        message: { role: "assistant", text: "child done", timestamp: 1 },
        usage: { input: 1, output: 1, cost: 0 },
      };
    },
  });
  return { calls, adapter };
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-roles-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(join(home, "agents"), { recursive: true });
  await mkdir(join(cwd, ".ogma", "agents"), { recursive: true });
  const runtime = await Runtime.open({
    home,
    cwd,
    demo: true,
    approve: async () => false,
  });
  cleanup.unshift(() => runtime.close());
  const { calls, adapter } = recorder();
  await runtime.plugins.load({
    id: "fixture-provider",
    apiVersion: 1,
    setup(host) {
      host.registerProvider("fixture", async () => adapter("m1"));
    },
  });
  const agent = await runtime.agent(await runtime.session());
  const delegate = (args: Record<string, unknown>) =>
    agent.invoke("subagent", args, AbortSignal.timeout(15000));
  return { home, cwd, calls, delegate };
}

it("runs a child with the role's instructions, model and tool limit", async () => {
  const { home, cwd, calls, delegate } = await setup();
  await writeFile(
    join(home, "agents", "reviewer.md"),
    "---\ndescription: Reviews code\nmodel: fixture/m1\ntools: read_file, search\n---\nOnly read. Report bugs with file:line.",
  );
  // The project's definition replaces the user's.
  await writeFile(
    join(cwd, ".ogma", "agents", "reviewer.md"),
    "---\nmodel: fixture/m1\ntools: read_file, search, list_files\n---\nProject reviewer: report bugs with file:line.",
  );
  const result = await delegate({ task: "Review a.ts", role: "reviewer" });
  expect(result.isError).toBeFalsy();
  expect(result.text).toBe("child done");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.system).toContain('the "reviewer" subagent');
  expect(calls[0]!.system).toContain("Project reviewer");
  expect(calls[0]!.tools.sort()).toEqual(["list_files", "read_file", "search"]);

  // A call may narrow the role's tools, never widen them.
  await delegate({ task: "Again", role: "reviewer", tools: ["read_file"] });
  expect(calls[1]!.tools).toEqual(["read_file"]);
  const wider = await delegate({
    task: "Again",
    role: "reviewer",
    tools: ["read_file", "write_file"],
  });
  expect(wider.isError).toBe(true);
  expect(wider.text).toContain("does not allow: write_file");
  expect(calls).toHaveLength(2);
});

it("chooses a model and tools without a role, and rejects unknown names before starting", async () => {
  const { calls, delegate } = await setup();
  const plain = await delegate({
    task: "List files",
    model: "fixture/m1",
    tools: ["list_files"],
  });
  expect(plain.text).toBe("child done");
  expect(calls[0]!.tools).toEqual(["list_files"]);
  expect(calls[0]!.system).not.toContain("ROLE:");
  for (const [args, message] of [
    [{ task: "x", role: "nobody" }, "No roles are defined"],
    [{ task: "x", tools: ["no_such_tool"] }, "Unknown tools: no_such_tool"],
    [{ task: "x", model: "not a model" }, "provider/model"],
  ] as const) {
    const result = await delegate(args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
  }
  expect(calls).toHaveLength(1);
});
