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
