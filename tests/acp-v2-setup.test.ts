// ACP v2 session setup and questions: `ask_user` as `elicitation/create`, the
// client's MCP servers, `additionalDirectories` and `systemPrompt`, and
// subagent announcements for sessions in Plan mode.
import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { Runtime } from "../packages/runtime/src/index.ts";
import { runWorkspaceCommand } from "../packages/tools/src/process.ts";
import { withRoots } from "../packages/tools/src/sandbox-policy.ts";
import type { ToolContext } from "../packages/core/src/types.ts";
import {
  cleanupAcp,
  fixtureHome,
  sdkClient,
  serveInMemory,
} from "./acp-fixture.ts";

afterEach(cleanupAcp);

type Update = { sessionId: string; update: Record<string, any> };
type Asked<P, R> = {
  params: P;
  answer(response: R): void;
  signal: AbortSignal;
};

async function connect(
  options: {
    where?: { root: string; home: string; cwd: string };
    elicitation?: boolean;
  } = {},
) {
  const place = options.where ?? (await fixtureHome());
  const served = serveInMemory(place);
  const updates: Update[] = [];
  const permissions: Asked<
    acp.RequestPermissionRequest,
    acp.RequestPermissionResponse
  >[] = [];
  const elicitations: Asked<
    acp.CreateElicitationRequest,
    acp.CreateElicitationResponse
  >[] = [];
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  const pending = <P, R>(list: Asked<P, R>[], cancelled: R) =>
    (({ params, signal }: { params: P; signal: AbortSignal }) =>
      new Promise<R>((answer) => {
        list.push({ params, answer, signal });
        signal.addEventListener("abort", () => answer(cancelled), {
          once: true,
        });
        changed();
      })) as never;
  const app = acp
    .client({ name: "ogma-setup-test" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params as Update);
      changed();
    })
    .onRequest(
      acp.methods.client.session.requestPermission,
      pending(permissions, { outcome: { outcome: "cancelled" } }),
    )
    .onRequest(
      acp.methods.client.elicitation.create,
      pending(elicitations, { action: "cancel" }),
    );
  const agent = sdkClient(served, app).agent;
  const init = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    info: { name: "ogma-setup-test", version: "1" },
    capabilities: options.elicitation ? { elicitation: { form: {} } } : {},
  });
  const until = <T>(check: () => T | undefined | false, what: string) =>
    new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        listeners.delete(test);
        fail(
          Error(
            `timed out waiting for ${what}; stderr: ${served.stderr.join("")}`,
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
  const of = (sessionId: string, kind: string) =>
    updates
      .filter(
        (u) => u.sessionId === sessionId && u.update.sessionUpdate === kind,
      )
      .map((u) => u.update);
  /** The agent's last whole message once the session is idle again. */
  const turn = async (sessionId: string, text: string) => {
    const from = updates.length;
    await agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    await until(
      () =>
        updates
          .slice(from)
          .some(
            (u) =>
              u.sessionId === sessionId &&
              u.update.sessionUpdate === "state_update" &&
              u.update.state === "idle",
          ),
      `idle after ${text}`,
    );
    return updates
      .slice(from)
      .filter(
        (u) =>
          u.sessionId === sessionId &&
          u.update.sessionUpdate === "agent_message",
      )
      .at(-1)?.update.content[0].text as string | undefined;
  };
  return {
    ...place,
    served,
    agent,
    init,
    updates,
    permissions,
    elicitations,
    until,
    of,
    turn,
  };
}

/** A minimal MCP server over stdio with one `echo` tool; it records its life. */
async function stubServer(root: string) {
  const log = join(root, "mcp.log");
  const script = join(root, "mcp-stub.mjs");
  await writeFile(
    script,
    `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.on("end", () => { log("closed"); process.exit(0); });
process.on("SIGTERM", () => { log("closed"); process.exit(0); });
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    log("initialize " + JSON.stringify(process.env.STUB_TOKEN ?? ""));
    send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
  } else if (message.method === "tools/list") {
    send({ id: message.id, result: { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  } else if (message.method === "tools/call") {
    log("call " + message.params.arguments.text);
    send({ id: message.id, result: { content: [{ type: "text", text: "stub echo: " + message.params.arguments.text }] } });
  } else if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
`,
  );
  const lines = async () =>
    existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : [];
  return { script, lines };
}

it("advertises session setup support", async () => {
  const c = await connect();
  expect(c.init.capabilities?.session).toMatchObject({
    mcp: { stdio: {}, http: {} },
    additionalDirectories: {},
    systemPrompt: { mode: { override: {} } },
  });
});

it("asks ask_user questions as a form elicitation", async () => {
  const c = await connect({ elicitation: true });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  const reply = c.turn(sessionId, "[ask]");
  const asked = await c.until(() => c.elicitations[0], "elicitation");
  const call = c
    .of(sessionId, "tool_call_update")
    .find((u) => u.name === "ask_user")!;
  expect(asked.params).toMatchObject({
    mode: "form",
    sessionId,
    toolCallId: call.toolCallId,
    requestedSchema: {
      type: "object",
      properties: {
        color: { type: "string", title: "Pick a color", enum: ["red", "blue"] },
        name: { type: "string", title: "Your name?" },
      },
      required: ["color", "name"],
    },
  });
  // Waiting on the user is requires_action, like a permission request.
  await c.until(
    () =>
      c
        .of(sessionId, "state_update")
        .find((u) => u.state === "requires_action"),
    "requires_action",
  );
  asked.answer({ action: "accept", content: { color: "blue", name: "Ada" } });
  expect(await reply).toBe('tool said: {"color":"blue","name":"Ada"}');

  // Declining cancels the questions; the model is told not to guess.
  const declined = c.turn(sessionId, "[ask]");
  (await c.until(() => c.elicitations[1], "second elicitation")).answer({
    action: "decline",
  });
  expect(await declined).toMatch(/^tool said: User cancelled the questions/);
}, 30_000);

it("keeps ask_user failing for a client without form elicitation", async () => {
  const c = await connect();
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  expect(await c.turn(sessionId, "[ask]")).toMatch(
    /Structured questions require an interactive client/,
  );
  expect(c.elicitations).toHaveLength(0);
}, 30_000);

it("withdraws an elicitation when the turn is cancelled", async () => {
  const c = await connect({ elicitation: true });
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  await c.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "[ask]" }],
  });
  const asked = await c.until(() => c.elicitations[0], "elicitation");
  await c.agent.notify(acp.methods.agent.session.cancel, { sessionId });
  await c.until(() => asked.signal.aborted, "$/cancel_request");
}, 30_000);

