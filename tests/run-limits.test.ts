import { expect, it } from "vitest";
import { Agent, ToolRegistry } from "../packages/core/src/index.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";

it("counts the limits anew for each prompt, so a long session can go on", async () => {
  const store = await SQLiteStore.open(":memory:");
  let calls = 0;
  const agent = new Agent({
    session: await store.createSession(process.cwd()),
    store,
    steeringStore: store,
    tools: new ToolRegistry(),
    approve: async () => false,
    budget: {
      usage: { input: 0, output: 0, cost: 0 },
      maxCost: 1,
      modelCallsLeft: 1,
      perRun: { modelCalls: 1, cost: 1 },
    },
    provider: {
      id: "test",
      model: "test",
      contextWindow: 20000,
      async *stream() {
        calls++;
        yield {
          type: "done" as const,
          message: { role: "assistant" as const, text: "done", timestamp: 1 },
          usage: { input: 1, output: 1, cost: 1 },
        };
      },
    },
  });
  try {
    for (let i = 0; i < 3; i++) await agent.prompt("go on");
    expect(calls).toBe(3);
    expect(agent.usage.cost).toBe(3);
  } finally {
    await store.close();
  }
});
