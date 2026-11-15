import type { SpendLedger, Usage } from "./types.ts";

/** What the ledger needs from the store. */
export interface SpendStore {
  recordSpend(entry: {
    at: number;
    sessionId: string;
    provider: string;
    model: string;
    cost: number;
    input: number;
    output: number;
  }): Promise<void>;
  spendSince(since: number): Promise<Usage>;
}

export type SpendCaps = { dailyUsd?: number; monthlyUsd?: number };

/** Local midnight, and the first of the month, of `now`. */
export function spendPeriods(now = Date.now()) {
  const date = new Date(now);
  return {
    day: new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
    ).getTime(),
    month: new Date(date.getFullYear(), date.getMonth(), 1).getTime(),
  };
}

/** Spend of every session, kept in the store so restarts don't reset it. */
export class PersistentSpendLedger implements SpendLedger {
  constructor(
    readonly store: SpendStore,
    readonly caps: SpendCaps = {},
    private readonly now: () => number = Date.now,
  ) {}
  /** Today's and this month's spend across every session. */
  async totals() {
    const { day, month } = spendPeriods(this.now());
    const [today, thisMonth] = await Promise.all([
      this.store.spendSince(day),
      this.store.spendSince(month),
    ]);
    return { today, month: thisMonth };
  }
  async check() {
    const { dailyUsd, monthlyUsd } = this.caps;
    if (dailyUsd === undefined && monthlyUsd === undefined) return;
    const { today, month } = await this.totals();
    if (dailyUsd !== undefined && today.cost >= dailyUsd)
      throw Error(
        `Daily spend cap reached: $${today.cost.toFixed(2)} of $${dailyUsd}. Raise budget.dailyUsd in config.json or wait until tomorrow.`,
      );
    if (monthlyUsd !== undefined && month.cost >= monthlyUsd)
      throw Error(
        `Monthly spend cap reached: $${month.cost.toFixed(2)} of $${monthlyUsd}. Raise budget.monthlyUsd in config.json or wait until next month.`,
      );
  }
  async record(entry: {
    sessionId: string;
    provider: string;
    model: string;
    usage: Usage;
  }) {
    await this.store.recordSpend({
      at: this.now(),
      sessionId: entry.sessionId,
      provider: entry.provider,
      model: entry.model,
      cost: entry.usage.cost,
      input: entry.usage.input,
      output: entry.usage.output,
    });
  }
  /** One line for /status. */
  async describe() {
    const { today, month } = await this.totals();
    const cap = (value?: number) =>
      value === undefined ? "" : ` of $${value}`;
    return `Spend today: $${today.cost.toFixed(4)}${cap(this.caps.dailyUsd)}; this month: $${month.cost.toFixed(4)}${cap(this.caps.monthlyUsd)}`;
  }
}
