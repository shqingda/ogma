// What a desktop client needs while a session works: withdrawing queued
// prompts, steering, per-session permission modes, and what the user said when
// answering a permission request.
import { afterEach, expect, it } from "vitest";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { OGMA_META } from "../packages/cli/src/acp-v2-ogma.ts";
import { cleanupAcp, connectV2, fixtureHome } from "./acp-fixture.ts";

afterEach(cleanupAcp);

const methods = acp.methods.agent;
const text = (value: string) => [{ type: "text" as const, text: value }];
type Client = Awaited<ReturnType<typeof connectV2>>;
const newSession = async (client: Client) =>
  (await client.agent.request(methods.session.new, { cwd: client.cwd }))
    .sessionId;
const userTexts = (client: Client, sessionId: string) =>
  client.of(sessionId, "user_message").map((u) => u.content[0].text as string);
const choose = (optionId: string, said?: Record<string, unknown>) =>
  ({
    outcome: { outcome: "selected", optionId },
    ...(said ? { _meta: { [OGMA_META]: said } } : {}),
  }) as acp.RequestPermissionResponse;
const idle = (client: Client, sessionId: string) =>
  client.until(
    () => client.of(sessionId, "state_update").at(-1)?.state === "idle",
    "idle",
  );

it("never runs a queued prompt whose request was cancelled", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  await client.agent.request(methods.session.prompt, {
    sessionId,
    prompt: text("[run echo hi]"),
  });
  // The first run stays open until its permission request is answered.
  const gate = await client.until(() => client.permissions[0], "permission");
  const withdraw = new AbortController();
  const queued = client.agent
    .request(
      methods.session.prompt,
      { sessionId, prompt: text("withdrawn") },
      { cancellationSignal: withdraw.signal },
    )
    .then(
      () => "ran",
      (error) => error.code,
    );
  const kept = client.agent.request(methods.session.prompt, {
    sessionId,
    prompt: text("kept"),
  });
  await new Promise((done) => setTimeout(done, 100));
  withdraw.abort();
  await new Promise((done) => setTimeout(done, 100));
  gate.answer(choose("reject_once"));
  await kept;
  await idle(client, sessionId);
  expect(userTexts(client, sessionId)).toEqual(["[run echo hi]", "kept"]);
  expect(await queued).toBe(-32800);
});

it("keeps a keyed prompt while another request still waits for it", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  await client.agent.request(methods.session.prompt, {
    sessionId,
    prompt: text("[run echo hi]"),
  });
  const gate = await client.until(() => client.permissions[0], "permission");
  const send = (signal?: AbortSignal) =>
    client.agent.request(
      methods.session.prompt,
      { sessionId, prompt: text("once"), idempotencyKey: "k" },
      signal ? { cancellationSignal: signal } : {},
    );
  const first = new AbortController();
  const dropped = send(first.signal).catch((error) => error.code);
  const retry = send();
  await new Promise((done) => setTimeout(done, 100));
  first.abort();
  expect(await dropped).toBe(-32800);
  gate.answer(choose("reject_once"));
  const { messageId } = await retry;
  await idle(client, sessionId);
  expect(
    client
      .of(sessionId, "user_message")
      .filter((u) => u.messageId === messageId)
      .map((u) => u.content[0].text),
  ).toEqual(["once"]);
  expect(userTexts(client, sessionId)).toEqual(["[run echo hi]", "once"]);
});

const steered = (client: Client) =>
  client.extensions
    .filter((e) => e.method === "_ogma/session/steered")
    .map((e) => e.params as Record<string, unknown>);

it("steers a running session and says when the message entered", async () => {
  const client = await connectV2();
  expect((client.init.capabilities!._meta as any)[OGMA_META].methods).toContain(
    "_ogma/session/steer",
  );
  const sessionId = await newSession(client);
  await client.agent.request(methods.session.prompt, {
    sessionId,
    prompt: text("[batch echo one|echo two]"),
  });
  const gate = await client.until(() => client.permissions[0], "permission");
  const { steeringId } = (await client.agent.request("_ogma/session/steer", {
    sessionId,
    text: "look here instead",
  })) as { steeringId: string };
  // Queued behind the running tool, not yet part of the conversation.
  expect(steered(client)).toEqual([]);
  expect(userTexts(client, sessionId)).toHaveLength(1);
  gate.answer(choose("allow_once"));
  await client.until(() => steered(client).length > 0, "steered");
  const entered = client.of(sessionId, "user_message").at(-1)!;
  expect(entered.content[0].text).toBe("look here instead");
  expect(steered(client)).toEqual([
    { sessionId, steeringId, state: "inserted", messageId: entered.messageId },
  ]);
  await idle(client, sessionId);
  // The second call of the batch was skipped, so it never asked.
  expect(client.permissions).toHaveLength(1);
  expect(client.of(sessionId, "agent_message").at(-1)!.content[0].text).toBe(
    "echo: look here instead",
  );
});

