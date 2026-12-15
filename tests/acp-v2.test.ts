import { afterEach, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import {
  cleanupAcp,
  fixtureHome,
  sdkClient,
  serveInMemory,
} from "./acp-fixture.ts";

afterEach(cleanupAcp);

type Update = {
  sessionId: string;
  update: acp.SessionUpdate & Record<string, any>;
};
type Permission = {
  params: acp.RequestPermissionRequest;
  answer(response: acp.RequestPermissionResponse): void;
  signal: AbortSignal;
};

/** An official SDK v2 client that records what the agent sends. */
async function connect(where?: { home: string; cwd: string }) {
  const place = where ?? (await fixtureHome());
  const served = serveInMemory(place);
  const updates: Update[] = [];
  const permissions: Permission[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const app = acp
    .client({ name: "ogma-test" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params as Update);
      changed();
    })
    .onRequest(
      acp.methods.client.session.requestPermission,
      ({ params, signal }) =>
        new Promise<acp.RequestPermissionResponse>((answer) => {
          permissions.push({ params, answer, signal });
          signal.addEventListener(
            "abort",
            () => answer({ outcome: { outcome: "cancelled" } }),
            { once: true },
          );
          changed();
        }),
    );
  const connection = sdkClient(served, app);
  const agent = connection.agent;
  const init = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    info: { name: "ogma-test", version: "1" },
    capabilities: {},
  });
  /** Waits for something to hold; checks again on every message. */
  const until = <T>(check: () => T | undefined, what = "condition") =>
    new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        listeners.delete(test);
        fail(
          Error(
            `timed out waiting for ${what}; updates: ${JSON.stringify(updates.map((u) => u.update.sessionUpdate))} stderr: ${served.stderr.join("")}`,
          ),
        );
      }, 15_000);
      const test = () => {
        const value = check();
        if (value === undefined || value === false) return;
        clearTimeout(timer);
        listeners.delete(test);
        done(value);
      };
      listeners.add(test);
      test();
    });
  const of = (sessionId: string, kind?: string) =>
    updates
      .filter(
        (u) =>
          u.sessionId === sessionId &&
          (!kind || u.update.sessionUpdate === kind),
      )
      .map((u) => u.update);
  const idle = (sessionId: string, from = 0) =>
    until(
      () =>
        updates
          .slice(from)
          .find(
            (u) =>
              u.sessionId === sessionId &&
              u.update.sessionUpdate === "state_update" &&
              u.update.state === "idle",
          )?.update,
      `idle on ${sessionId}`,
    );
  const newSession = () =>
    agent.request(acp.methods.agent.session.new, { cwd: place.cwd });
  const prompt = (sessionId: string, text: string, key?: string) =>
    agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
      ...(key ? { idempotencyKey: key } : {}),
    });
  return {
    ...place,
    served,
    connection,
    agent,
    init,
    updates,
    permissions,
    until,
    of,
    idle,
    newSession,
    prompt,
  };
}

it("runs a prompt turn: insertion, running, chunks, idle and usage", async () => {
  const c = await connect();
  expect(c.init).toMatchObject({
    protocolVersion: 2,
    info: { name: "ogma", title: "Ogma" },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        delete: {},
        title: {},
      },
    },
    authMethods: [],
  });
  expect(c.init.capabilities?._meta?.["dev.ogma/extensions"]).toMatchObject({
    version: 1,
  });
  const created = await c.newSession();
  expect(created.configOptions?.map((o) => o.configId)).toEqual(
    expect.arrayContaining(["model", "mode"]),
  );
  expect(
    created.availableCommands?.map((command) => (command as acp.Command).name),
  ).toEqual(expect.arrayContaining(["init", "review"]));
  const { sessionId } = created;
  const reply = await c.prompt(sessionId, "hello");
  expect(typeof reply.messageId).toBe("string");
  const end = await c.idle(sessionId);
  expect(end).toMatchObject({ state: "idle", stopReason: "end_turn" });
  const kinds = c.of(sessionId).map((u) => u.sessionUpdate);
  expect(kinds.indexOf("state_update")).toBeLessThan(
    kinds.indexOf("agent_message_chunk"),
  );
  expect(c.of(sessionId, "user_message")).toContainEqual(
    expect.objectContaining({
      messageId: reply.messageId,
      content: [{ type: "text", text: "hello" }],
    }),
  );
  const chunk = c.of(sessionId, "agent_message_chunk")[0]!;
  expect(chunk.content).toEqual({ type: "text", text: "echo: hello" });
  expect(c.of(sessionId, "agent_message")).toContainEqual(
    expect.objectContaining({
      messageId: chunk.messageId,
      content: [{ type: "text", text: "echo: hello" }],
    }),
  );
  await c.until(() => c.of(sessionId, "usage_update")[0], "usage");
  // The run's usage comes before the idle that ends it, so a client that
  // closes the turn on idle has it; _meta carries cumulative token counts.
  const order = c.of(sessionId).map((u) =>
    u.sessionUpdate === "state_update"
      ? `state:${(u as { state?: string }).state}`
      : u.sessionUpdate,
  );
  expect(order.indexOf("usage_update")).toBeGreaterThan(-1);
  expect(order.indexOf("usage_update")).toBeLessThan(order.lastIndexOf("state:idle"));
  const usage = c.of(sessionId, "usage_update")[0] as {
    _meta?: Record<string, { tokens?: { input: number; output: number } }>;
  };
  const tokens = usage._meta?.["dev.ogma/extensions"]?.tokens;
  expect(tokens).toEqual({ input: 0, output: 0 }); // the fixture's zero usage
  expect(c.served.stderr.join("")).not.toMatch(/failed/);
}, 30_000);

