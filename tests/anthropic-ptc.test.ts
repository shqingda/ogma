// Anthropic programmatic tool calling as Ogma's native codemode, offline: a
// fake fetch answers with recorded-shape SSE from the documentation.
import { afterEach, describe, expect, it } from "vitest";
import { createProvider } from "../packages/provider/src/index.ts";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";
import { transformMessages } from "../packages/provider/src/transport/shared.ts";
import { builtinModel } from "../packages/provider/src/models.ts";
import type {
  Message,
  ProviderAdapter,
  ProviderEvent,
} from "../packages/core/src/types.ts";
import type { AssistantMessage } from "../packages/provider/src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Event = Record<string, unknown> & { type: string };
const sse = (events: Event[]) =>
  new Response(
    events
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
const start = (id = "msg_1"): Event => ({
  type: "message_start",
  message: {
    id,
    model: "claude-opus-5-5",
    usage: { input_tokens: 100, output_tokens: 1 },
  },
});
const stop = (reason: string, output = 10, extra = {}): Event[] => [
  {
    type: "message_delta",
    delta: { stop_reason: reason, ...extra },
    usage: { output_tokens: output },
  },
  { type: "message_stop" },
];
const block = (index: number, content_block: unknown): Event[] => [
  { type: "content_block_start", index, content_block },
  { type: "content_block_stop", index },
];

/** The paused reply of the documentation's example: code that calls one tool. */
const paused = (): Event[] => [
  start(),
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "I'll query it." },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "server_tool_use",
      id: "srvtoolu_1",
      name: "code_execution",
      input: {},
    },
  },
  {
    type: "content_block_delta",
    index: 1,
    delta: {
      type: "input_json_delta",
      partial_json: "{\"code\":\"print(await read_file({'path': 'a'}))\"}",
    },
  },
  { type: "content_block_stop", index: 1 },
  {
    type: "content_block_start",
    index: 2,
    content_block: {
      type: "tool_use",
      id: "toolu_1",
      name: "read_file",
      input: {},
      caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" },
    },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '{"path":"a"}' },
  },
  { type: "content_block_stop", index: 2 },
  ...stop("tool_use", 10, {
    container: { id: "container_1", expires_at: "2026-11-15T12:00:00Z" },
  }),
];
const finished = (): Event[] => [
  start("msg_2"),
  ...block(0, {
    type: "code_execution_tool_result",
    tool_use_id: "srvtoolu_1",
    content: {
      type: "code_execution_result",
      stdout: "contents of a",
      stderr: "",
      return_code: 0,
      content: [],
    },
  }),
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "Done." },
  },
  { type: "content_block_stop", index: 1 },
  ...stop("end_turn"),
];

const tools = [
  {
    name: "read_file",
    description: "Read a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

async function provider(
  model = "claude-opus-5-5",
  codemode?: "auto" | "native" | "local",
) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("anthropic", async () => ({
    type: "api_key",
    key: "sk-ant-api-test",
  }));
  return createProvider({
    provider: "anthropic",
    model,
    credentials,
    codemode,
  });
}

/** The conversation of a request, without effort markers. */
const conversation = (body: any) =>
  body.messages.filter((m: any) => m.role !== "system");

/** Runs one turn against `replies` in order; returns the request bodies and events. */
async function turn(
  adapter: ProviderAdapter,
  messages: Message[],
  replies: Event[][],
) {
  const bodies: any[] = [];
  globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return sse(replies[bodies.length - 1]!);
  }) as typeof fetch;
  const events: ProviderEvent[] = [];
  for await (const event of adapter.stream({
    system: "test",
    messages,
    tools,
    signal: AbortSignal.timeout(5000),
  }))
    events.push(event);
  const done = events.at(-1);
  if (done?.type !== "done") throw Error(`no reply: ${JSON.stringify(done)}`);
  return { bodies, message: done.message, usage: done.usage };
}

const user = (text: string, timestamp = 1): Message => ({
  role: "user",
  text,
  timestamp,
});
const result = (callId: string, text: string): Message => ({
  role: "tool",
  callId,
  name: "read_file",
  text,
  timestamp: 3,
});