it("refuses to steer an idle session and reports an unused message", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  const steer = (value: string) =>
    client.agent.request("_ogma/session/steer", {
      sessionId,
      text: value,
    }) as Promise<{ steeringId: string }>;
  await expect(steer("too early")).rejects.toMatchObject({ code: -32600 });
  await expect(steer("  ")).rejects.toMatchObject({ code: -32602 });
  await client.turn(sessionId, "hello");
  await expect(steer("too late")).rejects.toMatchObject({ code: -32600 });

  await client.agent.request(methods.session.prompt, {
    sessionId,
    prompt: text("[run echo hi]"),
  });
  await client.until(() => client.permissions[0], "permission");
  const { steeringId } = await steer("never used");
  await client.agent.notify(methods.session.cancel, { sessionId });
  await client.until(() => steered(client).length > 0, "steered");
  expect(steered(client)).toEqual([
    { sessionId, steeringId, state: "discarded" },
  ]);
  await idle(client, sessionId);
  expect(await client.turn(sessionId, "next")).toBe("echo: next");
  expect(userTexts(client, sessionId)).not.toContain("never used");
  expect(userTexts(client, sessionId)).not.toContain("too late");
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const setMode = (client: Client, sessionId: string, value: string) =>
  client.agent.request(methods.session.setConfigOption, {
    sessionId,
    configId: "mode",
    type: "id",
    value,
  });
const modeIn = (options: acp.SessionConfigOption[]) =>
  options.find((o) => o.configId === "mode");

it("keeps Full Access, and leaving the sandbox, to the session that chose it", async () => {
  const client = await connectV2();
  const a = await newSession(client);
  const b = await newSession(client);
  const { configOptions } = await setMode(client, a, "full");
  expect(modeIn(configOptions)).toMatchObject({ currentValue: "full" });
  expect(client.of(b, "config_option_update")).toEqual([]);

  // Outside the workspace: only an unsandboxed command can write there.
  const fromA = join(client.root, "from-a.txt");
  const fromB = join(client.root, "from-b.txt");
  await client.turn(a, `[run echo a > ${fromA}]`);
  expect(client.permissions).toHaveLength(0);
  expect(await exists(fromA)).toBe(true);

  const reply = client.turn(b, `[run echo b > ${fromB}]`);
  const asked = await client.until(() => client.permissions[0], "permission");
  expect(asked.params.sessionId).toBe(b);
  expect(asked.params.description).toContain("workspace sandbox");
  // Allowing the sandboxed command does not take it out of the sandbox.
  asked.answer(choose("allow_once"));
  await reply;
  expect(await exists(fromB)).toBe(false);

  // The workspace's saved default, which the TUI reads, is untouched.
  expect(await exists(join(client.home, "permissions.json"))).toBe(false);
  // Closing forgets the choice.
  await client.agent.request(methods.session.close, { sessionId: a });
  const resumed = await client.agent.request(methods.session.resume, {
    sessionId: a,
    cwd: client.cwd,
  });
  expect(modeIn(resumed.configOptions!)).toMatchObject({ currentValue: "ask" });
}, 30_000);

it("applies a mode changed during a run to the next command", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  const loose = join(client.root, "loose.txt");
  const reply = client.turn(sessionId, `[batch echo one|echo x > ${loose}]`);
  const asked = await client.until(() => client.permissions[0], "permission");
  await setMode(client, sessionId, "full");
  // A question already asked still needs its answer.
  expect(asked.signal.aborted).toBe(false);
  asked.answer(choose("allow_once"));
  await reply;
  expect(client.permissions).toHaveLength(1);
  expect(await exists(loose)).toBe(true);

  // And back: the second command is sandboxed again.
  const tight = join(client.root, "tight.txt");
  const again = client.turn(sessionId, `[batch sleep 1|echo x > ${tight}]`);
  await client.until(
    () => client.of(sessionId, "state_update").at(-1)?.state === "running",
    "running",
  );
  await setMode(client, sessionId, "ask");
  await again;
  expect(await exists(tight)).toBe(false);
}, 30_000);

it("has a subagent follow its own parent's mode", async () => {
  const client = await connectV2();
  const a = await newSession(client);
  const b = await newSession(client);
  await setMode(client, a, "full");
  const fromA = join(client.root, "child-a.txt");
  const fromB = join(client.root, "child-b.txt");
  await client.turn(a, `[child echo a > ${fromA}]`);
  expect(client.permissions).toHaveLength(0);
  expect(await exists(fromA)).toBe(true);
  const reply = client.turn(b, `[child echo b > ${fromB}]`);
  const asked = await client.until(() => client.permissions[0], "permission");
  asked.answer(choose("reject_once"));
  await reply;
  expect(await exists(fromB)).toBe(false);
}, 30_000);