it("asks with a title and subject, then reports the edit as a git_patch diff", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  await c.prompt(sessionId, "write approved");
  const asked = await c.until(() => c.permissions[0], "permission");
  expect(asked.params).toMatchObject({
    sessionId,
    title: "Allow changes to out.txt?",
    subject: { type: "tool_call" },
  });
  expect(asked.params.options.map((o) => o.kind)).toEqual(
    expect.arrayContaining(["allow_once", "reject_once"]),
  );
  // Blocked on the answer, the foreground reports requires_action.
  await c.until(
    () =>
      c
        .of(sessionId, "state_update")
        .find((u) => u.state === "requires_action"),
    "requires_action",
  );
  asked.answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
  await c.idle(sessionId);
  expect(await readFile(join(c.cwd, "out.txt"), "utf8")).toBe("approved");
  const path = join(c.cwd, "out.txt");
  const done = c
    .of(sessionId, "tool_call_update")
    .find((u) => u.status === "completed")!;
  expect(done.content[0]).toEqual({
    type: "diff",
    changes: [{ operation: "add", path, fileType: "text" }],
    patch: {
      format: "git_patch",
      text: `diff --git ${path} ${path}\nnew file mode 100644\n--- /dev/null\n+++ ${path}\n@@ -0,0 +1,1 @@\n+approved\n\\ No newline at end of file\n`,
    },
  });
  const first = c
    .of(sessionId, "tool_call_update")
    .find((u) => u.toolCallId === done.toolCallId)!;
  expect(first).toMatchObject({
    name: "write_file",
    kind: "edit",
    status: "in_progress",
    locations: [{ path }],
  });

  // A refusal fails the call; the turn still ends normally.
  const from = c.updates.length;
  await c.prompt(sessionId, "write refused");
  const again = await c.until(() => c.permissions[1], "second permission");
  again.answer({ outcome: { outcome: "selected", optionId: "reject_once" } });
  expect(await c.idle(sessionId, from)).toMatchObject({
    stopReason: "end_turn",
  });
  expect(await readFile(join(c.cwd, "out.txt"), "utf8")).toBe("approved");
  expect(
    c.updates
      .slice(from)
      .map((u) => u.update)
      .filter((u) => u.sessionUpdate === "tool_call_update")
      .at(-1)!.status,
  ).toBe("failed");
}, 30_000);

it("holds a prompt behind running work and cancels both with session/cancel", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  const first = await c.prompt(sessionId, "[slow] first");
  expect(first.messageId).toBeTruthy();
  await c.until(
    () => c.of(sessionId, "state_update").find((u) => u.state === "running"),
    "running",
  );
  // Not rejected: held until the running work ends.
  const held = c.prompt(sessionId, "second");
  void held.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  await c.agent.notify(acp.methods.agent.session.cancel, { sessionId });
  await expect(held).rejects.toMatchObject({ code: -32800 });
  expect(await c.idle(sessionId)).toMatchObject({ stopReason: "cancelled" });
  expect(c.of(sessionId, "user_message").map((u) => u.content[0].text)).toEqual(
    ["[slow] first"],
  );
  // The session takes new prompts after the cancellation.
  const from = c.updates.length;
  await c.prompt(sessionId, "again");
  expect(await c.idle(sessionId, from)).toMatchObject({
    stopReason: "end_turn",
  });
}, 30_000);

it("withdraws a pending permission request on cancel", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  await c.prompt(sessionId, "write never");
  const asked = await c.until(() => c.permissions[0], "permission");
  await c.agent.notify(acp.methods.agent.session.cancel, { sessionId });
  await c.until(() => asked.signal.aborted, "$/cancel_request");
  expect(await c.idle(sessionId)).toMatchObject({ stopReason: "cancelled" });
}, 30_000);

