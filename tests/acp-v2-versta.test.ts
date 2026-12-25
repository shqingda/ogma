// The gaps Versta needs filled (docs/specs/versta-gap.md): titles, model
// fallback on an exhausted quota, rewinding a turn's code, resource listing.
import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import {
  ProviderError,
  unavailable,
} from "../packages/provider/src/transport/http.ts";
import { cleanupAcp, connectV2, fixtureHome } from "./acp-fixture.ts";

afterEach(cleanupAcp);

const allow = {
  outcome: { outcome: "selected" as const, optionId: "allow_once" },
};

it("titles a session after its first turn and on request", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await c.turn(sessionId, "hello there");
  const info = await c.until(
    () =>
      c
        .of(sessionId, "session_info_update")
        .find((u) => u.title === "Fixture title"),
    "title",
  );
  expect(info.title).toBe("Fixture title");
  const listed = await c.agent.request(acp.methods.agent.session.list, {
    cwd: c.cwd,
  });
  expect(listed.sessions[0]?.title).toBe("Fixture title");

  // A title the client set is not replaced by a later turn.
  await c.agent.request(acp.methods.agent.session.setTitle, {
    sessionId,
    title: "Mine",
  });
  const before = c.of(sessionId, "session_info_update").length;
  await c.turn(sessionId, "again");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(
    c
      .of(sessionId, "session_info_update")
      .slice(before)
      .filter((u) => u.title !== "Mine"),
  ).toEqual([]);

  // Asked for, it is generated again.
  expect(await c.agent.request("_ogma/session/retitle", { sessionId })).toEqual(
    { title: "Fixture title" },
  );
}, 30_000);

it("refuses to title a session with no conversation", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await expect(
    c.agent.request("_ogma/session/retitle", { sessionId }),
  ).rejects.toMatchObject({ code: -32600 });
});

it("falls back when the quota is used up, and says so", async () => {
  const place = await fixtureHome();
  await writeFile(
    join(place.home, "config.json"),
    JSON.stringify({
      plugins: [{ path: "fixture.mjs", trusted: true }],
      fallback: ["fixture/m"],
    }),
  );
  const c = await connectV2({ where: place, provider: "spent", model: "x" });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  expect(await c.turn(sessionId, "hi")).toBe("echo: hi");
  await c.until(() => c.extensions.length > 0, "fallback notification");
  expect(c.extensions).toEqual([
    {
      method: "_ogma/session/fallback",
      params: { sessionId, model: "fixture/m" },
    },
  ]);
}, 30_000);

it("says that a failed request is tried again", async () => {
  const c = await connectV2({ provider: "flaky", model: "x" });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  expect(await c.turn(sessionId, "hi")).toBe("back");
  await c.until(() => c.extensions.length > 0, "retry notification");
  expect(c.extensions[0]).toEqual({
    method: "_ogma/session/retry",
    params: { sessionId, attempt: 1, delayMs: 5, error: "503 busy" },
  });
}, 30_000);

it("counts payment and quota errors as unavailable", () => {
  expect(unavailable(new ProviderError("payment required", 402))).toBe(true);
  expect(
    unavailable(new ProviderError("You exceeded your current quota", 400)),
  ).toBe(true);
  expect(unavailable(new ProviderError("bad request", 400))).toBe(false);
  expect(unavailable(new ProviderError("invalid api key", 401))).toBe(false);
});

