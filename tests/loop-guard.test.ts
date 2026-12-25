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
import {
  REPEATED_CALL,
  REPEATED_THINKING,
  RepeatedCalls,
  RepeatedThinking,
} from "../packages/core/src/loop-guard.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const usage = { input: 0, output: 0, cost: 0 };
async function agent(
  stream: ProviderAdapter["stream"],
  look: () => string = () => "same",
) {
  const directory = await mkdtemp(join(tmpdir(), "ogma-loop-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = await SQLiteStore.open(join(directory, "sessions.sqlite"));
  cleanup.push(() => store.close());
  const session = await store.createSession(directory);
  const tools = new ToolRegistry();
  tools.register({
    name: "look",
    description: "Look",
    schema: z.object({}),
    execute: async () => ({ text: look() }),
  });
  const provider = { id: "t", model: "t", contextWindow: 100_000, stream };
  return {
    store,
    session,
    agent: new Agent({
      session,
      store,
      tools,
      provider,
      approve: async () => true,
      maxTurns: 60,
    }),
  };
}

/** Looks `times` times, then answers. */
function looking(times: number) {
  let calls = 0;
  const stream: ProviderAdapter["stream"] = async function* () {
    calls++;
    yield {
      type: "done",
      message: {
        role: "assistant",
        text: calls > times ? "done" : "",
        timestamp: 1,
        ...(calls > times
          ? {}
          : { toolCalls: [{ id: `c${calls}`, name: "look", arguments: {} }] }),
      },
      usage,
    };
  };
  return { stream, calls: () => calls };
}

it("stops a model that repeats one call, with every call answered", async () => {
  const model = looking(Infinity);
  const run = await agent(model.stream);
  await expect(run.agent.prompt("go")).rejects.toThrow(REPEATED_CALL);
  expect(model.calls()).toBe(20);
  const rows = await run.store.messages(run.session.id);
  expect(rows.filter((m) => m.role === "tool")).toHaveLength(20);
});

it("lets a model watch something that changes", async () => {
  let n = 0;
  const model = looking(40);
  const run = await agent(model.stream, () => `at ${n++}`);
  await run.agent.prompt("go");
  expect(model.calls()).toBe(41);
});

it("does not count waiting", () => {
  const calls = new RepeatedCalls();
  for (let i = 0; i < 50; i++)
    expect(calls.add("shell", {}, { text: "pending" }, 5_000)).toBe(false);
});

it("stops thinking that goes in circles", async () => {
  const passage = "Let me check the file again. Maybe the test is wrong. ";
  const run = await agent(async function* () {
    for (;;) yield { type: "thinking", text: passage };
  });
  await expect(run.agent.prompt("go")).rejects.toThrow(REPEATED_THINKING);
});

it("leaves long thinking alone, and a passage said a few times", () => {
  const long = new RepeatedThinking();
  for (let i = 0; i < 5_000; i++)
    expect(long.add(`Step ${i}: look at line ${i * 7}. `)).toBe(false);
  const page = Array.from({ length: 200 }, (_, i) => `fact ${i}`).join(", ");
  const thrice = new RepeatedThinking();
  expect(thrice.add(page) || thrice.add(page) || thrice.add(page)).toBe(false);
});

it("does not run a call whose arguments could not be read", async () => {
  let calls = 0;
  let looked = 0;
  const run = await agent(
    async function* () {
      yield {
        type: "done",
        message: {
          role: "assistant",
          text: calls++ ? "done" : "",
          timestamp: 1,
          ...(calls > 1
            ? {}
            : {
                toolCalls: [
                  {
                    id: "c",
                    name: "look",
                    arguments: {},
                    unreadable: "Unterminated string",
                  },
                ],
              }),
        },
        usage,
      };
    },
    () => `${++looked}`,
  );
  await run.agent.prompt("go");
  expect(looked).toBe(0);
  const rows = await run.store.messages(run.session.id);
  expect(rows.find((m) => m.role === "tool")).toMatchObject({
    isError: true,
    text: expect.stringContaining("cut off"),
  });
});
