import { afterEach, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promptInput, serveAcp } from "../packages/cli/src/acp.ts";

// A local fixture model: "write TEXT" asks for write_file; anything else echoes.
const fixture = `export default {id:"acp-fixture",apiVersion:1,setup(host){
  host.registerProvider("fixture",async()=>({id:"fixture",model:"m",contextWindow:32000,
    async *stream({messages,signal}){
      signal.throwIfAborted();
      const last=messages.at(-1);
      const usage={input:0,output:0,cost:0};
      if(last.role==="user"&&last.text.startsWith("write ")){
        yield {type:"done",message:{role:"assistant",text:"",timestamp:1,toolCalls:[{id:"call-"+messages.length,name:"write_file",arguments:{path:"out.txt",content:last.text.slice(6)}}]},usage};
        return;
      }
      const text=last.role==="tool"?"tool said: "+last.text.split("\\n")[0]:"echo: "+last.text;
      yield {type:"text",text};
      yield {type:"done",message:{role:"assistant",text,timestamp:1},usage};
    }}));
}};`;

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function start() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-acp-")));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(join(home, "fixture.mjs"), fixture);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ plugins: [{ path: "fixture.mjs", trusted: true }] }),
  );
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const served = serveAcp(
    { cwd, home, provider: "fixture", model: "m" },
    { input, output, error },
  );
  cleanup.push(async () => {
    input.end();
    await served;
    await rm(root, { recursive: true, force: true });
  });
  const messages: any[] = [];
  const listeners = new Set<() => void>();
  let rest = "";
  output.on("data", (chunk: Buffer) => {
    rest += chunk.toString("utf8");
    const lines = rest.split("\n");
    rest = lines.pop()!;
    // Every stdout line must be one JSON-RPC message.
    for (const line of lines) messages.push(JSON.parse(line));
    for (const listener of listeners) listener();
  });
  const next = (match: (message: any) => boolean, from = 0) =>
    new Promise<any>((done, fail) => {
      const timer = setTimeout(
        () => fail(Error(`timed out; got ${JSON.stringify(messages)}`)),
        10_000,
      );
      const check = () => {
        const found = messages.slice(from).find(match);
        if (!found) return;
        clearTimeout(timer);
        listeners.delete(check);
        done(found);
      };
      listeners.add(check);
      check();
    });
  const write = (message: Record<string, unknown>) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let id = 0;
  const request = (method: string, params: unknown) => {
    const requestId = ++id;
    write({ id: requestId, method, params });
    return next((m) => m.id === requestId && m.method === undefined);
  };
  const updates = (sessionId: string) =>
    messages
      .filter(
        (m) =>
          m.method === "session/update" && m.params.sessionId === sessionId,
      )
      .map((m) => m.params.update);
  const raw = (line: string) => input.write(line + "\n");
  return { cwd, messages, next, write, raw, request, updates };
}