it("rewinds the code of the turns from a prompt on", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  const write = async (text: string) => {
    const reply = c.turn(sessionId, `write ${text}`);
    (
      await c.until(
        () =>
          c.permissions.at(-1)?.signal.aborted === false &&
          c.permissions.at(-1),
        "permission",
      )
    ).answer(allow);
    await reply;
    c.permissions.length = 0;
  };
  await write("one");
  await write("two");
  const out = join(c.cwd, "out.txt");
  expect(await readFile(out, "utf8")).toBe("two");
  const { points } = await c.agent.request<{
    points: Array<{ seq: number; text: string }>;
  }>("_ogma/session/fork_points", { sessionId });
  const second = points.find((point) => point.text === "write two")!;
  const first = points.find((point) => point.text === "write one")!;

  await expect(
    c.agent.request("_ogma/session/rewind", {
      sessionId,
      beforeSeq: second.seq + 1,
      action: "code",
    }),
  ).rejects.toMatchObject({ code: -32602 });

  const code = await c.agent.request<{ rolledBack: string[] }>(
    "_ogma/session/rewind",
    { sessionId, beforeSeq: second.seq, action: "code" },
  );
  expect(code.rolledBack).toHaveLength(1);
  expect(await readFile(out, "utf8")).toBe("one");

  const both = await c.agent.request<{
    rolledBack: string[];
    sessionId: string;
  }>("_ogma/session/rewind", {
    sessionId,
    beforeSeq: first.seq,
    action: "both",
  });
  expect(both.rolledBack).toHaveLength(1);
  expect(existsSync(out)).toBe(false);
  expect(both.sessionId).not.toBe(sessionId);
}, 40_000);

