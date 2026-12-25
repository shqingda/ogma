import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  Agent,
  ToolRegistry,
  type ProviderAdapter,
} from "../packages/core/src/index.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** An agent whose model asks for `names` in one reply, then is done. */
async function asking(names: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "ogma-parallel-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = await SQLiteStore.open(join(directory, "sessions.sqlite"));
  cleanup.push(() => store.close());
  const session = await store.createSession(directory);
  const tools = new ToolRegistry();
  const log: string[] = [];
  let now = 0;
  let most = 0;
  const hooks = { onStart: (_n: number) => {} };
  for (const [name, parallel] of [
    ["read", true],
    ["write", false],
  ] as const)
    tools.register({
      name,
      description: name,
      parallel,
      schema: z.object({ n: z.number() }),
      execute: async ({ n }, ctx) => {
        log.push(`+${name}${n}`);
        most = Math.max(most, ++now);
        hooks.onStart(n);
        // Later calls end first.
        await new Promise((done) => setTimeout(done, 60 - n * 5));
        now--;
        log.push(`-${name}${n}`);
        ctx.signal.throwIfAborted();
        return { text: `${name}${n}` };
      },
    });
  let asked = false;
  const provider: ProviderAdapter = {
    id: "t",
    model: "t",
    contextWindow: 100_000,
    async *stream() {
      const toolCalls = asked
        ? undefined
        : names.map((name, n) => ({ id: `c${n}`, name, arguments: { n } }));
      asked = true;
      yield {
        type: "done",
        message: { role: "assistant", text: "ok", timestamp: 1, toolCalls },
        usage: { input: 0, output: 0, cost: 0 },
      };
    },
  };
  const agent = new Agent({
    session,
    store,
    tools,
    provider,
    approve: async () => true,
  });
  const results = async () =>
    (await store.messages(session.id))
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
  return { agent, log, results, hooks, most: () => most, running: () => now };
}

it("reads together and keeps the order asked in", async () => {
  const run = await asking(Array(8).fill("read"));
  await run.agent.prompt("go");
  expect(run.most()).toBe(6);
  expect(await run.results()).toEqual(
    Array.from({ length: 8 }, (_, n) => `read${n}`),
  );
});

it("never runs anything beside a call that writes", async () => {
  const run = await asking(["read", "read", "write", "write", "read"]);
  await run.agent.prompt("go");
  expect(run.log.slice(0, 2)).toEqual(["+read0", "+read1"]);
  expect(run.log.slice(4)).toEqual([
    "+write2",
    "-write2",
    "+write3",
    "-write3",
    "+read4",
    "-read4",
  ]);
});

it("skips what has not started when the user steps in", async () => {
  const run = await asking([...Array(6).fill("read"), "write", "read"]);
  let sent: Promise<unknown> | undefined;
  run.hooks.onStart = () => {
    sent ??= Promise.resolve(run.agent.steer("wait"));
  };
  await run.agent.prompt("go");
  await sent;
  const results = await run.results();
  expect(results.slice(0, 6)).toEqual(
    Array.from({ length: 6 }, (_, n) => `read${n}`),
  );
  expect(results.slice(6).every((t) => t.startsWith("Skipped"))).toBe(true);
});

it("leaves nothing running when stopped", async () => {
  const run = await asking(Array(4).fill("read"));
  run.hooks.onStart = (n) => {
    if (n === 3) run.agent.cancel();
  };
  await expect(run.agent.prompt("go")).rejects.toBeDefined();
  expect(run.running()).toBe(0);
});
