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

it("does not stop a run at a price its subscription does not charge", async () => {
  const run = async (subscription: boolean) => {
    const store = await SQLiteStore.open(":memory:");
    let calls = 0;
    const tools = new ToolRegistry();
    const agent = new Agent({
      session: await store.createSession(process.cwd()),
      store,
      steeringStore: store,
      tools,
      approve: async () => false,
      budget: {
        usage: { input: 0, output: 0, cost: 0 },
        maxCost: 1,
        modelCallsLeft: 10,
        perRun: { modelCalls: 10, cost: 1 },
      },
      provider: {
        id: "test",
        model: "test",
        contextWindow: 20000,
        async *stream() {
          calls++;
          yield {
            type: "done" as const,
            message: {
              role: "assistant" as const,
              text: "",
              timestamp: 1,
              ...(calls < 4
                ? {
                    toolCalls: [
                      { id: `c${calls}`, name: "missing", arguments: {} },
                    ],
                  }
                : { text: "done" }),
            },
            usage: { input: 1, output: 1, cost: 1 },
            ...(subscription ? { subscription: true } : {}),
          };
        },
      },
    });
    try {
      const error = await agent.prompt("go on").then(
        () => "",
        (e: Error) => e.message,
      );
      return { calls, error, cost: agent.usage.cost };
    } finally {
      await store.close();
    }
  };
  expect(await run(true)).toEqual({ calls: 4, error: "", cost: 4 });
  const paid = await run(false);
  expect(paid.calls).toBe(1);
  expect(paid.error).toContain("cost budget");
});