it("connects the client's MCP servers for that session only", async () => {
  const c = await connect();
  const stub = await stubServer(c.root);
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
    mcpServers: [
      {
        type: "stdio",
        name: "stub",
        command: process.execPath,
        args: [stub.script],
        env: [{ name: "STUB_TOKEN", value: "t1" }],
      },
    ],
  });
  // Connected before the session is returned, with the client's env.
  expect(await stub.lines()).toEqual(['initialize "t1"']);
  const reply = c.turn(sessionId, "[call mcp1_stub_echo]");
  const asked = await c.until(() => c.permissions[0], "permission");
  expect(asked.params.title).toBe("Allow mcp1_stub_echo?");
  asked.answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
  expect(await reply).toBe("tool said: stub echo: hi");

  // Another session on the same connection does not get these tools.
  const other = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  expect(await c.turn(other.sessionId, "[call mcp1_stub_echo]")).toBe(
    "tool said: Unknown tool: mcp1_stub_echo",
  );
  expect(await stub.lines()).toEqual(['initialize "t1"', "call hi"]);

  // Closing the session stops its servers.
  await c.agent.request(acp.methods.agent.session.close, { sessionId });
  for (let i = 0; i < 100 && (await stub.lines()).at(-1) !== "closed"; i++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await stub.lines()).at(-1)).toBe("closed");
}, 40_000);