it("lists skills, roles, prompt templates, hooks and MCP servers", async () => {
  const place = await fixtureHome();
  await mkdir(join(place.home, "agents"));
  await writeFile(
    join(place.home, "agents", "reviewer.md"),
    "---\ndescription: Reviews diffs\nmodel: fixture/m\n---\nReview carefully.\n",
  );
  await mkdir(join(place.home, "prompts"));
  await writeFile(
    join(place.home, "prompts", "ship.md"),
    "---\ndescription: Ship it\n---\nShip $ARGUMENTS\n",
  );
  await writeFile(
    join(place.home, "config.json"),
    JSON.stringify({
      plugins: [{ path: "fixture.mjs", trusted: true }],
      hooks: [{ event: "run.end", command: "true" }],
      mcpServers: {
        docs: { command: "/bin/echo", args: ["x"], env: { TOKEN: "secret" } },
      },
    }),
  );
  const c = await connectV2({ where: place });
  const listed = await c.agent.request<Record<string, any>>(
    "_ogma/resources/list",
    {},
  );
  expect(listed.roles).toEqual([
    expect.objectContaining({
      name: "reviewer",
      description: "Reviews diffs",
      model: "fixture/m",
    }),
  ]);
  expect(listed.promptTemplates).toContainEqual({
    name: "ship",
    description: "Ship it",
  });
  expect(listed.hooks).toEqual([{ event: "run.end", command: "true" }]);
  expect(listed.mcpServers).toEqual([
    { name: "docs", command: "/bin/echo", args: ["x"] },
  ]);
  expect(JSON.stringify(listed)).not.toContain("secret");
  expect(await c.agent.request("_ogma/resources/reload", {})).toEqual({});
  await expect(
    c.agent.request("_ogma/resources/list", { cwd: "relative" }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("loads the skills a client manages and leaves out the disabled ones", async () => {
  const place = await fixtureHome();
  const skill = async (folder: string, name: string, description: string) => {
    const directory = join(folder, name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n`,
    );
    return directory;
  };
  const found = join(place.cwd, ".agents/skills");
  await skill(found, "keep", "found");
  await skill(found, "both", "found");
  await skill(found, "off", "found");
  const directories = [
    await skill(join(place.home, "managed"), "both", "managed"),
    await skill(join(place.home, "managed"), "extra", "managed"),
  ];
  const c = await connectV2({ where: place });
  const listed = async () => {
    const { skills } = await c.agent.request<{
      skills: { name: string; description: string }[];
    }>("_ogma/resources/list", { cwd: place.cwd });
    const names = ["keep", "both", "off", "extra"];
    return skills
      .filter((s) => names.includes(s.name))
      .map((s) => `${s.name}: ${s.description}`)
      .sort();
  };
  const reload = (params: object) =>
    c.agent.request("_ogma/resources/reload", { cwd: place.cwd, ...params });
  expect(await listed()).toEqual(["both: found", "keep: found", "off: found"]);
  await reload({ skills: { directories, disabled: ["off"] } });
  const managed = ["both: managed", "extra: managed", "keep: found"];
  expect(await listed()).toEqual(managed);
  // Reloading without them keeps what the client set.
  await reload({});
  expect(await listed()).toEqual(managed);
  await reload({ skills: { directories: [], disabled: [] } });
  expect(await listed()).toEqual(["both: found", "keep: found", "off: found"]);
  await expect(
    reload({ skills: { directories: ["relative"], disabled: [] } }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("lists other accounts and checks their labels", async () => {
  const c = await connectV2();
  const listed = await c.agent.request<{ accounts: unknown[] }>(
    "_ogma/accounts/list",
    {},
  );
  expect(listed.accounts).toEqual([]);
  for (const account of ["default", "Work", "a--b"])
    await expect(
      c.agent.request("_ogma/accounts/login", {
        providerId: "openai",
        method: "api_key",
        account,
      }),
    ).rejects.toMatchObject({ code: -32602 });
});

it("sets the subagent and light models", async () => {
  const c = await connectV2();
  expect(await c.agent.request("_ogma/settings/get", {})).toEqual({
    subagentModel: null,
    lightModel: null,
    fallback: [],
  });
  await expect(
    c.agent.request("_ogma/settings/set", { lightModel: "no-slash" }),
  ).rejects.toMatchObject({ code: -32602 });
  expect(
    await c.agent.request("_ogma/settings/set", {
      subagentModel: "light/l",
      lightModel: "light/l",
    }),
  ).toEqual({ subagentModel: "light/l", lightModel: "light/l", fallback: [] });
  const config = JSON.parse(
    await readFile(join(c.home, "config.json"), "utf8"),
  );
  expect(config).toMatchObject({
    subagentModel: "light/l",
    lightModel: "light/l",
    plugins: [{ path: "fixture.mjs", trusted: true }],
  });

  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  // The child runs on the subagent model; the session keeps its own.
  expect(await c.turn(sessionId, "[delegate]")).toContain("light: child task");
  // Titles and suggestions use the light model.
  expect(await c.agent.request("_ogma/session/retitle", { sessionId })).toEqual(
    { title: "Light title" },
  );
  expect(await c.agent.request("_ogma/session/suggest", { sessionId })).toEqual(
    { suggestion: null },
  );
  // Side questions use the session's model.
  const { answer } = await c.agent.request<{ answer: string }>(
    "_ogma/session/side_question",
    { sessionId, question: "why?" },
  );
  expect(answer).toMatch(/^side: /);

  expect(
    await c.agent.request("_ogma/settings/set", {
      subagentModel: null,
      lightModel: null,
    }),
  ).toEqual({ subagentModel: null, lightModel: null, fallback: [] });
  expect(await c.agent.request("_ogma/session/retitle", { sessionId })).toEqual(
    { title: "Fixture title" },
  );
}, 40_000);

it("suggests the next prompt and answers a side question aside", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  expect(await c.agent.request("_ogma/session/suggest", { sessionId })).toEqual(
    { suggestion: null },
  );
  await c.turn(sessionId, "fix the parser");
  expect(await c.agent.request("_ogma/session/suggest", { sessionId })).toEqual(
    { suggestion: "run the tests" },
  );

  const { points: before } = await c.agent.request<{ points: unknown[] }>(
    "_ogma/session/fork_points",
    { sessionId },
  );
  const { answer } = await c.agent.request<{ answer: string }>(
    "_ogma/session/side_question",
    { sessionId, question: "which file was it?" },
  );
  expect(answer).toContain("user: fix the parser");
  expect(answer).toContain("Side question: which file was it?");
  // Nothing was added to the session.
  const { points: after } = await c.agent.request<{ points: unknown[] }>(
    "_ogma/session/fork_points",
    { sessionId },
  );
  expect(after).toEqual(before);
  await expect(
    c.agent.request("_ogma/session/side_question", { sessionId, question: "" }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("lists and creates git worktrees", async () => {
  const c = await connectV2();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: c.cwd, encoding: "utf8" });
  await expect(
    c.agent.request("_ogma/worktree/list", { cwd: c.cwd }),
  ).rejects.toMatchObject({ code: -32600 });
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "start",
  );

  const created = await c.agent.request<{
    path: string;
    branch: string;
    created: boolean;
  }>("_ogma/worktree/create", { cwd: c.cwd, name: "feature/x" });
  expect(created).toEqual({
    path: join(c.root, "work-feature-x"),
    branch: "feature/x",
    created: true,
  });
  expect(existsSync(created.path)).toBe(true);
  const { worktrees } = await c.agent.request<{
    worktrees: Array<{ path: string; branch?: string }>;
  }>("_ogma/worktree/list", { cwd: c.cwd });
  expect(worktrees.map(({ path, branch }) => ({ path, branch }))).toEqual([
    { path: c.cwd, branch: "main" },
    { path: created.path, branch: "feature/x" },
  ]);
  await expect(
    c.agent.request("_ogma/worktree/create", { cwd: c.cwd, name: "../up" }),
  ).rejects.toMatchObject({ code: -32600 });
  await expect(
    c.agent.request("_ogma/worktree/create", { cwd: "rel", name: "x" }),
  ).rejects.toMatchObject({ code: -32602 });

  // A session in the new worktree works there.
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: created.path,
  });
  expect(await c.turn(sessionId, "hi")).toBe("echo: hi");
}, 30_000);

/** The text a resumed session replays, oldest first, as `role: text`. */
async function replay(
  c: Awaited<ReturnType<typeof connectV2>>,
  sessionId: string,
) {
  const from = c.updates.length;
  await c.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd: c.cwd,
    replayFrom: { type: "start" },
  });
  return c.updates
    .slice(from)
    .filter(
      (u) =>
        u.sessionId === sessionId &&
        ["user_message", "agent_message"].includes(u.update.sessionUpdate),
    )
    .map((u) => String(u.update.content[0].text));
}

it("compacts with the light model, or the session's when there is none", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await c.turn(sessionId, "keep this goal");
  const compact = async () => {
    const next = await c.agent.request<{ sessionId: string }>(
      "_ogma/session/compact",
      { sessionId },
    );
    return (await replay(c, next.sessionId)).join("\n");
  };
  expect(await compact()).toContain("Fixture summary of keep this goal");
  await c.agent.request("_ogma/settings/set", { lightModel: "light/l" });
  expect(await compact()).toContain("Light summary of keep this goal");
  // A light model that fails does not keep the session from compacting.
  await c.agent.request("_ogma/settings/set", { lightModel: "spent/x" });
  expect(await compact()).toContain("Fixture summary of keep this goal");
  expect(c.served.stderr.join("")).toContain("lightModel could not summarize");
}, 40_000);

it("uses the light model for automatic compaction", async () => {
  const c = await connectV2();
  await c.agent.request("_ogma/settings/set", { lightModel: "light/l" });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  // The prompt and its echo fill most of the fixture's 32000-token window.
  await c.turn(sessionId, "- ".repeat(4500));
  expect(c.of(sessionId, "compaction_update")).toEqual([]);
  expect(await c.turn(sessionId, "next")).toBe("echo: next");
  const done = c
    .of(sessionId, "compaction_update")
    .find((u) => u.status === "completed");
  expect(done?.summary[0].text).toContain("Light summary of");
}, 40_000);

it("rewinds to a prompt and summarizes what followed", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await c.turn(sessionId, "first");
  const write = c.turn(sessionId, "write kept");
  (await c.until(() => c.permissions.at(-1), "permission")).answer(allow);
  await write;
  await c.turn(sessionId, "third");
  const before = await replay(c, sessionId);
  const { points } = await c.agent.request<{
    points: Array<{ seq: number; text: string }>;
  }>("_ogma/session/fork_points", { sessionId });
  const from = points.find((point) => point.text === "write kept")!;

  await expect(
    c.agent.request("_ogma/session/rewind", {
      sessionId,
      beforeSeq: from.seq + 1,
      action: "summarize",
    }),
  ).rejects.toMatchObject({ code: -32602 });

  const result = await c.agent.request<{
    rolledBack: string[];
    sessionId: string;
  }>("_ogma/session/rewind", {
    sessionId,
    beforeSeq: from.seq,
    action: "summarize",
  });
  expect(result.rolledBack).toEqual([]);
  expect(result.sessionId).not.toBe(sessionId);
  // The earlier turn stays word for word; the rest is one summary.
  const after = await replay(c, result.sessionId);
  expect(after).toHaveLength(3);
  expect(after.slice(0, 2)).toEqual(["first", "echo: first"]);
  expect(after[2]).toMatch(/^Summary of what followed/);
  expect(after[2]).toContain("Fixture summary of write kept, third");
  // Files and the original session are as they were.
  expect(await readFile(join(c.cwd, "out.txt"), "utf8")).toBe("kept");
  expect(await replay(c, sessionId)).toEqual(before);
  expect(await c.turn(result.sessionId, "go on")).toBe("echo: go on");
}, 40_000);

it("streams a side question's answer and stops when cancelled", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  const chunks = (questionId: string) =>
    c.extensions
      .map((n) => n.params as Record<string, string>)
      .filter((params) => params.questionId === questionId);

  // Every piece arrives before the whole answer does.
  const { answer } = await c.agent.request<{ answer: string }>(
    "_ogma/session/side_question",
    { sessionId, question: "why?", questionId: "q1" },
  );
  expect(chunks("q1").length).toBeGreaterThan(1);
  expect(chunks("q1").every((chunk) => chunk.sessionId === sessionId)).toBe(
    true,
  );
  expect(
    chunks("q1")
      .map((chunk) => chunk.text)
      .join(""),
  ).toBe(answer);

  // Without an id the answer comes only in the response.
  const sent = c.extensions.length;
  await c.agent.request("_ogma/session/side_question", {
    sessionId,
    question: "why?",
  });
  expect(c.extensions).toHaveLength(sent);

  const stop = new AbortController();
  const asked = c.agent.request(
    "_ogma/session/side_question",
    { sessionId, question: "[hang]", questionId: "q2" },
    { cancellationSignal: stop.signal, stopWaitingOnCancel: false },
  );
  const refused = expect(asked).rejects.toMatchObject({ code: -32800 });
  await c.until(() => chunks("q2").length > 0, "first piece");
  stop.abort();
  await refused;
  expect(chunks("q2")).toHaveLength(1);
}, 30_000);

it("counts side questions toward the spend cap", async () => {
  const place = await fixtureHome();
  await writeFile(
    join(place.home, "config.json"),
    JSON.stringify({
      plugins: [{ path: "fixture.mjs", trusted: true }],
      budget: { dailyUsd: 0.4 },
    }),
  );
  const c = await connectV2({ where: place });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  const ask = () =>
    c.agent.request("_ogma/session/side_question", {
      sessionId,
      question: "why?",
    });
  await ask(); // The fixture charges $0.50.
  // The reason is in the error's data.
  await expect(ask()).rejects.toMatchObject({ code: -32603 });
}, 30_000);

it("requires the exact current proposal and prepares execution without sending it", async () => {
  const c = await connectV2();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await c.agent.request(acp.methods.agent.session.setConfigOption, {
    sessionId,
    configId: "plan",
    type: "id",
    value: "on",
  });
  const read = () =>
    c.agent.request<{ plan: { id: string } }>("_ogma/plan/get", { sessionId });
  await c.turn(sessionId, "[propose]");
  const first = await read();
  await c.turn(sessionId, "[propose]");
  const next = await read();
  const approve = (planId: string) =>
    c.agent.request("_ogma/plan/approve", { sessionId, planId });
  await expect(approve(first.plan.id)).rejects.toThrow(/Plan changed/);
  expect(await approve(next.plan.id)).toMatchObject({
    prompt: expect.stringContaining(next.plan.id),
  });
  expect(await read()).toMatchObject({
    active: false,
    progress: { steps: [{ text: "Check the file", status: "pending" }] },
  });
});