it("initializes, streams a reply and asks the client before a file write", async () => {
  const acp = await start();
  const init = await acp.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  expect(init.result).toMatchObject({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: true, embeddedContext: true },
    },
    authMethods: [],
    agentInfo: { name: "ogma" },
  });
  const created = await acp.request("session/new", {
    cwd: acp.cwd,
    mcpServers: [],
  });
  const sessionId = created.result.sessionId;
  expect(typeof sessionId).toBe("string");

  const reply = await acp.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  expect(reply.result).toEqual({ stopReason: "end_turn" });
  expect(acp.updates(sessionId)).toContainEqual({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "echo: hello" },
  });

  // The write needs approval: the client is asked, and allows it once.
  const from = acp.messages.length;
  acp.write({
    id: "w",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "write approved" }] },
  });
  const asked = await acp.next(
    (m) => m.method === "session/request_permission",
    from,
  );
  expect(asked.params.sessionId).toBe(sessionId);
  expect(asked.params.options.map((o: any) => o.kind)).toEqual(
    expect.arrayContaining(["allow_once", "reject_once"]),
  );
  const call = acp
    .updates(sessionId)
    .find((u) => u.sessionUpdate === "tool_call");
  expect(call).toMatchObject({
    title: "write_file: out.txt",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: join(acp.cwd, "out.txt") }],
  });
  expect(asked.params.toolCall.toolCallId).toBe(call.toolCallId);
  acp.write({
    id: asked.id,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });
  const written = await acp.next((m) => m.id === "w" && !m.method);
  expect(written.result).toEqual({ stopReason: "end_turn" });
  expect(await readFile(join(acp.cwd, "out.txt"), "utf8")).toBe("approved");
  expect(acp.updates(sessionId)).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: "completed",
    }),
  );

  // A refusal fails the tool call and the run goes on.
  const second = acp.messages.length;
  acp.write({
    id: "r",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "write refused" }] },
  });
  const again = await acp.next(
    (m) => m.method === "session/request_permission",
    second,
  );
  acp.write({
    id: again.id,
    result: { outcome: { outcome: "selected", optionId: "reject_once" } },
  });
  const refused = await acp.next((m) => m.id === "r" && !m.method);
  expect(refused.result).toEqual({ stopReason: "end_turn" });
  expect(await readFile(join(acp.cwd, "out.txt"), "utf8")).toBe("approved");
  expect(
    acp
      .updates(sessionId)
      .filter((u) => u.sessionUpdate === "tool_call_update")
      .at(-1).status,
  ).toBe("failed");
}, 30_000);

it("answers cancelled after session/cancel and reports protocol errors", async () => {
  const acp = await start();
  await acp.request("initialize", { protocolVersion: 1 });
  const { result } = await acp.request("session/new", {
    cwd: acp.cwd,
    mcpServers: [],
  });
  const from = acp.messages.length;
  acp.write({
    id: "c",
    method: "session/prompt",
    params: {
      sessionId: result.sessionId,
      prompt: [{ type: "text", text: "write never" }],
    },
  });
  await acp.next((m) => m.method === "session/request_permission", from);
  acp.write({
    method: "session/cancel",
    params: { sessionId: result.sessionId },
  });
  const cancelled = await acp.next((m) => m.id === "c" && !m.method);
  expect(cancelled.result).toEqual({ stopReason: "cancelled" });

  expect((await acp.request("session/load", {})).error.code).toBe(-32601);
  expect(
    (await acp.request("session/prompt", { sessionId: "nope", prompt: [] }))
      .error.code,
  ).toBe(-32002);
  expect(
    (await acp.request("session/new", { cwd: "relative", mcpServers: [] }))
      .error.code,
  ).toBe(-32602);
  const before = acp.messages.length;
  acp.raw('{"id":"x","method":"initialize"}');
  const bad = await acp.next((m) => m.error?.code === -32600, before);
  expect(bad.id).toBeNull();
  acp.raw("not json");
  await acp.next((m) => m.error?.code === -32700, before);
}, 30_000);

it("turns content blocks into prompt text and images", () => {
  const input = promptInput([
    { type: "text", text: "Fix this" },
    { type: "resource_link", uri: "file:///tmp/a%20b.ts", name: "a b.ts" },
    {
      type: "resource",
      resource: { uri: "file:///tmp/c.ts", text: "const c = 1;" },
    },
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ]);
  expect(input.text).toBe(
    'Fix this\n\n[Resource: /tmp/a b.ts]\n\n<resource uri="/tmp/c.ts">\nconst c = 1;\n</resource>',
  );
  expect(input.images).toEqual([
    { mimeType: "image/png", data: "iVBORw0KGgo=" },
  ]);
  expect(() =>
    promptInput([{ type: "audio", data: "", mimeType: "a" }]),
  ).toThrow(/audio/);
  expect(() => promptInput([])).toThrow(/non-empty/);
});