it("rejects MCP servers it cannot use, before creating a session", async () => {
  const c = await connect();
  const bad = (mcpServers: unknown[]) =>
    c.agent.request(acp.methods.agent.session.new, {
      cwd: c.cwd,
      mcpServers: mcpServers as acp.McpServer[],
    });
  await expect(
    bad([{ type: "stdio", name: "a", command: "relative/server" }]),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(
    bad([
      { type: "stdio", name: "a", command: process.execPath },
      { type: "stdio", name: "a", command: process.execPath },
    ]),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(bad([{ type: "_custom", name: "a" }])).rejects.toMatchObject({
    code: -32602,
  });
  const listed = await c.agent.request(acp.methods.agent.session.list, {
    cwd: c.cwd,
  });
  expect(listed.sessions).toHaveLength(0);
}, 30_000);

it("treats additionalDirectories as part of the workspace", async () => {
  const c = await connect();
  const extra = join(c.root, "extra");
  await mkdir(extra);
  await writeFile(join(extra, "note.txt"), "from the extra root\n");
  const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
    additionalDirectories: [extra],
  });
  // No approval: the file is inside a workspace root.
  expect(await c.turn(sessionId, `[read ${extra}/note.txt]`)).toMatch(
    /from the extra root/,
  );
  expect(c.permissions).toHaveLength(0);
  expect(await c.turn(sessionId, "[system]")).toContain(
    `Additional workspace directories (JSON strings), usable like the workspace: ${JSON.stringify(extra)}`,
  );

  // A session without the root asks before reading outside its workspace.
  const other = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
  });
  const reply = c.turn(other.sessionId, `[read ${extra}/note.txt]`);
  (await c.until(() => c.permissions[0], "permission")).answer({
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
  await reply;

  await expect(
    c.agent.request(acp.methods.agent.session.new, {
      cwd: c.cwd,
      additionalDirectories: [join(c.root, "missing")],
    }),
  ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("appends or overrides with the client's system prompt", async () => {
  const c = await connect();
  const appended = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
    systemPrompt: {
      mode: "append",
      content: [{ type: "text", text: "Answer in haiku." }],
    },
  });
  const withAppend = (await c.turn(appended.sessionId, "[system]"))!;
  expect(withAppend).toContain("You are Ogma, an independent coding agent.");
  expect(withAppend).toMatch(
    /INSTRUCTIONS FROM THE CLIENT APPLICATION:\nAnswer in haiku\.$/,
  );

  const overridden = await c.agent.request(acp.methods.agent.session.new, {
    cwd: c.cwd,
    systemPrompt: {
      mode: "override",
      content: [{ type: "text", text: "You are a reviewer." }],
    },
  });
  const withOverride = (await c.turn(overridden.sessionId, "[system]"))!;
  expect(withOverride).toMatch(/^system: You are a reviewer\.\nWorkspace/);
  expect(withOverride).not.toContain("You are Ogma");

  // A resume that omits it keeps it; a new process would use the default.
  await c.agent.request(acp.methods.agent.session.resume, {
    sessionId: overridden.sessionId,
    cwd: c.cwd,
  });
  expect(await c.turn(overridden.sessionId, "[system]")).toMatch(
    /^system: You are a reviewer\./,
  );

  for (const systemPrompt of [
    { mode: "replace", content: [{ type: "text", text: "x" }] },
    { mode: "append", content: [] },
    {
      mode: "append",
      content: [{ type: "image", data: "", mimeType: "image/png" }],
    },
  ])
    await expect(
      c.agent.request(acp.methods.agent.session.new, {
        cwd: c.cwd,
        systemPrompt: systemPrompt as acp.SystemPrompt,
      }),
    ).rejects.toMatchObject({ code: -32602 });
}, 30_000);

it("observes sessions in Plan mode, which plugins do not see", async () => {
  const { home, cwd } = await fixtureHome();
  const runtime = await Runtime.open({
    cwd,
    home,
    provider: "fixture",
    model: "m",
    approve: async () => false,
  });
  try {
    const observed: string[] = [];
    const plugin: string[] = [];
    runtime.observe((event) => observed.push(event.type));
    await runtime.plugins.load({
      id: "test-bus",
      apiVersion: 1,
      setup(host) {
        host.onEvent((event) => void plugin.push(event.type));
      },
    });
    const session = await runtime.session();
    await runtime.setPlanning(session, true);
    const agent = await runtime.agent(session);
    await (
      await agent.enqueuePrompt("hello", [])
    ).completion;
    expect(observed).toContain("run.end");
    expect(plugin).toEqual([]);
  } finally {
    await runtime.close();
  }
}, 30_000);

it.skipIf(process.platform !== "darwin")(
  "lets sandboxed commands write in a session's extra roots only",
  async () => {
    const { root, cwd } = await fixtureHome();
    const extra = join(root, "extra");
    await mkdir(extra);
    const run = (roots?: string[]) =>
      runWorkspaceCommand(
        `printf ok > ${JSON.stringify(join(extra, "out.txt"))}`,
        {
          cwd,
          signal: AbortSignal.timeout(10000),
          ...(roots ? { roots } : {}),
        } as ToolContext,
      );
    expect((await run()).isError).toBe(true);
    expect(existsSync(join(extra, "out.txt"))).toBe(false);
    expect((await run([extra])).isError).toBe(false);
    expect(await readFile(join(extra, "out.txt"), "utf8")).toBe("ok");
    expect(withRoots(undefined, [])).toBeUndefined();
  },
  20_000,
);