it("reports a failed run as an idle error, not a prompt error", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  const reply = await c.prompt(sessionId, "[fail]");
  expect(reply.messageId).toBeTruthy();
  expect(await c.idle(sessionId)).toMatchObject({
    stopReason: "error",
    error: { code: -32603, message: expect.stringMatching(/fixture failure/) },
  });
}, 30_000);

it("returns the first messageId for a repeated idempotency key", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  const first = await c.prompt(sessionId, "once", "key-1");
  await c.idle(sessionId);
  const second = await c.prompt(sessionId, "once", "key-1");
  expect(second.messageId).toBe(first.messageId);
  expect(c.of(sessionId, "user_message")).toHaveLength(1);
  await expect(
    c.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "audio", data: "", mimeType: "audio/wav" }],
    }),
  ).rejects.toMatchObject({ code: -32602 });

  // The key survives a restart: a new process finds it in the history.
  await c.served.stop();
  const later = await connect({ home: c.home, cwd: c.cwd });
  await later.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd: c.cwd,
  });
  const retried = await later.prompt(sessionId, "once", "key-1");
  expect(retried.messageId).toBe(first.messageId);
}, 30_000);

it("lists, resumes with replay, renames and deletes sessions", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  const reply = await c.prompt(sessionId, "write kept");
  (await c.until(() => c.permissions[0], "permission")).answer({
    outcome: { outcome: "selected", optionId: "allow_once" },
  });
  await c.idle(sessionId);
  await c.served.stop();

  const r = await connect({ home: c.home, cwd: c.cwd });
  const listed = await r.agent.request(acp.methods.agent.session.list, {
    cwd: c.cwd,
  });
  expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId);
  const resumed = await r.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd: c.cwd,
    replayFrom: { type: "start" },
  });
  expect(resumed.configOptions?.length).toBeGreaterThan(0);
  const replayed = r.of(sessionId).map((u) => u.sessionUpdate);
  const complete = replayed.indexOf("replay_complete");
  expect(complete).toBeGreaterThan(0);
  // The current state follows the replay, before the response.
  expect(replayed.slice(complete + 1)).toContain("state_update");
  expect(replayed.slice(0, complete)).not.toContain("state_update");
  expect(r.of(sessionId, "user_message")[0]).toMatchObject({
    messageId: reply.messageId,
  });
  const edit = r
    .of(sessionId, "tool_call_update")
    .find((u) => u.status === "completed")!;
  expect(edit.content[0]).toMatchObject({ type: "diff" });
  expect(
    r.of(sessionId, "agent_message").map((u) => u.content[0].text),
  ).toEqual([expect.stringMatching(/^tool said: /)]);

  const titled = await r.agent.request(acp.methods.agent.session.setTitle, {
    sessionId,
    title: "Renamed",
  });
  expect(titled.title).toBe("Renamed");
  await r.agent.request(acp.methods.agent.session.close, { sessionId });
  await r.agent.request(acp.methods.agent.session.delete, { sessionId });
  const after = await r.agent.request(acp.methods.agent.session.list, {
    cwd: c.cwd,
  });
  expect(after.sessions.map((s) => s.sessionId)).not.toContain(sessionId);
  await expect(
    r.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: c.cwd,
    }),
  ).rejects.toMatchObject({ code: -32002 });
}, 30_000);

it("changes config options and rejects unknown values", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  const changed = await c.agent.request(
    acp.methods.agent.session.setConfigOption,
    { sessionId, configId: "mode", type: "id", value: "auto" },
  );
  expect(
    changed.configOptions.find((o) => o.configId === "mode"),
  ).toMatchObject({ currentValue: "auto" });
  await expect(
    c.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: "mode",
      type: "id",
      value: "nope",
    }),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(
    c.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: "nope",
      type: "id",
      value: "x",
    }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("announces a subagent as a child session and cancels it", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  await c.prompt(sessionId, "[subagent] go");
  const announced = await c.until(
    () => c.of(sessionId, "subagent_update")[0],
    "subagent_update",
  );
  const childId = announced.sessionId as string;
  expect(announced).toMatchObject({
    cwd: c.cwd,
    capabilities: { cancel: {} },
    state: { state: "running" },
  });
  // The child's own traffic comes after the announcement.
  // The parent's task reaches the child as a message between sessions.
  const task = await c.until(
    () => c.of(childId, "session_message")[0],
    "child message",
  );
  expect(task).toMatchObject({
    senderSessionId: sessionId,
    recipientSessionId: childId,
    content: [{ type: "text", text: "[slow] child task" }],
  });
  const index = (sessionUpdate: string, id: string) =>
    c.updates.findIndex(
      (u) =>
        (u.sessionId === id || u.update.sessionId === id) &&
        u.update.sessionUpdate === sessionUpdate,
    );
  expect(index("subagent_update", childId)).toBeLessThan(
    index("session_message", childId),
  );
  // Requests other than cancel that name the child are refused.
  await expect(c.prompt(childId, "hi")).rejects.toMatchObject({ code: -32602 });
  await c.agent.notify(acp.methods.agent.session.cancel, {
    sessionId: childId,
  });
  await c.idle(childId);
  expect(await c.idle(sessionId)).toMatchObject({ state: "idle" });
  const listed = await c.agent.request(acp.methods.agent.session.list, {
    cwd: c.cwd,
  });
  expect(listed.sessions.map((s) => s.sessionId)).not.toContain(childId);
}, 30_000);

