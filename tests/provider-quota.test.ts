import { expect, it } from "vitest";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";
import { accountQuota, quotaFigures } from "../packages/provider/src/quota.ts";
it("keeps actual zero balances and never fabricates a total", () => {
  expect(
    quotaFigures("openrouter", { data: { limit_remaining: 0, limit: 25 } }),
  ).toMatchObject({ remaining: 0, total: 25, currency: "USD" });
  expect(
    quotaFigures("openrouter", {
      data: { limit_remaining: null, limit: null },
    }),
  ).toEqual({ status: "unavailable" });
  expect(
    quotaFigures("deepseek", {
      balance_infos: [{ currency: "CNY", total_balance: "2.35" }],
    }),
  ).toEqual({ remainingPct: -1, remaining: 2.35, currency: "CNY" });
  expect(
    quotaFigures("openai", {
      plan_type: "plus",
      rate_limit: {
        primary_window: { used_percent: 38, limit_window_seconds: 18000 },
      },
    }),
  ).toMatchObject({ remainingPct: 62, window: "5h", plan: "plus" });
});
it("only queries the requested named account and suppresses provider errors", async () => {
  const store = new InMemoryCredentialStore();
  await store.modify("openrouter--work", async () => ({
    type: "api_key",
    key: "fixture",
  }));
  const signal = new AbortController().signal;
  let calls = 0;
  const request: typeof fetch = async (url, init) => {
    calls++;
    if (
      url !== "https://openrouter.ai/api/v1/key" ||
      new Headers(init?.headers).get("Authorization") !== "Bearer fixture"
    )
      return new Response(null, { status: 400 });
    return Response.json({ data: { limit_remaining: 9, limit: 10 } });
  };
  expect(
    await accountQuota(store, "openrouter", "work", signal, request),
  ).toMatchObject({ remaining: 9, total: 10 });
  expect(
    await accountQuota(store, "openrouter", "other", signal, request),
  ).toEqual({ status: "unavailable" });
  expect(await accountQuota(store, "xai", undefined, signal, request)).toEqual({
    status: "unsupported",
  });
  expect(calls).toBe(1);
  expect(
    await accountQuota(store, "openrouter", "work", signal, async () => {
      throw Error("fixture");
    }),
  ).toEqual({ status: "unavailable" });
});
