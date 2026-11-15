import { expect, it } from "vitest";
import { Agent, ToolRegistry } from "../packages/core/src/index.ts";
import {
  PersistentSpendLedger,
  spendPeriods,
} from "../packages/core/src/spend.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import { BudgetConfig } from "../packages/runtime/src/index.ts";
import type { ProviderAdapter } from "../packages/core/src/types.ts";

const provider = (cost: number): ProviderAdapter => ({
  id: "test",
  model: "paid",
  contextWindow: 10000,
  async *stream() {
    yield {
      type: "done",
      message: { role: "assistant", text: "ok", timestamp: 2 },
      usage: { input: 10, output: 2, cost },
    };
  },
});

async function agent(
  store: SQLiteStore,
  ledger: PersistentSpendLedger,
  cost = 0.4,
) {
  return new Agent({
    session: await store.createSession("/tmp"),
    store,
    provider: provider(cost),
    tools: new ToolRegistry(),
    approve: async () => false,
    budget: {
      usage: { input: 0, output: 0, cost: 0 },
      maxCost: 10,
      modelCallsLeft: 128,
      ledger,
    },
  });
}

it("keeps spend across Agents and stops at the daily cap", async () => {
  const store = await SQLiteStore.open(":memory:");
  try {
    const ledger = new PersistentSpendLedger(store, { dailyUsd: 1 });
    await (await agent(store, ledger)).prompt("one");
    // A new Agent (as after a restart) still sees the earlier spend.
    const second = await agent(store, ledger);
    await second.prompt("two");
    const totals = await ledger.totals();
    expect(totals.today.cost).toBeCloseTo(0.8);
    expect(totals.today.input).toBe(20);
    await second.prompt("three");
    await expect(second.prompt("four")).rejects.toThrow(
      /Daily spend cap reached: \$1\.20 of \$1/,
    );
    expect(await ledger.describe()).toBe(
      "Spend today: $1.2000 of $1; this month: $1.2000",
    );
  } finally {
    await store.close?.();
  }
});

it("counts the month separately from the day", async () => {
  const store = await SQLiteStore.open(":memory:");
  try {
    const now = new Date(2026, 10, 15, 12).getTime();
    const { day, month } = spendPeriods(now);
    expect(new Date(day).getDate()).toBe(15);
    expect(new Date(month).getDate()).toBe(1);
    const entry = {
      sessionId: "s",
      provider: "p",
      model: "m",
      input: 1,
      output: 1,
    };
    await store.recordSpend({ ...entry, at: day - 1000, cost: 3 });
    await store.recordSpend({ ...entry, at: now, cost: 1 });
    const ledger = new PersistentSpendLedger(
      store,
      { dailyUsd: 5, monthlyUsd: 4 },
      () => now,
    );
    const { today, month: thisMonth } = await ledger.totals();
    expect(today.cost).toBe(1);
    expect(thisMonth.cost).toBe(4);
    await expect(ledger.check()).rejects.toThrow(/Monthly spend cap/);
    await new PersistentSpendLedger(store, {}, () => now).check();
  } finally {
    await store.close?.();
  }
});

it("validates budget settings from config.json", () => {
  expect(BudgetConfig.parse({ dailyUsd: 5 })).toEqual({ dailyUsd: 5 });
  expect(() => BudgetConfig.parse({ dailyUsd: 0 })).toThrow();
  expect(() => BudgetConfig.parse({ weeklyUsd: 1 })).toThrow();
});