it("exposes Ogma's change history and context usage as _ogma methods", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  await c.prompt(sessionId, "write tracked");
  (await c.until(() => c.permissions[0], "permission")).answer({
    outcome: { outcome: "selected", optionId: "allow_once" },
  });
  await c.idle(sessionId);
  const listed = await c.agent.request<{
    changes: Array<{ changeId: string; path: string; operation: string }>;
  }>("_ogma/changes/list", { sessionId });
  expect(listed.changes).toHaveLength(1);
  expect(listed.changes[0]).toMatchObject({
    path: join(c.cwd, "out.txt"),
    operation: "add",
  });
  const diff = await c.agent.request<{ diff: any }>("_ogma/changes/diff", {
    sessionId,
    changeId: listed.changes[0]!.changeId,
  });
  expect(diff.diff.patch.format).toBe("git_patch");
  await c.agent.request("_ogma/changes/rollback", {
    sessionId,
    changeId: listed.changes[0]!.changeId,
  });
  await expect(readFile(join(c.cwd, "out.txt"), "utf8")).rejects.toThrow();

  // Redo and amend are further changes of the same run, and chain on.
  const id = listed.changes[0]!.changeId;
  const full = await c.agent.request<{ before: string | null; after: string }>(
    "_ogma/changes/diff",
    { sessionId, changeId: id, full: true },
  );
  expect(full.before).toBeNull();
  await c.agent.request("_ogma/changes/redo", { sessionId, changeId: id });
  expect(await readFile(join(c.cwd, "out.txt"), "utf8")).toBe(full.after);
  type Change = Record<"changeId" | "before" | "after" | "runId", string>;
  const list = async () =>
    (
      await c.agent.request<{ changes: Change[] }>("_ogma/changes/list", {
        sessionId,
      })
    ).changes;
  const redone = (await list())[0]!;
  await c.agent.request("_ogma/changes/amend", {
    sessionId,
    changeId: redone.changeId,
    text: "amended\n",
  });
  expect(await readFile(join(c.cwd, "out.txt"), "utf8")).toBe("amended\n");
  const [amended, , first] = await list();
  expect(amended!.before).toBe(redone.after);
  expect(first!.runId).toBeTruthy();
  expect(new Set([amended!.runId, redone.runId, first!.runId]).size).toBe(1);
  await expect(
    c.agent.request("_ogma/changes/amend", {
      sessionId,
      changeId: redone.changeId,
      text: "late\n",
    }),
  ).rejects.toMatchObject({ code: -32603 });
  const usage = await c.agent.request<{ usage: { contextWindow: number } }>(
    "_ogma/context/usage",
    { sessionId },
  );
  expect(usage.usage.contextWindow).toBe(32000);
  await expect(
    c.agent.request("_ogma/changes/diff", { sessionId }),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(c.agent.request("_ogma/nope", {})).rejects.toMatchObject({
    code: -32601,
  });
}, 30_000);

it("shows a terminal that outlives the turn and stops it with terminal/cancel", async () => {
  const c = await connect();
  const { sessionId } = await c.newSession();
  await c.prompt(sessionId, "[terminal]");
  const asked = await c.until(() => c.permissions[0], "permission");
  expect(asked.params.subject).toMatchObject({
    type: "command",
    command: "sleep 600",
    cwd: c.cwd,
  });
  asked.answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
  const end = await c.idle(sessionId);
  const shown = c.of(sessionId, "terminal_update")[0]!;
  expect(shown).toMatchObject({
    command: "sleep 600",
    cwd: c.cwd,
    capabilities: { cancel: {} },
  });
  const terminalId = shown.terminalId as string;
  expect(end.background).toEqual([{ type: "terminal", terminalId }]);
  const call = c
    .of(sessionId, "tool_call_update")
    .find((u) => u.status === "completed")!;
  expect(call.content).toContainEqual({ type: "terminal", terminalId });
  await c.agent.request(acp.methods.agent.terminal.cancel, {
    sessionId,
    terminalId,
  });
  const exited = await c.until(
    () =>
      c
        .of(sessionId, "terminal_update")
        .find((u) => u.terminalId === terminalId && u.exitStatus),
    "exit",
  );
  expect(exited.capabilities).toBeNull();
  await expect(
    c.agent.request(acp.methods.agent.terminal.cancel, {
      sessionId,
      terminalId,
    }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);