describe("Anthropic programmatic tool calling", () => {
  it("chooses the engine from the option and the model", async () => {
    expect((await provider()).codemode).toBe("native");
    expect((await provider("claude-opus-5-5", "local")).codemode).toBe("local");
    // No programmatic tool calling on Haiku 4.5: Ogma's own, or none at all.
    expect((await provider("claude-haiku-4-5")).codemode).toBe("local");
    expect((await provider("claude-haiku-4-5", "native")).codemode).toBe(
      "none",
    );
  });

  it("declares code execution and keeps what the paused reply needs", async () => {
    const { bodies, message } = await turn(
      await provider(),
      [user("Read a")],
      [paused()],
    );
    const [first] = bodies;
    expect(first.tools[0]).toEqual({
      type: "code_execution_20260120",
      name: "code_execution",
    });
    expect(first.tools[1]).toMatchObject({
      name: "read_file",
      allowed_callers: ["direct", "code_execution_20260120"],
    });
    expect(first.container).toBeUndefined();
    // Threads are not used alongside code execution.
    expect(first.thread).toBeUndefined();
    expect(message.toolCalls).toEqual([
      { id: "toolu_1", name: "read_file", arguments: { path: "a" } },
    ]);
    const data = message.providerData as AssistantMessage;
    expect(data.container).toBe("container_1");
    expect(data.content).toEqual([
      { type: "text", text: "I'll query it." },
      {
        type: "providerBlock",
        api: "anthropic-messages",
        block: {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "code_execution",
          input: { code: "print(await read_file({'path': 'a'}))" },
        },
      },
      expect.objectContaining({
        type: "toolCall",
        id: "toolu_1",
        caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" },
      }),
    ]);
  });

  it("answers the paused code in its container with results only", async () => {
    const adapter = await provider();
    const first = await turn(adapter, [user("Read a")], [paused()]);
    const history = [user("Read a"), first.message, result("toolu_1", "A")];
    const second = await turn(adapter, history, [finished()]);
    const body = second.bodies[0];
    expect(body.container).toBe("container_1");
    const [, assistant, results] = conversation(body);
    expect(assistant.content.map((b: any) => b.type)).toEqual([
      "text",
      "server_tool_use",
      "tool_use",
    ]);
    expect(assistant.content[2].caller).toEqual({
      type: "code_execution_20260120",
      tool_id: "srvtoolu_1",
    });
    expect(results.content).toEqual([
      expect.objectContaining({
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: "A",
      }),
    ]);
    expect(second.message.text).toBe("Done.");
    // The finished run replays natively in later requests.
    const third = await turn(
      adapter,
      [...history, second.message, user("Thanks", 4)],
      [[start("msg_3"), ...stop("end_turn")]],
    );
    const replayed = conversation(third.bodies[0])[3];
    expect(replayed.content[0].type).toBe("code_execution_tool_result");
    expect(third.bodies[0].container).toBeUndefined();
  });

  it("replays a run the user interrupted as direct calls", async () => {
    const adapter = await provider();
    const first = await turn(adapter, [user("Read a")], [paused()]);
    const { bodies } = await turn(
      adapter,
      [user("Read a"), first.message, result("toolu_1", "A"), user("Stop", 4)],
      [[start("msg_2"), ...stop("end_turn")]],
    );
    const body = bodies[0];
    expect(body.container).toBeUndefined();
    const assistant = conversation(body)[1];
    expect(assistant.content.map((b: any) => b.type)).toEqual([
      "text",
      "tool_use",
    ]);
    expect(assistant.content[1].caller).toBeUndefined();
  });

  it("keeps a run's output readable once codemode is local", async () => {
    const native = await provider();
    const first = await turn(native, [user("Read a")], [paused()]);
    const history = [user("Read a"), first.message, result("toolu_1", "A")];
    const second = await turn(native, history, [finished()]);
    const local = await provider("claude-opus-5-5", "local");
    const { bodies } = await turn(
      local,
      [...history, second.message, user("Thanks", 4)],
      [[start("msg_3"), ...stop("end_turn")]],
    );
    const body = bodies[0];
    expect(body.tools.some((t: any) => t.type)).toBe(false);
    expect(body.tools[0].allowed_callers).toBeUndefined();
    const json = JSON.stringify(body.messages);
    expect(json).not.toContain("server_tool_use");
    expect(json).not.toContain('"caller"');
    expect(conversation(body)[3].content[0]).toEqual({
      type: "text",
      text: "[Code execution output]\ncontents of a",
    });
  });

  it("continues a paused turn and adds up its usage", async () => {
    const { bodies, message, usage } = await turn(
      await provider(),
      [user("Long job")],
      [
        [
          start(),
          ...block(0, {
            type: "server_tool_use",
            id: "srvtoolu_9",
            name: "code_execution",
            input: { code: "long()" },
          }),
          ...stop("pause_turn", 5, { container: { id: "container_9" } }),
        ],
        [
          start("msg_2"),
          ...block(0, {
            type: "code_execution_tool_result",
            tool_use_id: "srvtoolu_9",
            content: { type: "code_execution_result", stdout: "ok" },
          }),
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "Finished." },
          },
          { type: "content_block_stop", index: 1 },
          ...stop("end_turn", 7),
        ],
      ],
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1].container).toBe("container_9");
    expect(conversation(bodies[1]).at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "server_tool_use", id: "srvtoolu_9" }],
    });
    expect(message.text).toBe("Finished.");
    expect(usage.input).toBe(200);
    expect(usage.output).toBe(12);
  });

  it("never shows Anthropic's blocks to another provider", () => {
    const reply: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-5-5",
      content: [
        {
          type: "providerBlock",
          api: "anthropic-messages",
          block: { type: "server_tool_use", id: "srvtoolu_1" },
        },
        {
          type: "toolCall",
          id: "toolu_1",
          name: "read_file",
          arguments: {},
          caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" },
        },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    };
    const model = builtinModel("openai", "gpt-5")!;
    const [converted] = transformMessages([reply], model, "openai-responses");
    expect(converted).toMatchObject({
      content: [{ type: "toolCall", id: "toolu_1" }],
    });
    expect(JSON.stringify(converted)).not.toContain("caller");
  });
});
