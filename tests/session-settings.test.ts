import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  realpath,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, isAbsolute, join } from "node:path";
import { cliBin } from "./helpers/cli.ts";
import { Runtime } from "../packages/runtime/src/index.ts";
import { selectInitialSession } from "../packages/cli/src/startup.ts";
import { openModelControl } from "../packages/tui/src/model-settings.ts";
import {
  loadTuiPreferences,
  saveTuiPreferences,
  defaultTuiPreferences,
} from "../packages/tui/src/preferences.ts";
import { openSessions } from "../packages/tui/src/sessions.ts";
import { openGeneralSettings } from "../packages/tui/src/general-settings.ts";
import { ModelPanel } from "../packages/tui/src/model-panel.ts";
import type { ModelSelection } from "../packages/core/src/types.ts";
import type { OgmaView } from "../packages/tui/src/index.ts";
import type { ProviderCatalog } from "../packages/provider/src/catalog.ts";

// Exercise the real provider adapter. Replace only catalog and network I/O:
// requests to api.openai.com are answered offline and recorded.
const capture = vi.hoisted(() => ({
  requests: [] as { headers: Headers; body: any }[],
  native: false,
}));
// Any OpenAI model id is served, so tests can name models that are not in the table.
vi.mock("../packages/provider/src/models.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/provider/src/models.ts")>();
  return {
    ...actual,
    builtinModel: (provider: string, id: string) =>
      provider === "openai"
        ? {
            id,
            name: id,
            provider,
            api: "openai-responses" as const,
            baseUrl: "https://api.openai.com/v1",
            contextWindow: 128000,
            maxTokens: 8192,
            reasoning: true,
            input: ["text" as const],
            thinkingLevelMap: {
              off: "none",
              low: "low",
              medium: "medium",
              high: "high",
              max: null,
            },
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }
        : actual.builtinModel(provider, id),
  };
});
vi.mock("../packages/provider/src/index.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/provider/src/index.ts")>();
  return {
    ...actual,
    createProvider: async (
      options: Parameters<typeof actual.createProvider>[0],
    ) => actual.createProvider({ ...options, apiKey: "sk-offline-test" }),
  };
});
const realFetch = globalThis.fetch;
const sseEvent = (event: Record<string, unknown>) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const summary = "A short reasoning summary.";
const offlineReply = [
  { type: "response.created", response: { id: "resp_offline" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "reasoning", id: "rs_0", summary: [] },
  },
  {
    type: "response.reasoning_summary_text.delta",
    output_index: 0,
    delta: summary,
  },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      type: "reasoning",
      id: "rs_0",
      summary: [{ type: "summary_text", text: summary }],
    },
  },
  {
    type: "response.output_item.added",
    output_index: 1,
    item: { type: "message", id: "msg_1", role: "assistant", content: [] },
  },
  {
    type: "response.output_text.delta",
    output_index: 1,
    delta: "Saved goal and decisions.",
  },
  {
    type: "response.output_item.done",
    output_index: 1,
    item: {
      type: "message",
      id: "msg_1",
      role: "assistant",
      content: [{ type: "output_text", text: "Saved goal and decisions." }],
    },
  },
  {
    type: "response.completed",
    response: {
      id: "resp_offline",
      status: "completed",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  },
]
  .map(sseEvent)
  .join("");
