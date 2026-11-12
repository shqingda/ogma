import { expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  readFile,
  writeFile,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Runtime } from "../packages/runtime/src/index.ts";
import { RpcWorkflows } from "../packages/cli/src/rpc-workflows.ts";
import { serveSharedHost } from "../packages/cli/src/shared-host.ts";
import { SharedHostClient } from "../packages/host/src/client.ts";
import { ClientConnection } from "../packages/client-core/src/connection.ts";
import { AttachedWorkflows } from "../packages/cli/src/attached-workflows.ts";
import { ModelPanel } from "../packages/tui/src/model-panel.ts";
import type { OgmaView } from "../packages/tui/src/index.ts";
import { stripVTControlCharacters } from "node:util";

it("monitors eight event-driven views without idle timers or background plan reads", async () => {
  vi.useFakeTimers();
  const requests = Array.from({ length: 8 }, () =>
    vi.fn(async (method: string) =>
      method === "questions.read" ? null : { active: false },
    ),
  );
  const flows = requests.map(
    (request, index) =>
      new AttachedWorkflows(
        {
          state: {
            canAct: true,
            session: { id: String(index) },
            sessionRole: "owner",
            busy: false,
          },
          request,
        } as unknown as ClientConnection,
        {
          setPermissionLabel() {},
          closeModelPanel() {},
          setError() {},
        } as unknown as OgmaView,
        "/tmp",
        { polling: false, active: () => index === 0 },
      ),
  );
  try {
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all(flows.map((flow) => flow.refresh()));
    expect(requests[0]).toHaveBeenCalledTimes(2);
    for (const request of requests.slice(1))
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "questions.read",
      ]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(
      requests.reduce((sum, request) => sum + request.mock.calls.length, 0),
    ).toBe(9);
    for (const flow of flows) flow.close();
    await Promise.all(flows.map((flow) => flow.refresh()));
    expect(
      requests.reduce((sum, request) => sum + request.mock.calls.length, 0),
    ).toBe(9);
  } finally {
    flows.forEach((flow) => flow.close());
    vi.useRealTimers();
  }
});

it("rechecks a persisted background question when its notification arrives during an earlier read", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const request = vi.fn(
    async () =>
      ({
        id: "question",
        questions: [{ id: "q", question: "Choose" }],
      }) as unknown,
  );
  request.mockImplementationOnce(async () => {
    await waiting;
    return null;
  });
  const attention = vi.fn();
  const flow = new AttachedWorkflows(
    {
      state: { canAct: true, session: { id: "session" }, sessionRole: "owner" },
      request,
    } as unknown as ClientConnection,
    { closeModelPanel() {}, setError() {} } as unknown as OgmaView,
    "/tmp",
    { polling: false, active: () => false, attentionChanged: attention },
  );
  try {
    const reading = flow.refresh();
    await flow.refresh();
    finish();
    await reading;
    await vi.waitFor(() => expect(flow.attentionCount).toBe(1));
    expect(request).toHaveBeenCalledTimes(2);
    expect(attention).toHaveBeenCalledOnce();
  } finally {
    flow.close();
  }
});