/** Answers the next permission request of one turn; the model's reply. */
const answered = async (
  client: Client,
  sessionId: string,
  prompt: string,
  response: acp.RequestPermissionResponse,
) => {
  const from = client.permissions.length;
  const reply = client.turn(sessionId, prompt);
  const asked = await client.until(
    () => client.permissions[from],
    "permission",
  );
  asked.answer(response);
  await reply;
  expect(client.permissions).toHaveLength(from + 1);
  return asked;
};
const lastResult = (client: Client, sessionId: string) => {
  const end = client
    .of(sessionId, "tool_call_update")
    .filter((u) => ["completed", "failed"].includes(u.status))
    .at(-1)!;
  return {
    status: end.status,
    text: end.content.find((c: any) => c.type === "content")?.content.text,
  };
};

it("tells the model why the user refused", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  const asked = await answered(
    client,
    sessionId,
    "[run touch refused.txt]",
    choose("reject_once", { reason: "use the Makefile", command: "true" }),
  );
  expect(asked.params._meta?.[OGMA_META]).toEqual({
    accepts: ["reason", "command"],
  });
  expect(lastResult(client, sessionId)).toEqual({
    status: "failed",
    text: "Permission denied. The user said: use the Makefile",
  });
  expect(await exists(join(client.cwd, "refused.txt"))).toBe(false);
  // Without a reason, as before.
  await answered(client, sessionId, "[run ls]", choose("reject_once"));
  expect(lastResult(client, sessionId).text).toBe("Permission denied");
}, 30_000);

it("runs the command the user wrote instead of the one asked about", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  await answered(
    client,
    sessionId,
    "[run touch original.txt]",
    choose("allow_once", { command: "touch changed.txt" }),
  );
  expect(await exists(join(client.cwd, "original.txt"))).toBe(false);
  expect(await exists(join(client.cwd, "changed.txt"))).toBe(true);
  expect(lastResult(client, sessionId).text).toContain(
    "[The user changed the command to: touch changed.txt]",
  );
  expect(
    client
      .of(sessionId, "tool_call_update")
      .filter((u) => u.rawInput)
      .at(-1),
  ).toMatchObject({ rawInput: { command: "touch changed.txt" } });

  await answered(
    client,
    sessionId,
    "[pty touch original.txt]",
    choose("allow_once", { command: "touch from-terminal.txt; sleep 30" }),
  );
  expect(client.of(sessionId, "terminal_update")[0]).toMatchObject({
    command: "touch from-terminal.txt; sleep 30",
  });
  expect(await exists(join(client.cwd, "original.txt"))).toBe(false);
}, 30_000);

it("does not let approval carry a changed command past the rules", async () => {
  const where = await fixtureHome();
  const config = join(where.home, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      ...JSON.parse(await readFile(config, "utf8")),
      hooks: [
        {
          event: "tool.before",
          matcher: "shell",
          command: "if grep -q forbidden; then echo not here >&2; exit 2; fi",
        },
      ],
    }),
  );
  const client = await connectV2({ where });
  const sessionId = await newSession(client);
  const change = (command: unknown, option = "allow_once") =>
    answered(
      client,
      sessionId,
      "[run touch original.txt]",
      choose(option, { command }),
    );

  // A hook that forbids the command still blocks it.
  await change("touch forbidden.txt");
  expect(lastResult(client, sessionId)).toMatchObject({ status: "failed" });
  expect(lastResult(client, sessionId).text).toContain(
    "Blocked by a tool.before hook",
  );
  expect(await exists(join(client.cwd, "forbidden.txt"))).toBe(false);

  // The sandbox still applies.
  const outside = join(client.root, "outside.txt");
  await change(`echo x > ${outside}`);
  expect(lastResult(client, sessionId).status).toBe("failed");
  expect(await exists(outside)).toBe(false);

  // A command that cannot be used denies; the original never runs instead.
  for (const unusable of ["  ", 7, null, "x".repeat(16_001)]) {
    await change(unusable);
    expect(lastResult(client, sessionId).status).toBe("failed");
  }
  expect(await exists(join(client.cwd, "original.txt"))).toBe(false);

  // Nor does it apply to a tool without a command.
  const asked = await answered(
    client,
    sessionId,
    "write text",
    choose("allow_once", { command: "true" }),
  );
  expect(asked.params._meta?.[OGMA_META]).toEqual({ accepts: ["reason"] });
  expect(await exists(join(client.cwd, "out.txt"))).toBe(false);
}, 60_000);