beforeEach(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.openai.com/"))
      return realFetch(input, init);
    capture.requests.push({
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    if (capture.native)
      return Response.json(
        {
          error: {
            message: "Offline request captured",
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    return new Response(offlineReply, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;
});
const runtimes: Runtime[] = [];
const folders: string[] = [];
afterEach(async () => {
  globalThis.fetch = realFetch;
  capture.native = false;
  capture.requests.length = 0;
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "ogma-session-settings-"));
  folders.push(home);
  const cwd = join(home, "workspace");
  await mkdir(cwd);
  const runtime = await Runtime.open({
    home,
    cwd,
    provider: "openai",
    model: "gpt-6.1-sol",
    approve: async () => false,
  });
  runtimes.push(runtime);
  return { runtime, home, cwd };
}

it("interactive startup resumes by default and honors an explicit new session", async () => {
  const { runtime } = await fixture();
  const previous = await runtime.session();
  await runtime.store.rememberSession(previous.id);
  const resumed = await selectInitialSession(
    runtime,
    {},
    defaultTuiPreferences,
  );
  expect(resumed.id).toBe(previous.id);
  const fresh = await selectInitialSession(
    runtime,
    { new: true },
    defaultTuiPreferences,
  );
  expect(fresh.id).not.toBe(previous.id);
});

it("interactive startup never restores a live model implicitly in demo mode", async () => {
  const { runtime, home, cwd } = await fixture();
  const live = await runtime.session();
  await runtime.store.rememberSession(live.id);
  const demo = await Runtime.open({
    home,
    cwd,
    demo: true,
    approve: async () => false,
  });
  runtimes.push(demo);
  demo.plugins.providers.set("demo", async () => {
    throw Error("A plugin must not replace the built-in offline model");
  });
  const offline = await selectInitialSession(
    demo,
    { demo: true },
    defaultTuiPreferences,
  );
  expect(offline.modelSelection?.provider).toBe("demo");
  const offlineProvider = await demo.provider();
  expect(
    (await demo.providerCatalog().capabilities(offline.modelSelection!)).images,
  ).toBe(offlineProvider.supportsImages);
  await expect(
    selectInitialSession(
      demo,
      { demo: true, session: live.id },
      defaultTuiPreferences,
    ),
  ).rejects.toThrow("live-model session");
  const endpoint = {
    ...offline.modelSelection!,
    baseUrl: "http://127.0.0.1:8080/v1",
    endpointCapabilities: { contextWindow: 64000 },
  };
  await demo.saveDefaultSelection(endpoint);
  expect((await demo.session()).modelSelection).toEqual(endpoint);
  expect((await demo.provider()).contextWindow).toBe(64000);
});

it("interactive startup applies explicit model flags to the restored session", async () => {
  const { runtime } = await fixture();
  const previous = await runtime.setModel(
    await runtime.session(),
    "openai",
    "gpt-6-luna",
  );
  await runtime.store.rememberSession(previous.id);
  const selected = await selectInitialSession(
    runtime,
    { provider: "openai", model: "gpt-6.1-sol" },
    defaultTuiPreferences,
  );
  expect(selected.id).toBe(previous.id);
  expect(selected.modelSelection?.model).toBe("gpt-6.1-sol");
});

it("keeps active settings isolated and initializes only new sessions from defaults", async () => {
  const { runtime } = await fixture();
  const a = await runtime.session(),
    b = await runtime.session();
  const agentA = await runtime.agent(a),
    agentB = await runtime.agent(b);
  const active = await runtime.setModel(a, "openai", "gpt-6.1-sol", {
    contextWindow: 64000,
    reasoning: "high",
    speed: "priority",
  });
  expect(await runtime.agent(active)).toBe(agentA);
  expect(agentA.options.provider.contextWindow).toBe(64000);
  expect(agentB.options.provider.contextWindow).toBe(128000);
  expect((await runtime.session(b.id)).modelSelection?.settings).toEqual({});
  expect(runtime.defaultSelection().settings).toEqual({});
  await runtime.saveDefaultSelection({
    ...active.modelSelection!,
    settings: { contextWindow: 32000, reasoning: "low", speed: "flex" },
  });
  expect(agentA.options.provider.contextWindow).toBe(64000);
  expect(agentB.options.provider.contextWindow).toBe(128000);
  const c = await runtime.session();
  expect(c.modelSelection?.settings).toEqual({
    contextWindow: 32000,
    reasoning: "low",
    speed: "flex",
  });
  expect((await runtime.agent(c)).options.provider.contextWindow).toBe(32000);
  await (await runtime.agent(active)).prompt("Check active settings");
  const fast = capture.requests.at(-1)!;
  expect(fast.body).toMatchObject({
    reasoning: { effort: "high" },
    service_tier: "priority",
  });
  expect(fast.headers.get("session-id")).toBe(a.id);
  expect((await runtime.store.messages(a.id)).at(-1)?.thinking).toBe(
    "A short reasoning summary.",
  );
  await (await runtime.agent(c)).prompt("Check default settings");
  const flex = capture.requests.at(-1)!;
  expect(flex.body).toMatchObject({
    reasoning: { effort: "low" },
    service_tier: "flex",
  });
  expect(flex.headers.get("session-id")).toBe(c.id);
  // Another process holding B cannot block changing A or allow changing B.
  const otherLease = (await runtime.store.acquireLease(b.id, "other-process"))!;
  await expect(
    runtime.setModel(b, "openai", "gpt-6.1-sol", { contextWindow: 16000 }),
  ).rejects.toThrow("Stop the active run");
  expect(agentB.options.provider.contextWindow).toBe(128000);
  await runtime.store.releaseLease(b.id, otherLease);
  const changed = await runtime.setModel(active, "openai", "gpt-6-luna");
  expect(changed.modelSelection?.settings).toEqual({});
  expect(runtime.defaultSelection().settings.contextWindow).toBe(32000);
});

it("restores active settings after exit and preserves them through forks and compaction", async () => {
  const { runtime, home, cwd } = await fixture();
  const a = await runtime.session();
  const active = await runtime.setModel(a, "openai", "gpt-6.1-sol", {
    contextWindow: 64000,
    reasoning: "high",
    speed: "priority",
  });
  await runtime.saveDefaultSelection({
    ...active.modelSelection!,
    settings: { contextWindow: 32000 },
  });
  await runtime.store.append(a.id, "message", {
    message: { role: "user", text: "Keep this goal", timestamp: Date.now() },
  });
  const fork = await runtime.fork(active);
  expect(fork.modelSelection).toEqual(active.modelSelection);
  const compact = await runtime.compact(active);
  expect(compact.modelSelection).toEqual(active.modelSelection);
  await runtime.close();
  runtimes.splice(runtimes.indexOf(runtime), 1);
  const restarted = await Runtime.open({
    home,
    cwd,
    approve: async () => false,
  });
  runtimes.push(restarted);
  const resumed = await restarted.session(a.id);
  expect(resumed.modelSelection).toEqual(active.modelSelection);
  expect((await restarted.agent(resumed)).options.provider.contextWindow).toBe(
    64000,
  );
  expect((await restarted.session(undefined, true)).id).toBe(compact.id);
  const fresh = await restarted.session();
  expect(fresh.modelSelection?.settings.contextWindow).toBe(32000);
  expect(
    JSON.parse(await readFile(join(home, "model-selection.json"), "utf8"))
      .settings.contextWindow,
  ).toBe(32000);
  expect(
    (await restarted.store.events(a.id)).some(
      (e) =>
        e.type === "model.changed" &&
        (e.data.selection as ModelSelection).settings.contextWindow === 64000,
    ),
  ).toBe(true);
});

it("pins settings for legacy sessions and continues only the current workspace", async () => {
  const { runtime, cwd } = await fixture();
  const legacy = await runtime.store.createSession(cwd);
  const agent = await runtime.agent(legacy);
  expect((await runtime.session(legacy.id)).modelSelection).toEqual(
    agent.options.session.modelSelection,
  );
  await runtime.store.createSession(join(cwd, "other-workspace"));
  expect((await runtime.session(undefined, true)).id).toBe(legacy.id);
});

it("routes active, default, and Ctrl+S settings to distinct save actions", async () => {
  const active: ModelSelection = {
    provider: "openai",
    model: "active",
    settings: { contextWindow: 64000, reasoning: "high" },
  };
  const defaults: ModelSelection = {
    provider: "openai",
    model: "default",
    settings: { contextWindow: 128000, reasoning: "low" },
  };
  const run = async (
    choices: Array<string | { value: string; makeDefault: boolean }>,
  ) => {
    const applied: unknown[] = [],
      saved: ModelSelection[] = [],
      titles: string[] = [];
    const panel = {
      choose: async (title: string) => {
        titles.push(title);
        const choice = choices.shift();
        if (!choice) throw Error("Unexpected extra picker step");
        return typeof choice === "string"
          ? { value: choice, makeDefault: false }
          : choice;
      },
    };
    const view = {
      openModelPanel: () => ({
        panel,
        signal: new AbortController().signal,
        close() {},
      }),
      notice() {},
      setError(error: string) {
        throw Error(error);
      },
    } as unknown as OgmaView;
    const catalog = {
      capabilities: async () => ({
        contextWindow: 128000,
        reasoning: ["low", "high"],
        speed: ["default", "priority"],
      }),
    } as unknown as ProviderCatalog;
    await openModelControl(
      view,
      catalog,
      "context-window",
      active,
      defaults,
      async (settings) => {
        applied.push({ ...settings });
      },
      async (selection) => {
        saved.push(selection);
      },
    );
    return { applied, saved, titles };
  };
  const local = await run(["32000"]);
  expect(local.applied).toEqual([{ contextWindow: 32000, reasoning: "high" }]);
  expect(local.saved).toEqual([]);
  const global = await run(["__scope", "16000"]);
  expect(global.applied).toEqual([]);
  expect(global.saved).toEqual([
    { ...defaults, settings: { contextWindow: 16000, reasoning: "low" } },
  ]);
  expect(global.titles).toContain("/context-window · default · openai/default");
  const both = await run([{ value: "64000", makeDefault: true }]);
  expect(both.applied).toEqual([active.settings]);
  expect(both.saved).toEqual([active]);
  expect(active.settings.contextWindow).toBe(64000);
  expect(defaults.settings.contextWindow).toBe(128000);
});

it("inherits saved defaults with matching CLI model flags and when leaving demo mode", async () => {
  const { runtime, home, cwd } = await fixture();
  await runtime.saveDefaultSelection({
    provider: "openai",
    model: "gpt-6.1-sol",
    settings: { contextWindow: 64000, reasoning: "high" },
  });
  const flagged = await Runtime.open({
    home,
    cwd,
    provider: "openai",
    model: "gpt-6.1-sol",
    approve: async () => false,
  });
  runtimes.push(flagged);
  expect((await flagged.session()).modelSelection?.settings).toEqual({
    contextWindow: 64000,
    reasoning: "high",
  });
  const demo = await Runtime.open({
    home,
    cwd,
    demo: true,
    approve: async () => false,
  });
  runtimes.push(demo);
  const initial = await demo.session();
  expect(initial.modelSelection?.settings).toEqual({});
  const switched = await demo.setModel(initial, "openai", "gpt-6.1-sol");
  expect(switched.modelSelection?.settings).toEqual({
    contextWindow: 64000,
    reasoning: "high",
  });
  expect((await demo.agent(switched)).options.provider.contextWindow).toBe(
    64000,
  );
  expect((await demo.session()).modelSelection?.provider).toBe("openai");
});

it("constructs real request bodies with reasoning and speed settings, without network access", async () => {
  const { createProvider } = await import("../packages/provider/src/index.ts");
  capture.native = true;
  for (const settings of [
    { reasoning: "high", speed: "priority" },
    { reasoning: "off", speed: "default" },
  ] as const) {
    const adapter = await createProvider({
      provider: "openai",
      model: "gpt-6.1-sol",
      settings: { ...settings, contextWindow: 64000 },
    });
    expect(adapter.contextWindow).toBe(64000);
    await expect(
      (async () => {
        for await (const _event of adapter.stream({
          system: "Test",
          messages: [{ role: "user", text: "Hello", timestamp: 1 }],
          tools: [],
          signal: new AbortController().signal,
          sessionId: "offline-session",
        })) {
          /* drain */
        }
      })(),
    ).rejects.toThrow("Offline request captured");
    const body = capture.requests.at(-1)!.body;
    expect(body.reasoning.effort).toBe(
      settings.reasoning === "off" ? "none" : "high",
    );
    expect(body.service_tier).toBe(
      settings.speed === "priority" ? "priority" : undefined,
    );
    expect(body.max_output_tokens).toBeLessThanOrEqual(64000 * 0.35);
  }
  expect(capture.requests).toHaveLength(2);
});

it("deletes session history and outputs, preserves branches and refuses a live session", async () => {
  const { runtime, home, cwd } = await fixture();
  const session = await runtime.session();
  await runtime.store.append(session.id, "message", {
    message: { role: "user", text: "Delete only this session", timestamp: 1 },
  });
  const branch = await runtime.fork(session);
  const file = join(await realpath(cwd), "recorded.txt");
  await runtime.changes.update(
    session.id,
    file,
    AbortSignal.timeout(10000),
    () => "first",
  );
  await runtime.changes.update(
    branch.id,
    file,
    AbortSignal.timeout(10000),
    () => "branch",
  );
  await runtime.planning.setActive(session.id, true);
  await runtime.planning.setActive(branch.id, true);
  const lease = (await runtime.store.acquireLease(
    session.id,
    "running-owner",
  ))!;
  await expect(runtime.deleteSession(session.id)).rejects.toThrow(
    "Stop the active run",
  );
  await runtime.store.releaseLease(session.id, lease);
  const folder = join(home, "artifacts", session.id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "sample.json"), "{}");
  await runtime.deleteSession(session.id);
  expect(await runtime.changes.list(session.id)).toEqual([]);
  expect(await runtime.changes.list(branch.id)).toHaveLength(1);
  expect(await readdir(join(home, "changes"))).toHaveLength(1);
  expect(await readdir(join(home, "plans"))).toHaveLength(1);
  await runtime.planning.load(session.id);
  expect(runtime.planning.get(session.id).active).toBe(false);
  expect(runtime.planning.get(branch.id).active).toBe(true);
  expect(await readFile(file, "utf8")).toBe("branch");
  expect(await runtime.store.session(session.id)).toBeUndefined();
  expect(await runtime.store.events(session.id)).toEqual([]);
  await expect(readFile(join(folder, "sample.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    await runtime.store.acquireLease(session.id, "late-owner"),
  ).toBeUndefined();
  expect((await runtime.store.messages(branch.id))[0]?.text).toBe(
    "Delete only this session",
  );
  expect((await runtime.session(branch.id)).parentId).toBeNull();
});

it("uses Delete in the session picker and deletes only after confirmation", async () => {
  const abort = new AbortController();
  const panel = new ModelPanel(abort.signal, () => {});
  const result = panel.choose(
    "Sessions",
    [{ value: "a", label: "A" }],
    "",
    "",
    { allowDelete: true },
  );
  panel.handleInput("\x1b[3~");
  expect(await result).toMatchObject({ value: "a", action: "delete" });
  const cancel = panel.choose(
    "Delete A?",
    [{ value: "delete", label: "Delete session" }],
    "",
    "Enter delete · Esc cancel",
    { cancelValue: "__cancel" },
  );
  expect(panel.cancelStep()).toBe(true);
  expect(await cancel).toMatchObject({ value: "__cancel" });
  const confirm = panel.choose("Delete A?", [
    { value: "delete", label: "Delete session" },
  ]);
  panel.handleInput("\r");
  expect(await confirm).toMatchObject({ value: "delete" });
  const selection = { id: "a", cwd: "/workspace", title: "A", createdAt: 1 };
  const steps = [
    { value: "a", action: "delete" },
    { value: "__cancel" },
    { value: "a", action: "delete" },
    { value: "delete" },
    { value: "b" },
  ];
  const removed: string[] = [],
    resumed: string[] = [];
  const view = {
    openModelPanel: () => ({
      panel: {
        progress: () => {},
        choose: async () => ({ ...steps.shift(), makeDefault: false }),
      },
      signal: abort.signal,
      close() {},
    }),
    setError(error: string) {
      throw Error(error);
    },
  } as unknown as OgmaView;
  await openSessions(
    view,
    () => "a",
    async () => [selection, { ...selection, id: "b" }],
    async (id) => {
      resumed.push(id);
    },
    async (id) => {
      removed.push(id);
      return undefined;
    },
  );
  expect(removed).toEqual(["a"]);
  expect(resumed).toEqual(["b"]);
});

it("defaults startup to resume and migrates the old serialized startup default", async () => {
  const { home } = await fixture();
  expect((await loadTuiPreferences(home)).resumeOnStart).toBe(true);
  await writeFile(
    join(home, "tui-preferences.json"),
    JSON.stringify({ resumeOnStart: false, showThinking: true }),
  );
  expect(await loadTuiPreferences(home)).toMatchObject({
    version: 2,
    resumeOnStart: true,
    showThinking: true,
  });
  await saveTuiPreferences(home, {
    ...defaultTuiPreferences,
    resumeOnStart: false,
  });
  expect((await loadTuiPreferences(home)).resumeOnStart).toBe(false);
});

it("continues the last explicitly opened one-shot session after a background session is created", async () => {
  const { runtime, home, cwd } = await fixture();
  const opened = await runtime.store.createSession(cwd, undefined, undefined, {
    provider: "demo",
    model: "offline",
    settings: {},
  });
  const submit = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [cliBin(), "--demo", "--home", home, "--cwd", cwd, ...args],
      { timeout: 5000 },
    );
  const other = await runtime.session();
  await runtime.store.rememberSession(other.id);
  submit("--session", opened.id, "-p", "First");
  await runtime.session();
  expect((await runtime.session(undefined, true)).id).toBe(opened.id);
  submit("--continue", "-p", "Follow-up");
  expect(
    (await runtime.store.messages(opened.id))
      .filter((m) => m.role === "user")
      .map((m) => m.text),
  ).toEqual(["First", "Follow-up"]);
});

it("can immediately continue a one-shot session interrupted while streaming", async () => {
  const { runtime, home, cwd } = await fixture();
  const args = [cliBin(), "--demo", "--home", home, "--cwd", cwd];
  const interrupted = promisify(execFile)(
    process.execPath,
    [...args, "-p", "long reply ".repeat(200)],
    { timeout: 5000 },
  );
  interrupted.child.stdout!.once("data", () =>
    interrupted.child.kill("SIGINT"),
  );
  await expect(interrupted).rejects.toMatchObject({ code: 130 });
  const session = await runtime.store.lastSession(cwd);
  expect((await runtime.store.latestRunEvent(session!.id))?.data.status).toBe(
    "cancelled",
  );
  const reply = execFileSync(process.execPath, [...args, "-c", "-p", "next"], {
    encoding: "utf8",
    timeout: 5000,
  });
  expect(reply).toContain("You wrote: next");
});

it("prints one JSON event per line for scripts and survives a closed pipe", async () => {
  const { home, cwd } = await fixture();
  const args = [cliBin(), "--demo", "--home", home, "--cwd", cwd, "--new"];
  const output = execFileSync(
    process.execPath,
    [...args, "-p", "json please", "--json"],
    { encoding: "utf8", timeout: 5000 },
  );
  const events = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events[0]).toMatchObject({ type: "session", model: "demo/offline" });
  const types = events.map((e) => e.type);
  expect(types).toContain("text.delta");
  expect(types.at(-1)).toBe("run.end");
  expect(events.at(-1).data.status).toBe("completed");
  expect(() =>
    execFileSync(process.execPath, [...args, "--json"], {
      stdio: "pipe",
      timeout: 5000,
    }),
  ).toThrow(/--json requires --prompt/);
  // A reader that stops early closes the pipe; the CLI must stop quietly.
  const closed = await promisify(execFile)(
    "/bin/sh",
    [
      "-c",
      `"$0" "$@" | head -c 10 >/dev/null`,
      process.execPath,
      ...args,
      "-p",
      "long reply ".repeat(200),
      "--json",
    ],
    { timeout: 5000 },
  );
  expect(closed.stderr).not.toContain("EPIPE");
});

it("can delete the last session and start a fresh blank session", async () => {
  const { runtime } = await fixture();
  const last = await runtime.session();
  await runtime.store.rememberSession(last.id);
  await runtime.store.saveDraft(last.id, "Unsent draft");
  await runtime.deleteSession(last.id);
  expect(await runtime.store.sessions()).toEqual([]);
  expect(await runtime.store.lastSession(runtime.options.cwd)).toBeUndefined();
  expect(await runtime.store.draft(last.id)).toBe("");
  const fresh = await runtime.session(undefined, true);
  expect(fresh.id).not.toBe(last.id);
  expect(await runtime.store.messages(fresh.id)).toEqual([]);
});

it("persists drafts independently and retains them through session renaming", async () => {
  const { runtime, home } = await fixture();
  const a = await runtime.session(),
    b = await runtime.session();
  await runtime.store.saveDraft(a.id, "Unsent 中文 draft");
  await runtime.renameSession(a.id, "Renamed session");
  const { SQLiteStore } = await import("../packages/storage/src/index.ts");
  const reopened = await SQLiteStore.open(join(home, "sessions.sqlite"));
  try {
    expect(await reopened.draft(a.id)).toBe("Unsent 中文 draft");
    expect(await reopened.draft(b.id)).toBe("");
    expect((await reopened.session(a.id))?.title).toBe("Renamed session");
  } finally {
    await reopened.close();
  }
});

it("lists and exports saved sessions from the CLI without loading plugins or changing the selected session", async () => {
  const { runtime, home, cwd } = await fixture();
  const session = await runtime.session();
  for (let n = 0; n < 101; n++)
    await runtime.store.append(session.id, "message", {
      message: {
        role: n % 2 ? "assistant" : "user",
        text: `Export row ${n}`,
        thinking: n % 2 ? "Hidden thinking" : undefined,
        timestamp: n,
      },
    });
  const other = await runtime.session();
  await runtime.store.renameSession(other.id, "Release\n\x1b[31mNotes\x1b[0m");
  const elsewhere = await runtime.store.createSession(
    join(cwd, "other"),
    "Release elsewhere",
  );
  await runtime.store.rememberSession(session.id);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      plugins: [{ path: "missing-plugin.mjs", trusted: true }],
    }),
  );
  const cli = async (command: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      cliBin(),
      command,
      "--home",
      home,
      "--cwd",
      cwd,
      ...args,
    ]);
    return stdout;
  };
  expect(await cli("sessions", "release")).toBe(`${other.id}\tRelease Notes\n`);
  expect(JSON.parse(await cli("sessions", "release", "--json"))).toEqual({
    items: [
      {
        id: other.id,
        title: "Release\n\x1b[31mNotes\x1b[0m",
        createdAt: other.createdAt,
      },
    ],
    nextOffset: null,
  });
  expect(
    JSON.parse(await cli("sessions", "unmatched-title", "--json")),
  ).toEqual({ items: [], nextOffset: null });
  const all = JSON.parse(await cli("sessions", "release", "--all", "--json"));
  expect(all.items).toHaveLength(2);
  expect(all.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: other.id, cwd }),
      expect.objectContaining({ id: elsewhere.id, cwd: join(cwd, "other") }),
    ]),
  );
  expect(all.nextOffset).toBeNull();
  expect(await cli("sessions", "elsewhere", "--all")).toBe(
    `${elsewhere.id}\t${join(cwd, "other")}\tRelease elsewhere\n`,
  );
  const wrongWorkspace = `Session belongs to a different workspace: ${JSON.stringify(elsewhere.cwd)}. Select it with --cwd.`;
  await expect(runtime.session(elsewhere.id)).rejects.toThrow(wrongWorkspace);
  await expect(cli("--export", "--session", elsewhere.id)).rejects.toThrow(
    wrongWorkspace,
  );
  const exportText = async (...args: string[]) => {
    const path = (await cli("--export", ...args)).trimEnd();
    expect(isAbsolute(path)).toBe(true);
    return readFile(path, "utf8");
  };
  expect(await exportText("--session", other.id)).toContain(
    `Session: ${other.id}`,
  );
  const text = await exportText();
  expect(text).toContain("Export row 0");
  expect(text).toContain("Export row 100");
  expect(text).not.toContain("Hidden thinking");
});

