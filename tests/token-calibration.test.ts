import { afterEach, expect, it } from "vitest";
import {
  calibrateTokens,
  fitContext,
  resetTokenScales,
  tokenScale,
} from "../packages/core/src/context.ts";
import { Agent, ToolRegistry } from "../packages/core/src/index.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import type { ProviderAdapter } from "../packages/core/src/types.ts";

afterEach(() => resetTokenScales());

const chinese = "中文段落也要估得准一些，".repeat(400);

it("scales text estimates and reports the unscaled count", () => {
  const messages = [{ role: "user" as const, text: chinese, timestamp: 1 }];
  const plain = fitContext(messages, 200000);
  const scaled = fitContext(messages, 200000, { scale: 0.4 });
  expect(plain.estimate.method).toBe("conservative-heuristic");
  expect(scaled.estimate.method).toBe("calibrated-heuristic");
  expect(scaled.estimate.rawTextTokens).toBe(plain.estimate.rawTextTokens);
  expect(scaled.estimate.inputTokens).toBeLessThan(
    plain.estimate.inputTokens * 0.45,
  );
});

it("learns each model's scale from reported prompt tokens, with headroom", () => {
  expect(tokenScale("a/m")).toBe(1);
  calibrateTokens("a/m", { rawTextTokens: 10000, imageTokens: 0 }, 3000);
  expect(tokenScale("a/m")).toBeCloseTo(0.33);
  calibrateTokens("a/m", { rawTextTokens: 10000, imageTokens: 0 }, 5000);
  expect(tokenScale("a/m")).toBeCloseTo(0.44);
  expect(tokenScale("b/m")).toBe(1);
  // Ignored: images (fixed allowance), tiny requests, missing usage.
  calibrateTokens("c/m", { rawTextTokens: 10000, imageTokens: 8192 }, 100);
  calibrateTokens("c/m", { rawTextTokens: 100, imageTokens: 0 }, 1);
  calibrateTokens("c/m", { rawTextTokens: 10000, imageTokens: 0 }, undefined);
  expect(tokenScale("c/m")).toBe(1);
  // Clamped both ways.
  calibrateTokens("d/m", { rawTextTokens: 10000, imageTokens: 0 }, 1);
  expect(tokenScale("d/m")).toBeCloseTo(0.22);
  calibrateTokens("e/m", { rawTextTokens: 1000, imageTokens: 0 }, 900000);
  expect(tokenScale("e/m")).toBe(1.5);
});

it("narrows the context estimate after the first reply", async () => {
  const store = await SQLiteStore.open(":memory:");
  try {
    const session = await store.createSession("/tmp");
    const provider: ProviderAdapter = {
      id: "test",
      model: "calibrated",
      contextWindow: 200000,
      async *stream() {
        yield {
          type: "done",
          message: { role: "assistant", text: "ok", timestamp: 2 },
          usage: { input: 1000, output: 1, cost: 0, prompt: 1500 },
        };
      },
    };
    const agent = new Agent({
      session,
      store,
      provider,
      tools: new ToolRegistry(),
      approve: async () => false,
    });
    await agent.prompt(chinese);
    const after = await agent.contextUsage();
    const raw = fitContext(
      [{ role: "user", text: chinese, timestamp: 1 }],
      200000,
    ).estimate.inputTokens;
    expect(tokenScale("test/calibrated")).toBeLessThan(1);
    expect(after.used).toBeLessThan(raw);
  } finally {
    await store.close?.();
  }
});