it("remembers the changed command for the session, not the original", async () => {
  const client = await connectV2();
  const sessionId = await newSession(client);
  const remember = (command: string) =>
    answered(
      client,
      sessionId,
      "[run touch original.txt]",
      choose("allow_session", { command }),
    );
  await remember("echo changed");
  await client.turn(sessionId, "[run echo changed]");
  expect(client.permissions).toHaveLength(1);
  // The original is asked about again, and so is a command that must be
  // approved every time.
  await remember("cat .env");
  await answered(client, sessionId, "[run cat .env]", choose("reject_once"));
}, 30_000);

it("goes back from a chosen mode to asking before every change", async () => {
  const client = await connectV2();
  const a = await newSession(client);
  await setMode(client, a, "full");
  const { configOptions } = await client.agent.request<{
    configOptions: acp.SessionConfigOption[];
  }>("_ogma/session/clear_mode", { sessionId: a });
  expect(modeIn(configOptions)).toMatchObject({ currentValue: "ask" });
  // Unlike the chosen "ask", this asks for a sandboxed command too.
  await client.agent.request(methods.session.prompt, {
    sessionId: a,
    prompt: text("[run echo hi]"),
  });
  const asked = await client.until(() => client.permissions[0], "permission");
  asked.answer(choose("reject_once"));
  await idle(client, a);
}, 30_000);

it("branches a session into another folder", async () => {
  const client = await connectV2();
  const a = await newSession(client);
  await client.turn(a, "hello there");
  const cwd = join(client.root, "elsewhere");
  await mkdir(cwd);
  const { sessionId } = await client.agent.request<{ sessionId: string }>(
    "_ogma/session/fork",
    { sessionId: a, cwd },
  );
  await expect(
    client.agent.request(methods.session.resume, {
      sessionId,
      cwd: client.cwd,
    }),
  ).rejects.toBeDefined();
  await client.agent.request(methods.session.resume, { sessionId, cwd });
  const { points } = await client.agent.request<{
    points: { text: string }[];
  }>("_ogma/session/fork_points", { sessionId });
  expect(points.map((p) => p.text)).toEqual(["hello there"]);
}, 30_000);

it("turns Plan mode on and off as a config option", async () => {
  const client = await connectV2();
  const a = await newSession(client);
  const plan = async (value: string) =>
    (
      await client.agent.request(methods.session.setConfigOption, {
        sessionId: a,
        configId: "plan",
        type: "id",
        value,
      })
    ).configOptions.find((o) => o.configId === "plan");
  expect(await plan("on")).toMatchObject({ currentValue: "on" });
  await client.turn(a, "[run echo hi]");
  // Commands are out of reach, not asked about.
  expect(client.permissions).toHaveLength(0);
  expect(await plan("off")).toMatchObject({ currentValue: "off" });
}, 30_000);

it("has the client run its hooks around every tool", async () => {
  const asked: any[] = [];
  let answer: (params: any) => unknown = () => ({});
  const client = await connectV2({
    hooks: (params) => {
      asked.push(params);
      return answer(params);
    },
  });
  const sessionId = await newSession(client);
  await setMode(client, sessionId, "full");
  const file = join(client.cwd, "ran.txt");
  const run = `[run touch ${file}]`;

  answer = () => ({ block: "not here" });
  await client.turn(sessionId, run);
  expect(lastResult(client, sessionId).text).toContain("not here");
  expect(asked).toEqual([
    {
      sessionId,
      event: "tool.before",
      tool: "shell",
      arguments: expect.objectContaining({ command: `touch ${file}` }),
    },
  ]);

  // A client that fails, or answers something else, has not let the tool run.
  answer = () => {
    throw Error("hooks are broken");
  };
  await client.turn(sessionId, run);
  answer = () => ({ block: true });
  await client.turn(sessionId, run);
  expect(await exists(file)).toBe(false);

  answer = ({ event }) => (event === "tool.after" ? { note: "well done" } : {});
  await client.turn(sessionId, run);
  expect(await exists(file)).toBe(true);
  expect(lastResult(client, sessionId).text).toContain("well done");
  expect(asked.at(-1)).toMatchObject({
    event: "tool.after",
    result: { isError: false },
  });

  // A subagent's calls are its top session's.
  asked.length = 0;
  await client.turn(sessionId, `[child touch ${file}]`);
  expect(asked.filter((a) => a.tool === "shell")).toHaveLength(2);
  expect(new Set(asked.map((a) => a.sessionId))).toEqual(new Set([sessionId]));
}, 30_000);