it("exports image bytes in portable relative files without provider secrets", async () => {
  const { runtime } = await fixture();
  const session = await runtime.session();
  const pixels = Buffer.alloc(100003, 73);
  await runtime.store.append(session.id, "message", {
    message: {
      role: "user",
      text: "A picture",
      timestamp: 1,
      images: [
        { mimeType: "image/png", data: pixels.toString("base64") },
        { mimeType: "image/png" },
        { mimeType: "image/jpeg", data: "A".repeat(65536) + "!!!!" },
      ],
      providerData: { secret: "PRIVATE-PROVIDER-DATA" },
    },
  });
  const path = await runtime.exportSession(session.id);
  const text = await readFile(path, "utf8");
  const relative = text.match(/!\[Image 1\]\(([^)]+)\)/)![1]!;
  expect(relative.startsWith("/")).toBe(false);
  expect(await readFile(join(dirname(path), relative))).toEqual(pixels);
  expect(await readdir(path + ".assets")).toEqual([basename(relative)]);
  expect(text).toContain("[Image 2 unavailable");
  expect(text).toContain("[Image 3 unavailable");
  expect(text).not.toContain("PRIVATE-PROVIDER-DATA");
  expect(text).not.toContain(pixels.toString("base64"));
  vi.spyOn(runtime.store, "messageContent").mockRejectedValueOnce(
    Error("Storage worker exited"),
  );
  await expect(runtime.exportSession(session.id)).rejects.toThrow(
    "Storage worker exited",
  );
});