it("does not send an old answer after the same question changes to recovered during beforeSend waits", async () => {
  vi.useFakeTimers();
  let recovered = false;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let panel: ModelPanel, controller: AbortController;
  const sent: unknown[] = [];
  const request = vi.fn(
    async (
      method: string,
      params: Record<string, unknown>,
      options?: { beforeSend?: () => void },
    ) => {
      if (method === "questions.respond") {
        await waiting;
        options?.beforeSend?.();
        sent.push(params);
        return { completed: true, recovered };
      }
      options?.beforeSend?.();
      if (method === "questions.read")
        return {
          id: "same-question",
          questions: [{ id: "q", question: "Choose", options: ["A"] }],
          recovered,
        };
      return { active: true };
    },
  );
  const client = {
    state: {
      canAct: true,
      session: { id: "session" },
      sessionRole: "owner",
      busy: true,
    },
    request,
    supports: () => false,
  } as unknown as ClientConnection;
  const view = {
    openModelPanel() {
      const current = new AbortController();
      controller = current;
      panel = new ModelPanel(current.signal, () => {});
      return { panel, signal: current.signal, close: () => current.abort() };
    },
    closeModelPanel: () => controller?.abort(),
    openQuestionPanel(this: OgmaView) {
      return this.openModelPanel();
    },
    notice: vi.fn(),
    setError: vi.fn(),
    setPermissionLabel: vi.fn(),
  } as unknown as OgmaView;
  const workflows = new AttachedWorkflows(client, view, "/tmp");
  const screen = () => stripVTControlCharacters(panel.render(110).join("\n"));
  try {
    await vi.advanceTimersByTimeAsync(750);
    expect(screen()).toContain("Question 1/1");
    panel!.handleInput("\r");
    await vi.advanceTimersByTimeAsync(0);
    expect(
      request.mock.calls.filter(([method]) => method === "questions.respond"),
    ).toHaveLength(1);
    recovered = true;
    await vi.advanceTimersByTimeAsync(1500);
    release();
    await vi.advanceTimersByTimeAsync(750);
    expect(sent).toEqual([]);
    expect(screen()).toContain("Recovered question 1/1");
  } finally {
    release();
    workflows.close();
    vi.useRealTimers();
  }
});

it.each(["poll", "response"] as const)(
  "shows same-question recovery through the %s without claiming the old run resumed",
  async (transition) => {
    vi.useFakeTimers();
    let recovered = false,
      pending = true;
    let panel: ModelPanel, controller: AbortController;
    const notice = vi.fn();
    const request = vi.fn(async (method: string) => {
      if (method === "questions.read")
        return pending
          ? {
              id: "same-question",
              questions: [{ id: "q", question: "Choose", options: ["A"] }],
              recovered,
            }
          : null;
      if (method === "questions.respond") {
        pending = false;
        return { completed: true, recovered };
      }
      return { active: true };
    });
    const client = {
      state: {
        canAct: true,
        session: { id: "session" },
        sessionRole: "owner",
        busy: true,
      },
      request,
      supports: () => false,
    } as unknown as ClientConnection;
    const view = {
      openModelPanel() {
        const current = new AbortController();
        controller = current;
        panel = new ModelPanel(current.signal, () => {});
        return { panel, signal: current.signal, close: () => current.abort() };
      },
      closeModelPanel: () => controller?.abort(),
      openQuestionPanel(this: OgmaView) {
        return this.openModelPanel();
      },
      notice,
      setError: vi.fn(),
      setPermissionLabel: vi.fn(),
    } as unknown as OgmaView;
    const workflows = new AttachedWorkflows(client, view, "/tmp");
    const screen = () => stripVTControlCharacters(panel.render(110).join("\n"));
    try {
      await vi.advanceTimersByTimeAsync(750);
      expect(screen()).toContain("Question 1/1");
      const previous = controller!;
      recovered = true;
      if (transition === "poll") {
        await vi.advanceTimersByTimeAsync(1500);
        expect(previous.signal.aborted).toBe(true);
        expect(screen()).toContain("Recovered question 1/1");
        expect(
          request.mock.calls.filter(
            ([method]) => method === "questions.respond",
          ),
        ).toEqual([]);
      }
      panel!.handleInput("\r");
      await vi.advanceTimersByTimeAsync(0);
      expect(notice).toHaveBeenCalledWith(
        expect.stringContaining("Recovered answers saved"),
      );
      expect(
        request.mock.calls.filter(([method]) => method === "questions.respond"),
      ).toHaveLength(1);
    } finally {
      workflows.close();
      vi.useRealTimers();
    }
  },
);

