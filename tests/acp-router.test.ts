import { afterEach, expect, it } from "vitest";
import { cleanupAcp, fixtureHome, serveInMemory } from "./acp-fixture.ts";

afterEach(cleanupAcp);

/** Raw JSON-RPC over the in-memory endpoint. */
async function raw() {
  const where = await fixtureHome();
  const served = serveInMemory(where);
  const messages: any[] = [];
  const listeners = new Set<() => void>();
  let rest = "";
  served.output.on("data", (chunk: Buffer) => {
    rest += chunk.toString("utf8");
    const lines = rest.split("\n");
    rest = lines.pop()!;
    for (const line of lines) messages.push(JSON.parse(line));
    for (const listener of listeners) listener();
  });
  const next = (match: (message: any) => boolean) =>
    new Promise<any>((done, fail) => {
      const timer = setTimeout(
        () => fail(Error(`timed out; got ${JSON.stringify(messages)}`)),
        10_000,
      );
      const check = () => {
        const found = messages.find(match);
        if (!found) return;
        clearTimeout(timer);
        listeners.delete(check);
        done(found);
      };
      listeners.add(check);
      check();
    });
  let id = 0;
  const request = (method: string, params: unknown) => {
    const requestId = ++id;
    served.input.write(
      JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n",
    );
    return next((m) => m.id === requestId && m.method === undefined);
  };
  return { ...where, messages, next, request, served };
}

it("negotiates v1 for a v1 client and keeps the v1 prompt turn", async () => {
  const acp = await raw();
  const init = await acp.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  expect(init.result).toMatchObject({
    protocolVersion: 1,
    agentCapabilities: { loadSession: false },
    agentInfo: { name: "ogma" },
  });
  const created = await acp.request("session/new", {
    cwd: acp.cwd,
    mcpServers: [],
  });
  const reply = await acp.request("session/prompt", {
    sessionId: created.result.sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  // v1: the response is the end of the turn.
  expect(reply.result).toEqual({ stopReason: "end_turn" });
  expect(
    acp.messages.some(
      (m) =>
        m.method === "session/update" &&
        m.params.update.sessionUpdate === "agent_message_chunk",
    ),
  ).toBe(true);
}, 30_000);

it("negotiates v2 for a v2 client and for a newer version", async () => {
  for (const requested of [2, 3]) {
    const acp = await raw();
    const init = await acp.request("initialize", {
      protocolVersion: requested,
      info: { name: "test", version: "1" },
      capabilities: {},
    });
    expect(init.result).toMatchObject({
      protocolVersion: 2,
      info: { name: "ogma" },
      capabilities: { session: { prompt: { image: {} } } },
    });
  }
}, 30_000);

it("rejects requests before initialize on either version", async () => {
  const acp = await raw();
  const early = await acp.request("session/new", {
    cwd: acp.cwd,
    mcpServers: [],
  });
  expect(early.error.code).toBe(-32600);
  const init = await acp.request("initialize", { protocolVersion: 1 });
  expect(init.result.protocolVersion).toBe(1);
}, 30_000);