it("paginates sessions and exposes rename in the session picker", async () => {
  const sessions = Array.from({ length: 51 }, (_, n) => ({
    id: `id${n}`,
    title: `Title ${n}`,
    cwd: "/workspace",
    createdAt: n,
  }));
  const steps = [
    { value: "__next" },
    { value: "id50", action: "rename" },
    { value: "id50" },
  ];
  const offsets: number[] = [],
    renamed: string[] = [],
    resumed: string[] = [];
  const view = {
    openModelPanel: () => ({
      panel: {
        progress: () => {},
        choose: async () => ({ ...steps.shift(), makeDefault: false }),
        prompt: async () => "New title",
      },
      signal: new AbortController().signal,
      close() {},
    }),
    setError(error: string) {
      throw Error(error);
    },
  } as unknown as OgmaView;
  await openSessions(
    view,
    () => "id0",
    async (offset, limit) => {
      offsets.push(offset);
      return sessions.slice(offset, offset + limit);
    },
    async (id) => {
      resumed.push(id);
    },
    async () => undefined,
    async (id, title) => {
      renamed.push(id + ":" + title);
    },
  );
  expect(offsets).toEqual([0, 50, 50]);
  expect(renamed).toEqual(["id50:New title"]);
  expect(resumed).toEqual(["id50"]);
});

