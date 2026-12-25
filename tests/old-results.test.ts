import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  Agent,
  ToolRegistry,
  type Message,
  type ProviderAdapter,
} from "../packages/core/src/index.ts";
import {
  keepConstraints,
  summarizeHistory,
} from "../packages/core/src/context.ts";
import { clearResults, oldResults } from "../packages/core/src/old-results.ts";
import { SQLiteStore } from "../packages/storage/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A run that calls `name` once per reply, `times` over. */
async function calling(name: string, times: number) {
  const directory = await mkdtemp(join(tmpdir(), "ogma-old-results-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = await SQLiteStore.open(join(directory, "sessions.sqlite"));
  cleanup.push(() => store.close());
  const session = await store.createSession(directory);
  const requests: Message[][] = [];
  let summaries = 0;
  const provider: ProviderAdapter = {
    id: "old",
    model: name,
    contextWindow: 20_000,
    maxOutputTokens: 1200,
    async *stream({ system, messages }) {
      const summarizing = system.startsWith("Create a faithful");
      if (summarizing) summaries++;
      else requests.push(messages);
      const n = requests.length;
      yield {
        type: "done",
        message: {
          role: "assistant",
          text: summarizing ? "Read some files." : `step ${n}`,
          timestamp: n,
          toolCalls:
            !summarizing && n <= times
              ? [{ id: `c${n}`, name, arguments: { path: `f${n}` } }]
              : undefined,
        },
        usage: { input: 0, output: 0, cost: 0 },
      };
    },
  };
  const tools = new ToolRegistry();
  tools.register({
    name,
    description: name,
    schema: z.object({ path: z.string() }),
    execute: async ({ path }) => ({
      text: `start ${path} ${"x ".repeat(1000)} end ${path}`,
    }),
  });
  const agent = new Agent({
    session,
    store,
    tools,
    provider,
    system: "Work.",
    approve: async () => true,
  });
  await agent.prompt("Go; never touch main");
  const sent = (i: number) =>
    requests
      .at(i)!
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
  return { store, session, requests, sent, summaries: () => summaries };
}

describe("old tool results", () => {
  it("go before a summary is written, and stay in the session", async () => {
    const run = await calling("read_file", 9);
    expect(run.summaries()).toBe(0);
    const last = run.sent(-1);
    expect(last).toHaveLength(9);
    expect(last[0]).toMatch(/^\[Old result cleared.*read_file.*"f1"/);
    expect(last.slice(-3).every((text) => text.startsWith("start"))).toBe(true);
    expect(
      (await run.store.messages(run.session.id))
        .filter((m) => m.role === "tool")
        .every((m) => m.text.startsWith("start")),
    ).toBe(true);
    // Once cleared, a result reads the same in every later request.
    const first = run.requests.findIndex((messages) =>
      messages.some((m) => m.text.startsWith("[Old result")),
    );
    expect(first).toBeGreaterThan(3);
    for (let i = first; i < run.requests.length; i++)
      expect(run.sent(i)[0]).toBe(last[0]);
  });

  it("keep both ends of what a command printed", async () => {
    const last = (await calling("shell", 9)).sent(-1);
    expect(last[0]).toMatch(/^start f1 [^]*characters omitted[^]* end f1$/);
  });

  it("of other tools stay whole and are summarized", async () => {
    const run = await calling("subagent", 9);
    expect(run.summaries()).toBeGreaterThan(0);
    for (let i = 0; i < run.requests.length; i++)
      expect(run.sent(i).every((text) => text.length > 2000)).toBe(true);
  });

  it("are the ones past the protected tokens, never the latest three", () => {
    const batch: Message[] = Array.from({ length: 6 }, (_, i) => ({
      role: "tool",
      name: "read_file",
      callId: "same",
      text: "x".repeat(1000),
      timestamp: i,
    }));
    const messages: Message[] = [
      ...batch,
      { role: "assistant", text: "read", timestamp: 9 },
    ];
    const size = (text: string) => text.length;
    expect(oldResults(messages, 0, size).size).toBe(3);
    // Six read at once, and the model has seen none of them.
    expect(oldResults(batch, 0, size).size).toBe(0);
    expect(oldResults(messages, 5000, size)).toEqual(new Set(["same:0"]));
    const cut = clearResults(messages, new Set(["same:0"]));
    expect(cut.filter((m) => m.text.length === 1000)).toHaveLength(5);
  });
});

describe("handoff summary", () => {
  const before =
    "## In progress\nRename calc\n\n## Constraints\n- 不要改测试\n- Never push to main\n\n## Decisions\nnone";

  it("gets lost constraints back, once, and within its limit", () => {
    const next =
      "## In progress\nTests\n\n## Constraints\n- never push to `main`";
    const kept = keepConstraints(before, next, 4000);
    expect(kept).toContain("- 不要改测试");
    expect(kept.match(/push to/g)).toHaveLength(1);
    expect(keepConstraints(before, kept, 4000)).toBe(kept);
    expect(keepConstraints(before, "Only this", 4000)).toBe(
      "Only this\n\n## Constraints\n- 不要改测试\n- Never push to main",
    );
    expect(keepConstraints(before, next, Buffer.byteLength(next))).toBe(next);
  });

  it("holds the constraints of the first turn through five summaries", async () => {
    let calls = 0;
    const provider: ProviderAdapter = {
      id: "t",
      model: "t",
      contextWindow: 32_000,
      async *stream() {
        // Only the first summary names them, as a careless model would.
        const text = calls++ ? `## In progress\nPart ${calls}` : before;
        yield {
          type: "done",
          message: { role: "assistant", text, timestamp: 1 },
          usage: { input: 1, output: 1, cost: 0 },
        };
      },
    };
    let summary: string | undefined;
    for (let i = 1; i <= 5; i++)
      summary = await summarizeHistory(
        provider,
        async (after) =>
          after
            ? []
            : [{ seq: i, message: { role: "user", text: "go", timestamp: 1 } }],
        new AbortController().signal,
        { initialSummary: summary },
      );
    expect(summary).toContain("Part 5");
    expect(summary).toContain("- 不要改测试\n- Never push to main");
  });
});
