import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import {
  Agent,
  ToolRegistry,
  type Message,
  type ProviderAdapter,
} from "../packages/core/src/index.ts";

const stores: SQLiteStore[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});
const message = (role: Message["role"], text: string): Message => ({
  role,
  text,
  timestamp: 1,
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "ogma-auto-compact-"));
  directories.push(directory);
  const path = join(directory, "history.sqlite");
  const store = await SQLiteStore.open(path);
  stores.push(store);
  const session = await store.createSession(directory);
  return { store, session, path };
}
async function seed(store: SQLiteStore, id: string) {
  await store.append(id, "message", {
    message: message("user", "Keep the public API; source src/api.ts"),
  });
  const old = await store.append(id, "message", {
    message: message("assistant", "Inspected src/api.ts"),
  });
  const current = await store.append(id, "message", {
    message: message("user", "Continue the current task"),
  });
  return {
    throughSeq: old.seq,
    expectedLastMessageSeq: current.seq,
    expectedCheckpointSeq: 0,
    summary: "Preserve public API; inspected src/api.ts.",
  };
}

describe("transactional context checkpoints", () => {
  it("recovers a committed checkpoint without changing original messages", async () => {
    const { store, session, path } = await fixture();
    const original = await seed(store, session.id);
    const before = await store.messagePage(session.id, { after: 0, limit: 20 });
    const lease = (await store.acquireLease(session.id, "owner"))!;
    const checkpoint = await store.commitContextCheckpoint(
      session.id,
      original,
      lease,
    );
    await store.releaseLease(session.id, lease);
    const reopened = await SQLiteStore.open(path);
    stores.push(reopened);
    const restored = await reopened.contextHistory(session.id);
    expect(restored.checkpoint).toEqual(checkpoint);
    expect(await reopened.contextCheckpoint(session.id)).toEqual(checkpoint);
    expect(restored.messages.map((m) => m.text)).toEqual([
      "Continue the current task",
    ]);
    expect(
      await reopened.messagePage(session.id, { after: 0, limit: 20 }),
    ).toEqual(before);
    expect(
      (await reopened.events(session.id)).filter(
        (event) => event.type === "context.checkpoint",
      ),
    ).toHaveLength(1);
  });

  it("rejects stale source versions without changing the checkpoint", async () => {
    const { store, session } = await fixture();
    const candidate = await seed(store, session.id);
    const lease = (await store.acquireLease(session.id, "owner"))!;
    await store.append(
      session.id,
      "message",
      { message: message("assistant", "A newer result") },
      lease,
    );
    await expect(
      store.commitContextCheckpoint(session.id, candidate, lease),
    ).rejects.toThrow(/changed/i);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
    expect(
      (await store.events(session.id)).some(
        (event) => event.type === "context.checkpoint",
      ),
    ).toBe(false);
  });

  it("rejects a checkpoint boundary that separates a tool call from its result", async () => {
    const { store, session } = await fixture();
    await store.append(session.id, "message", {
      message: message("user", "Inspect"),
    });
    const call = await store.append(session.id, "message", {
      message: {
        ...message("assistant", ""),
        toolCalls: [
          { id: "read", name: "read_file", arguments: { path: "src/api.ts" } },
        ],
      },
    });
    await store.append(session.id, "message", {
      message: {
        ...message("tool", "source"),
        callId: "read",
        name: "read_file",
      },
    });
    const latest = await store.append(session.id, "message", {
      message: message("user", "Continue"),
    });
    const lease = (await store.acquireLease(session.id, "owner"))!;
    await expect(
      store.commitContextCheckpoint(
        session.id,
        {
          summary: "Read source",
          throughSeq: call.seq,
          expectedCheckpointSeq: 0,
          expectedLastMessageSeq: latest.seq,
        },
        lease,
      ),
    ).rejects.toThrow(/user.turn boundary/i);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("rejects partial batches both while a result is pending and after it arrives", async () => {
    const { store, session } = await fixture();
    const goal = await store.append(session.id, "message", {
      message: message("user", "original"),
    });
    await store.append(session.id, "message", {
      message: {
        ...message("assistant", ""),
        toolCalls: ["a", "b"].map((id) => ({
          id,
          name: "inspect",
          arguments: {},
        })),
      },
    });
    const lease = (await store.acquireLease(session.id, "owner"))!;
    const result = (id: string) =>
      store.append(
        session.id,
        "message",
        {
          message: {
            ...message("tool", "result"),
            callId: id,
            name: "inspect",
          },
        },
        lease,
      );
    const first = await result("a");
    const commit = (last: number) =>
      store.commitContextCheckpoint(
        session.id,
        {
          summary: "partial",
          pinnedFrom: goal.seq,
          throughSeq: first.seq,
          expectedCheckpointSeq: 0,
          expectedLastMessageSeq: last,
        },
        lease,
      );
    await expect(commit(first.seq)).rejects.toThrow(/completed tool batch/);
    await expect(commit((await result("b")).seq)).rejects.toThrow(
      /completed tool batch/,
    );
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("fences checkpoint commits after the lease expires", async () => {
    const { store, session, path } = await fixture();
    const candidate = await seed(store, session.id);
    const lease = (await store.acquireLease(session.id, "old"))!;
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE leases SET expires=0 WHERE sessionId=?").run(
        session.id,
      );
    } finally {
      db.close();
    }
    await expect(
      store.commitContextCheckpoint(session.id, candidate, lease),
    ).rejects.toThrow(/lease/i);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("rolls back the audit event when writing the checkpoint fails", async () => {
    const { store, session, path } = await fixture();
    const candidate = await seed(store, session.id);
    const before = await store.messagePage(session.id, { after: 0, limit: 20 });
    const lease = (await store.acquireLease(session.id, "owner"))!;
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TRIGGER fail_checkpoint BEFORE INSERT ON context_checkpoints BEGIN SELECT RAISE(ABORT, 'fixture checkpoint failure'); END",
      );
    } finally {
      db.close();
    }
    await expect(
      store.commitContextCheckpoint(session.id, candidate, lease),
    ).rejects.toThrow(/fixture checkpoint failure/);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
    expect(
      (await store.events(session.id)).some(
        (event) => event.type === "context.checkpoint",
      ),
    ).toBe(false);
    expect(
      await store.messagePage(session.id, { after: 0, limit: 20 }),
    ).toEqual(before);
  });

  it("rejects a cancelled checkpoint while its write is queued behind another transaction", async () => {
    const { store, session, path } = await fixture();
    const candidate = await seed(store, session.id);
    const lease = (await store.acquireLease(session.id, "owner"))!;
    const controller = new AbortController();
    const db = new DatabaseSync(path);
    db.exec("BEGIN IMMEDIATE");
    let committed: Promise<unknown>;
    try {
      committed = store.commitContextCheckpoint(
        session.id,
        candidate,
        lease,
        controller.signal,
      );
      controller.abort();
    } finally {
      db.exec("COMMIT");
      db.close();
    }
    await expect(committed).rejects.toMatchObject({ name: "AbortError" });
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
    expect(
      (await store.events(session.id)).some(
        (event) => event.type === "context.checkpoint",
      ),
    ).toBe(false);
  });

  it("rejects a stale checkpoint version even if the message source has not changed", async () => {
    const { store, session } = await fixture();
    const candidate = await seed(store, session.id);
    const lease = (await store.acquireLease(session.id, "owner"))!;
    const saved = await store.commitContextCheckpoint(
      session.id,
      candidate,
      lease,
    );
    await expect(
      store.commitContextCheckpoint(session.id, candidate, lease),
    ).rejects.toThrow(/changed/i);
    expect((await store.contextHistory(session.id)).checkpoint).toEqual(saved);
  });
});

describe("automatic compaction", () => {
  async function agentFixture(
    options: {
      summary?: (
        input: Parameters<ProviderAdapter["stream"]>[0],
      ) => Promise<string> | string;
      truncated?: boolean;
      reply?: (
        input: Parameters<ProviderAdapter["stream"]>[0],
        call: number,
      ) => Message;
      fresh?: boolean;
      oldLength?: number;
      budget?: {
        usage: { input: number; output: number; cost: number };
        maxCost: number;
        modelCallsLeft: number;
      };
    } = {},
  ) {
    const { store, session, path } = await fixture();
    if (!options.fresh) {
      await store.append(session.id, "message", {
        message: message(
          "user",
          "ORIGINAL_SOURCE: Preserve public API at src/api.ts",
        ),
      });
      await store.append(session.id, "message", {
        message: message("assistant", "x".repeat(options.oldLength ?? 12000)),
      });
    }
    const summaries: Array<Parameters<ProviderAdapter["stream"]>[0]> = [];
    const requests: Array<Parameters<ProviderAdapter["stream"]>[0]> = [];
    const provider: ProviderAdapter = {
      id: "fixture",
      model: "fixture",
      contextWindow: 6000,
      maxOutputTokens: 1200,
      async *stream(input) {
        const summarizing = input.system.startsWith(
          "Create a faithful continuation summary",
        );
        if (summarizing) summaries.push(input);
        else requests.push(input);
        yield {
          type: "done",
          truncated: summarizing && options.truncated,
          message: summarizing
            ? message(
                "assistant",
                await (options.summary?.(input) ??
                  "Preserve public API. Source src/api.ts inspected; unfinished work remains."),
              )
            : (options.reply?.(input, requests.length) ??
              message("assistant", "Completed")),
          usage: { input: 10, output: 5, cost: 0.01 },
        };
      },
    };
    const tools = new ToolRegistry();
    const agent = new Agent({
      store,
      session,
      provider,
      tools,
      system: "Inspect before editing.",
      budget: options.budget,
      approve: async () => false,
    });
    return {
      store,
      session,
      path,
      agent,
      provider,
      tools,
      summaries,
      requests,
    };
  }

  it.each([true, false])(
    "rolls checkpoints within one run, retaining exact steering and complete batches (fresh=%s)",
    async (fresh) => {
      const goal = "只修改目标文件，不要提交";
      const steer = "保留我的未提交修改";
      const { store, session, path, agent, tools, requests } =
        await agentFixture({
          fresh,
          summary: () => "Prior actions completed. Continue without replay.",
          reply: (_, n) =>
            n > 6
              ? message("assistant", "Finished")
              : {
                  ...message("assistant", ""),
                  toolCalls: [0, 1].map((k) => ({
                    id: "batch-" + n + "-" + k,
                    name: "inspect",
                    arguments: { step: n * 2 + k },
                  })),
                },
        });
      const effects: number[] = [];
      tools.register({
        name: "inspect",
        description: "inspect",
        schema: z.object({ step: z.number() }),
        execute: async ({ step }) => {
          effects.push(step);
          if (step === 3) await agent.steer(steer);
          return { text: "x".repeat(3000) };
        },
      });
      await agent.prompt(goal);
      expect(effects).toEqual(Array.from({ length: 12 }, (_, i) => i + 2));
      expect(requests).toHaveLength(7);
      for (const [i, req] of requests.entries()) {
        const users = req.messages
          .filter((m) => m.role === "user")
          .map((m) => m.text);
        expect(users.filter((t) => t === goal)).toHaveLength(1);
        if (i) expect(users.filter((t) => t === steer)).toHaveLength(1);
        const ids = req.messages.flatMap(
          (m) => m.toolCalls?.map((c) => c.id) ?? [],
        );
        expect(
          req.messages.filter((m) => m.role === "tool").map((m) => m.callId),
        ).toEqual(ids);
        if (i)
          expect(ids.slice(-2)).toEqual([
            "batch-" + i + "-0",
            "batch-" + i + "-1",
          ]);
      }
      const events = await store.events(session.id);
      const cursors = events
        .filter((e) => e.type === "context.checkpoint" && e.data.pinnedFrom)
        .map((e) => Number(e.data.throughSeq));
      expect(cursors.length).toBeGreaterThanOrEqual(3);
      expect(cursors.every((v, i) => !i || v > cursors[i - 1]!)).toBe(true);
      expect(
        (await store.messages(session.id)).filter((m) => m.role === "tool"),
      ).toHaveLength(12);
      const reopened = await SQLiteStore.open(path);
      stores.push(reopened);
      expect(
        (await reopened.contextHistory(session.id)).messages
          .filter((m) => m.role === "user")
          .map((m) => m.text),
      ).toEqual([goal, steer]);
    },
  );

  it("summarizes a single oversized completed result once without retrying it", async () => {
    const { agent, tools, requests, store, session } = await agentFixture({
      fresh: true,
      reply: (_, n) =>
        n <= 2
          ? {
              ...message("assistant", ""),
              toolCalls: [{ id: "one", name: "large", arguments: {} }],
            }
          : message("assistant", "Done"),
    });
    let effects = 0;
    tools.register({
      name: "large",
      description: "large",
      schema: z.object({}),
      execute: async () => {
        effects++;
        return { text: "x".repeat(16000) };
      },
    });
    await agent.prompt("Exact goal");
    expect(effects).toBe(1);
    expect(requests).toHaveLength(3);
    expect(requests[2]!.messages.at(-1)).toMatchObject({
      role: "tool",
      isError: true,
      text: expect.stringContaining("already ran"),
    });
    expect(requests[1]!.messages.map((m) => m.text)).toEqual([
      expect.stringContaining("Continuation summary"),
      "Exact goal",
    ]);
    expect((await store.contextHistory(session.id)).checkpoint).toBeDefined();
  });

  it("keeps an intact request when proactive compaction would make it larger", async () => {
    const { agent, requests, summaries, store, session } = await agentFixture({
      oldLength: 1,
      summary: () => "!".repeat(900),
    });
    const task = "x".repeat(11400);
    await agent.prompt(task);
    expect(summaries.length).toBeGreaterThan(0);
    expect(requests[0]!.messages.map((m) => m.text)).toEqual([
      expect.stringContaining("ORIGINAL_SOURCE"),
      "x",
      task,
    ]);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("shrinks a checkpoint without moving its cursor when steering fills the remaining space", async () => {
    let steer: () => Promise<void>;
    let calls = 0;
    const extra = "!".repeat(3500);
    const { agent, store, session, requests } = await agentFixture({
      summary: async (input) => {
        if (++calls === 1) await steer();
        return input.messages[0]!.text.includes(
          "Continuation summary from session",
        )
          ? "Keep the original constraints."
          : "!".repeat(850);
      },
    });
    steer = async () => {
      await agent.steer(extra);
    };
    await agent.prompt("Current task");
    const checkpoints = (await store.events(session.id)).filter(
      (e) => e.type === "context.checkpoint",
    );
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[1]!.data.throughSeq).toBe(
      checkpoints[0]!.data.throughSeq,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages.slice(-2).map((m) => m.text)).toEqual([
      "Current task",
      extra,
    ]);
  });

  it("recovers a batch beyond the storage read cap using paged normalized messages", async () => {
    const { agent, store, session, requests, tools } = await agentFixture({
      fresh: true,
      reply: (_, n) =>
        n === 1
          ? {
              ...message("assistant", ""),
              providerData: { raw: "x".repeat(8 * 1024 * 1024) },
              toolCalls: [{ id: "big", name: "inspect", arguments: {} }],
            }
          : message("assistant", "ok"),
    });
    tools.register({
      name: "inspect",
      description: "inspect",
      schema: z.object({}),
      execute: async () => ({ text: "result" }),
    });
    await agent.prompt("Original request");
    expect(requests[1]!.messages.at(-1)!.text).toBe("Original request");
    expect((await store.contextHistory(session.id)).checkpoint).toBeDefined();
  });

  it("creates a same-session checkpoint before answering near the request limit and resumes it after restart", async () => {
    const { store, session, path, agent, provider, summaries, requests } =
      await agentFixture();
    await agent.prompt("CURRENT_TASK: continue safely");
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((input) => input.tools.length === 0)).toBe(true);
    expect(
      summaries.map((input) => input.messages[0]!.text).join(""),
    ).toContain("ORIGINAL_SOURCE");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages[0]!.text).toContain("src/api.ts");
    expect(requests[0]!.messages.at(-1)!.text).toBe(
      "CURRENT_TASK: continue safely",
    );
    const checkpoint = (await store.contextHistory(session.id)).checkpoint!;
    expect(checkpoint.summary).toContain("public API");
    expect((await store.sessions()).map((item) => item.id)).toEqual([
      session.id,
    ]);
    expect(
      (await store.messagePage(session.id, { after: 0, limit: 10 })).items[0]!
        .message.text,
    ).toContain("ORIGINAL_SOURCE");
    const reopened = await SQLiteStore.open(path);
    stores.push(reopened);
    const resumed = new Agent({
      store: reopened,
      session,
      provider,
      tools: new ToolRegistry(),
      system: "Inspect before editing.",
      approve: async () => false,
    });
    const summaryCalls = summaries.length;
    await resumed.prompt("NEXT_TASK");
    expect(summaries).toHaveLength(summaryCalls);
    expect(requests.at(-1)!.messages[0]!.text).toContain("src/api.ts");
    expect((await reopened.contextHistory(session.id)).checkpoint).toEqual(
      checkpoint,
    );
  });

  it("compacts prior turns during a tool loop without changing the current tool pair or replaying the tool", async () => {
    const call = { id: "read-current", name: "read_file", arguments: {} };
    const { agent, tools, summaries, requests } = await agentFixture({
      oldLength: 9000,
      reply: (_input, callNumber) =>
        callNumber === 1
          ? { ...message("assistant", ""), toolCalls: [call] }
          : message("assistant", "Finished"),
    });
    let effects = 0;
    tools.register({
      name: "read_file",
      description: "Inspect current source",
      schema: z.object({}),
      execute: async () => {
        effects++;
        return { text: "y".repeat(3000) };
      },
    });
    await agent.prompt("Current constraint must survive");
    expect(summaries.length).toBeGreaterThan(0);
    expect(effects).toBe(1);
    const tail = requests.at(-1)!.messages.slice(-3);
    expect(tail[0]!.text).toBe("Current constraint must survive");
    expect(tail[1]!.toolCalls).toEqual([call]);
    expect(tail[2]).toMatchObject({
      callId: call.id,
      name: call.name,
      text: "y".repeat(3000),
    });
  });

  it.each([
    { summary: "", truncated: false, error: /summary was empty/i },
    { summary: "Partial notes", truncated: true, error: /output limit/i },
  ])(
    "rejects an incomplete summary (truncated: $truncated) and keeps the source",
    async ({ summary, truncated, error }) => {
      const { store, session, agent, requests } = await agentFixture({
        summary: () => summary,
        truncated,
      });
      await expect(agent.prompt("Continue")).rejects.toThrow(error);
      expect(agent.usage).toEqual({ input: 10, output: 5, cost: 0.01 });
      expect(requests).toHaveLength(0);
      expect(
        (await store.contextHistory(session.id)).checkpoint,
      ).toBeUndefined();
      expect(
        (await store.messages(session.id)).filter(
          (m) => m.role === "assistant",
        ),
      ).toHaveLength(1);
    },
  );

  it("cancels while the summary provider is still blocked and ignores its late result", async () => {
    let started!: () => void, release!: (text: string) => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const response = new Promise<string>((resolve) => (release = resolve));
    const { store, session, agent, requests } = await agentFixture({
      summary: () => {
        started();
        return response;
      },
    });
    const outcome = agent.prompt("Continue").catch((error) => error);
    await entered;
    agent.cancel();
    try {
      await vi.waitFor(() => expect(agent.busy).toBe(false));
      expect(await outcome).toMatchObject({ name: "AbortError" });
    } finally {
      release("Late summary");
    }
    expect(requests).toHaveLength(0);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
    expect(agent.usage).toEqual({ input: 0, output: 0, cost: 0 });
  });

  it("does not spend the final shared model call on a summary that cannot continue", async () => {
    const budget = {
      usage: { input: 0, output: 0, cost: 0 },
      maxCost: 1,
      modelCallsLeft: 1,
    };
    const { agent, summaries, requests } = await agentFixture({ budget });
    await expect(agent.prompt("Continue")).rejects.toThrow(/model.*budget/i);
    expect(summaries).toHaveLength(0);
    expect(requests).toHaveLength(0);
    expect(budget.modelCallsLeft).toBe(1);
  });

  it("merges the previous checkpoint with only newly completed source turns", async () => {
    const { store, session, agent, summaries } = await agentFixture();
    await agent.prompt("FIRST_CURRENT");
    const first = (await store.contextHistory(session.id)).checkpoint!;
    const firstCalls = summaries.length;
    await store.append(session.id, "message", {
      message: message("assistant", "NEW_SOURCE " + "x".repeat(12000)),
    });
    await agent.prompt("SECOND_CURRENT");
    const next = (await store.contextHistory(session.id)).checkpoint!;
    expect(next.throughSeq).toBeGreaterThan(first.throughSeq);
    const source = summaries
      .slice(firstCalls)
      .flatMap((request) => request.messages.map((m) => m.text))
      .join("\n");
    expect(source).toContain("NEW_SOURCE");
    expect(source).toContain(first.summary);
    expect(source).not.toContain("ORIGINAL_SOURCE");
    expect(
      (await store.messagePage(session.id, { after: 0, limit: 10 })).items[0]!
        .message.text,
    ).toContain("ORIGINAL_SOURCE");
  });

  it("accounts summary cost and refuses activation when the shared cost limit is reached", async () => {
    const budget = {
      usage: { input: 0, output: 0, cost: 0 },
      maxCost: 0.01,
      modelCallsLeft: 10,
    };
    const { store, session, agent, summaries, requests } = await agentFixture({
      budget,
    });
    await expect(agent.prompt("Continue")).rejects.toThrow(/cost.*limit/i);
    expect(summaries).toHaveLength(1);
    expect(requests).toHaveLength(0);
    expect(budget.usage.cost).toBe(0.01);
    expect(budget.modelCallsLeft).toBe(9);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("refuses a summary after losing its execution lease", async () => {
    let expire = () => {};
    const { store, session, path, agent, requests } = await agentFixture({
      summary: () => {
        expire();
        return "Keep the source constraint";
      },
    });
    expire = () => {
      const db = new DatabaseSync(path);
      try {
        db.prepare("UPDATE leases SET expires=0 WHERE sessionId=?").run(
          session.id,
        );
      } finally {
        db.close();
      }
    };
    await expect(agent.prompt("Continue")).rejects.toThrow(/lease/i);
    expect(requests).toHaveLength(0);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it("does not summarize or truncate a current turn that cannot fit by itself", async () => {
    const { store, session, agent, summaries, requests } = await agentFixture();
    await expect(agent.prompt("CURRENT " + "x".repeat(15000))).rejects.toThrow(
      /current turn exceeds/i,
    );
    expect(summaries).toHaveLength(0);
    expect(requests).toHaveLength(0);
    expect((await store.contextHistory(session.id)).checkpoint).toBeUndefined();
  });

  it.each([false, undefined])(
    "rejects images with support %s before persisting or queuing a turn",
    async (supportsImages) => {
      const { store, session, agent, provider, summaries, requests } =
        await agentFixture();
      provider.supportsImages = supportsImages;
      const before = await store.events(session.id);
      await expect(
        agent.prompt("Inspect image", [
          { mimeType: "image/png", data: "aGVsbG8=" },
        ]),
      ).rejects.toThrow(
        supportsImages === false
          ? /does not support image/i
          : /endpoint-capabilities.*images.*true/,
      );
      expect(await store.events(session.id)).toEqual(before);
      expect(summaries).toHaveLength(0);
      expect(requests).toHaveLength(0);
      expect(agent.busy).toBe(false);
    },
  );
});