it("saves general settings immediately and restores them on startup", async () => {
  const { home } = await fixture();
  const abort = new AbortController();
  let count = 0;
  const saved: unknown[] = [];
  const view = {
    openModelPanel: () => ({
      panel: {
        choose: async () => {
          if (count++) {
            abort.abort();
            throw new DOMException("Close", "AbortError");
          }
          return { value: "showThinking", makeDefault: false };
        },
      },
      signal: abort.signal,
      close() {},
    }),
    setError(error: string) {
      throw Error(error);
    },
  } as unknown as OgmaView;
  await openGeneralSettings(view, defaultTuiPreferences, async (next) => {
    await saveTuiPreferences(home, next);
    saved.push(next);
  });
  expect(saved).toHaveLength(1);
  expect((await loadTuiPreferences(home)).showThinking).toBe(true);
  expect((await loadTuiPreferences(home)).showUsage).toBe(true);
});

it("interactive startup applies an explicit compatible endpoint when restoring another provider", async () => {
  const { runtime, home, cwd } = await fixture();
  const previous = await runtime.session();
  await runtime.store.rememberSession(previous.id);
  const baseUrl = "http://localhost:11434/v1";
  const local = await Runtime.open({
    home,
    cwd,
    provider: "local",
    model: "local-test",
    baseUrl,
    approve: async () => false,
  });
  runtimes.push(local);
  const selected = await selectInitialSession(
    local,
    { provider: "local", model: "local-test", baseUrl },
    defaultTuiPreferences,
  );
  expect(selected.id).toBe(previous.id);
  expect(selected.modelSelection).toMatchObject({
    provider: "local",
    model: "local-test",
    baseUrl,
  });
  expect((await local.agent(selected)).options.provider.model).toBe(
    "local-test",
  );
});