it("chunks snapshots, scopes pending questions, and expires abandoned queue holds", async () => {
  const home = await realpath(
    await mkdtemp(join(tmpdir(), "ogma-workflows-")),
  );
  const runtime = await Runtime.open({
    home,
    cwd: home,
    demo: true,
    approve: async () => true,
  });
  const workflows = new RpcWorkflows(runtime);
  try {
    const session = await runtime.session(),
      other = await runtime.session();
    const agent = await runtime.agent(session);
    const otherAgent = await runtime.agent(other);
    const invoke = (method: string, p: Record<string, unknown> = {}) =>
      workflows.handle(method, p, session, agent, "one");
    await writeFile(join(home, "sample"), "before");
    await runtime.changes.update(
      session.id,
      join(home, "sample"),
      new AbortController().signal,
      () => "after".repeat(10000),
    );
    const list = (await invoke("changes.list")) as { items: { id: string }[] };
    let text = "";
    for (let offset = 0; offset < 50000; offset += 16000) {
      const part = (await invoke("changes.detail", {
        id: list.items[0]!.id,
        offset,
      })) as { text: string };
      expect(part.text.length).toBeLessThanOrEqual(16000);
      text += part.text;
    }
    expect(text).toBe("after".repeat(10000));
    await invoke("changes.rollback", { id: list.items[0]!.id });
    expect(await readFile(join(home, "sample"), "utf8")).toBe("before");
    const records = await runtime.changes.list(session.id);
    const listing = vi.spyOn(runtime.changes, "list").mockResolvedValueOnce(
      Array.from({ length: 100 }, () => ({
        ...records[0]!,
        path: "/" + "\u0001".repeat(3000),
      })),
    );
    const page = (await invoke("changes.list")) as {
      items: unknown[];
      more: boolean;
    };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128100);
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.more).toBe(true);
    listing.mockRestore();
    const abort = new AbortController();
    const answers = workflows.ask(
      [{ id: "q", question: "Choose", options: ["A", "B"] }],
      abort.signal,
      session.id,
      "one",
    );
    const question = (await invoke("questions.read")) as { id: string };
    await expect(
      workflows.handle(
        "questions.respond",
        { id: question.id, answers: { q: "A" } },
        other,
        otherAgent,
        "two",
      ),
    ).rejects.toThrow(/expired/);
    await invoke("questions.respond", {
      id: question.id,
      answers: { q: "custom" },
    });
    expect(await answers).toEqual({ q: "custom" });
    await expect(
      invoke("questions.respond", { id: question.id, answers: { q: "B" } }),
    ).rejects.toThrow(/expired/);
    const cancelled = workflows.ask(
      [{ id: "q", question: "Again?" }],
      abort.signal,
      session.id,
      "one",
    );
    abort.abort();
    expect(await cancelled).toBeUndefined();
    vi.useFakeTimers();
    const hold = (await invoke("execution.hold")) as { token: string };
    await vi.advanceTimersByTimeAsync(15001);
    vi.useRealTimers();
    await expect(
      invoke("execution.action", {
        kind: "queue",
        id: "missing",
        action: "remove",
        token: hold.token,
      }),
    ).rejects.toThrow(/expired/);
  } finally {
    vi.useRealTimers();
    workflows.close();
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("uses durable host receipts and rejects cross-selection workflow commands", async () => {
  const home = await realpath(
      await mkdtemp(join(tmpdir(), "ogma-workflow-host-")),
    ),
    cwd = join(home, "workspace");
  await mkdir(cwd);
  const seed = await Runtime.open({
    home,
    cwd,
    demo: true,
    approve: async () => true,
  });
  const session = await seed.session();
  await seed.agent(session);
  await seed.setPlanning(session, true);
  const plan = await seed.planning.propose(session.id, {
    title: "Inspect",
    steps: ["Explain"],
    validation: "Review",
  });
  await seed.close();
  const host = await serveSharedHost({ home, cwd, demo: true });
  const transport = await SharedHostClient.connect({
    home,
    cwd,
    clientId: "test",
  });
  const client = new ClientConnection(transport.scope, transport, {
    id: randomUUID,
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  });
  try {
    await client.connected();
    await client.request("session.resume", { sessionId: session.id });
    expect(
      await client.request("plan.read", { sessionId: session.id }),
    ).toMatchObject({ active: true, plan: { id: plan.id } });
    await expect(
      client.request("plan.set", { sessionId: randomUUID(), active: false }),
    ).rejects.toThrow(/selected/);
    await client.request("plan.execute", {
      sessionId: session.id,
      id: plan.id,
    });
    await vi.waitFor(
      async () => {
        expect(
          (
            (await client.request("plan.read", { sessionId: session.id })) as {
              active: boolean;
            }
          ).active,
        ).toBe(false);
        expect(client.state.busy).toBe(false);
      },
      { timeout: 5000 },
    );
    const receipts = client.receipts.filter((r) => r.method === "plan.execute");
    expect(receipts.length).toBeGreaterThan(0);
    const executed = receipts[0]!;
    await vi.waitFor(async () => {
      expect(
        await transport.request("command.receipt", { commandId: executed.id }),
      ).toMatchObject({ receipt: { status: "completed" } });
    });
    // The accepted command can precede run.start; an initially idle snapshot
    // does not prove execution finished. Wait for its durable terminal receipt.
    await expect(
      client.request("plan.execute", { sessionId: session.id, id: plan.id }),
    ).rejects.toThrow(/changed/);
    expect(
      await transport.request(
        "plan.execute",
        { sessionId: session.id, id: plan.id },
        false,
        { id: executed.id },
      ),
    ).toMatchObject({ duplicate: true, receipt: { status: "completed" } });
    const events = (await client.request("events.read", {
      sessionId: session.id,
    })) as { type: string }[];
    expect(events.filter((event) => event.type === "run.start")).toHaveLength(
      1,
    );
  } finally {
    client.close();
    await transport.close();
    await host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("discards delayed workflow reads after disconnection", async () => {
  const { AttachedWorkflows } =
    await import("../packages/cli/src/attached-workflows.ts");
  const response = deferred<unknown>();
  const request = vi.fn(() => response.promise);
  const client = {
    state: { canAct: true, session: { id: "session" } },
    request,
  } as unknown as ClientConnection;
  const view = {
    closeModelPanel: vi.fn(),
    notice: vi.fn(),
  } as unknown as import("../packages/tui/src/index.ts").OgmaView;
  const workflows = new AttachedWorkflows(client, view, "/tmp");
  try {
    const command = workflows.command("/plan", "");
    const rejected = expect(command).rejects.toThrow(/changed/);
    workflows.disconnected();
    response.resolve({ active: false });
    await rejected;
    expect(request).toHaveBeenCalledTimes(1);
    expect(view.notice).not.toHaveBeenCalled();
  } finally {
    workflows.close();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("reads attached plan evidence through the shared bounded reader while retaining task identity", async () => {
  const tool = {
    sessionId: "child",
    callId: "call",
    name: "shell",
    seq: 77,
    status: "completed",
    preview: "first",
  };
  const proof = { reliable: 0, observed: 0, tools: [tool] };
  const request = vi.fn(
    async (method: string, params: Record<string, unknown>) => {
      if (method === "plan.read")
        return {
          progress: {
            planId: "plan",
            title: "Read evidence",
            steps: [{ text: "Test", status: "completed", evidence: proof }],
            unassigned: proof,
          },
        };
      return params.offset === 0
        ? { data: "first", nextOffset: 5, truncated: false }
        : { data: "tail", nextOffset: null, truncated: false };
    },
  );
  const client = {
    state: { canAct: true, session: { id: "session" } },
    request,
    supports: () => true,
  } as unknown as ClientConnection;
  const controller = new AbortController();
  const readDocument = vi
    .fn()
    .mockResolvedValueOnce({ value: "evidence" })
    .mockResolvedValueOnce({ value: "77" })
    .mockResolvedValue({ value: "back" });
  const setError = vi.fn();
  const view = {
    openModelPanel: () => ({
      panel: {
        progress: vi.fn(),
        choose: async () => ({ value: "1" }),
        readDocument,
      },
      signal: controller.signal,
      close: () => controller.abort(),
    }),
    closeModelPanel: () => controller.abort(),
    setError,
  } as unknown as OgmaView;
  const workflows = new AttachedWorkflows(client, view, "/tmp");
  try {
    await workflows.command("/plan", "progress");
    expect(setError).not.toHaveBeenCalled();
    expect(readDocument).toHaveBeenCalledWith(
      "shell · completed",
      "firsttail",
      [],
    );
    expect(
      request.mock.calls
        .filter(([method]) => method === "plan.evidence")
        .map(([, params]) => params),
    ).toEqual([
      {
        sessionId: "session",
        planId: "plan",
        owner: "child",
        seq: 77,
        offset: 0,
        limit: 16000,
      },
      {
        sessionId: "session",
        planId: "plan",
        owner: "child",
        seq: 77,
        offset: 5,
        limit: 16000,
      },
    ]);
  } finally {
    workflows.close();
  }
});

it.each([
  ["current host", true],
  ["older host", false],
] as const)(
  "reads approved plan progress from the %s without entering Plan mode",
  async (_label, current) => {
    let panel: ModelPanel | undefined, controller: AbortController | undefined;
    const request = vi.fn(async (method: string) => {
      if (method !== "plan.read") return null;
      return current
        ? {
            active: false,
            progress: {
              planId: randomUUID(),
              title: "Attached plan",
              recordedEdits: 3,
              steps: [
                { text: "Edit file", status: "completed", note: "Done" },
                { text: "Run tests", status: "in_progress" },
              ],
            },
          }
        : { active: false };
    });
    const client = {
      state: { canAct: true, session: { id: "session" }, busy: true },
      request,
      supports: () => true,
    } as unknown as ClientConnection;
    const setError = vi.fn();
    const view = {
      openModelPanel() {
        const next = new AbortController();
        controller = next;
        panel = new ModelPanel(next.signal, () => {});
        return { panel, signal: next.signal, close: () => next.abort() };
      },
      closeModelPanel: () => controller?.abort(),
      openQuestionPanel(this: OgmaView) {
        return this.openModelPanel();
      },
      notice: vi.fn(),
      setError,
      setPermissionLabel: vi.fn(),
    } as unknown as OgmaView;
    const workflows = new AttachedWorkflows(client, view, "/tmp");
    try {
      const command = workflows.command("/plan", "progress");
      await vi.waitFor(() =>
        expect(request.mock.calls.some(([m]) => m === "plan.read")).toBe(true),
      );
      if (current) {
        const screen = () =>
          stripVTControlCharacters(panel!.render(110).join("\n"));
        await vi.waitFor(() =>
          expect(screen()).toContain("1/2 steps reported completed"),
        );
        expect(screen()).toContain("◐ In progress · Run tests");
        expect(screen()).toContain("3 file edits recorded since approval");
        panel!.handleInput("\r");
      }
      await command;
      if (!current)
        expect(String(setError.mock.calls[0]?.[0])).toContain(
          "Upgrade the host to read plan progress",
        );
      else expect(setError).not.toHaveBeenCalled();
      expect(
        request.mock.calls.filter(([m]) => m === "plan.set" || m === "prompt"),
      ).toEqual([]);
    } finally {
      workflows.close();
    }
  },
);

it("returns approved plan progress from the shared host plan.read", async () => {
  const home = await realpath(
    await mkdtemp(join(tmpdir(), "ogma-plan-progress-rpc-")),
  );
  const runtime = await Runtime.open({
    home,
    cwd: home,
    demo: true,
    approve: async () => true,
  });
  const workflows = new RpcWorkflows(runtime);
  try {
    const session = await runtime.session();
    const agent = await runtime.agent(session);
    const read = async () =>
      (
        (await workflows.handle("plan.read", {}, session, agent, "one")) as {
          progress: unknown;
        }
      ).progress;
    await runtime.setPlanning(session, true);
    const plan = await runtime.planning.propose(session.id, {
      title: "Host plan",
      steps: ["One"],
      validation: "Check",
    });
    expect(await read()).toBeNull();
    await runtime.approvePlan(session, plan.id);
    await runtime.planning.updateStep(session.id, {
      planId: plan.id,
      step: 1,
      status: "completed",
    });
    expect(await read()).toMatchObject({ recordedEdits: 0 });
    await runtime.changes.update(
      session.id,
      join(home, "edited.txt"),
      new AbortController().signal,
      () => "after approval",
    );
    expect(await read()).toMatchObject({
      planId: plan.id,
      recordedEdits: 1,
      steps: [{ text: "One", status: "completed" }],
    });
  } finally {
    workflows.close();
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  }
});
