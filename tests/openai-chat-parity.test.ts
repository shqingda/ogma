// Ogma's own Chat Completions transport against pi-ai 1.5.2's, on the same
// inputs and the same scripted server: the requests on the wire and the parsed
// turns must match. Removed with pi-ai in C8.
import { afterEach, describe, expect, it } from "vitest";
import { asPi, piAi, trackServer } from "./helpers/pi-recording.ts";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import {
  endpointCredentialId,
  endpointModel,
} from "../packages/provider/src/endpoint.ts";
import { streamEndpoint } from "../packages/provider/src/index.ts";
import {
  InMemoryCredentialStore,
  type AssistantMessage,
  type ThinkingLevel,
  type ToolDefinition,
  type TranscriptMessage,
  type TransportEvent,
} from "../packages/provider/src/types.ts";
import type { ChatModel } from "../packages/provider/src/transport/openai-chat.ts";
import type { EndpointCapabilities } from "../packages/core/src/types.ts";

type Reply = (res: ServerResponse) => void;
type Captured = { url: string; headers: IncomingHttpHeaders; body: any };

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

async function server(reply: Reply) {
  const captured: Captured[] = [];
  trackServer(captured);
  const instance = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    captured.push({
      url: req.url!,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    reply(res);
  });
  servers.push(instance);
  await new Promise<void>((resolve) =>
    instance.listen(0, "127.0.0.1", resolve),
  );
  const address = instance.address();
  if (!address || typeof address === "string") throw Error("no port");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, captured };
}

const sse =
  (...events: (object | string)[]): Reply =>
  (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of events)
      res.write(
        typeof event === "string"
          ? event
          : `data: ${JSON.stringify(event)}\n\n`,
      );
    res.end("data: [DONE]\n\n");
  };
const chunk = (
  delta: object,
  finish: string | null = null,
  extra: object = {},
) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "served-model",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

type Case = {
  provider?: string;
  model?: string;
  capabilities?: EndpointCapabilities;
  contextWindow?: number;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  maxTokens?: number;
  sessionId?: string;
  apiKey?: string;
  storedKey?: string;
  reply: Reply;
};

type Turn = {
  deltas: string[];
  end: { type: string; reason: string; message: AssistantMessage };
};

function settle(events: TransportEvent[]): Turn {
  const deltas: string[] = [];
  let end: Turn["end"] | undefined;
  for (const event of events) {
    if (event.type === "text_delta") deltas.push(`text:${event.delta}`);
    else if (event.type === "thinking_delta")
      deltas.push(`thinking:${event.delta}`);
    else if (event.type === "done")
      end = { type: "done", reason: event.reason, message: event.message };
    else end = { type: "error", reason: event.reason, message: event.error };
  }
  if (!end) throw Error("turn did not end");
  expect(end.message.durationMs).toBeTypeOf("number");
  return {
    deltas,
    end: { ...end, message: { ...end.message, timestamp: 0, durationMs: 0 } },
  };
}

async function run(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<Turn> {
  return transport === "pi"
    ? asPi(() => runOn(c, baseUrl, transport))
    : runOn(c, baseUrl, transport);
}

async function runOn(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<Turn> {
  const selection = {
    provider: c.provider ?? "local",
    model: c.model ?? "fixture",
    baseUrl,
    endpointCapabilities: c.capabilities,
  };
  const model = endpointModel(selection, c.contextWindow);
  const credentials = new InMemoryCredentialStore();
  if (c.storedKey)
    await credentials.modify(endpointCredentialId(baseUrl), async () => ({
      type: "api_key",
      key: c.storedKey,
    }));
  const events: TransportEvent[] = [];
  if (transport === "pi") {
    const { createModels } = await piAi("models");
    const models = createModels();
    models.setProvider(await compatibleEndpointProvider(model, credentials));
    const stream = models.streamSimple(
      model as any,
      {
        systemPrompt: c.systemPrompt,
        messages: c.messages as any,
        tools: c.tools as any,
      },
      {
        apiKey: c.apiKey,
        reasoning: c.reasoning,
        sessionId: c.sessionId,
        maxTokens: c.maxTokens ?? 4096,
        signal: AbortSignal.timeout(5000),
      },
    );
    for await (const event of stream)
      if (
        ["text_delta", "thinking_delta", "done", "error"].includes(event.type)
      )
        events.push(event as unknown as TransportEvent);
  } else {
    for await (const event of streamEndpoint({
      model: model as unknown as ChatModel,
      systemPrompt: c.systemPrompt,
      messages: c.messages,
      tools: c.tools,
      apiKey: c.apiKey,
      credentials,
      sessionId: c.sessionId,
      signal: AbortSignal.timeout(5000),
      maxTokens: c.maxTokens ?? 4096,
      reasoning: c.reasoning,
      speed: false,
    }))
      events.push(event);
  }
  return settle(events);
}

/** Runs a case through both transports and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  const pi = await run(c, target.baseUrl, "pi");
  const ogma = await run(c, target.baseUrl, "ogma");
  expect(target.captured).toHaveLength(2);
  const [a, b] = target.captured as [Captured, Captured];
  expect(b.url).toBe(a.url);
  expect(b.body).toEqual(a.body);
  for (const name of [
    "authorization",
    "content-type",
    "accept",
    "x-session-id",
    "x-opencode-session",
  ])
    expect([name, b.headers[name]]).toEqual([name, a.headers[name]]);
  expect(ogma).toEqual(pi);
  return { pi, ogma, request: a };
}

const user = (text: string, timestamp = 1): TranscriptMessage => ({
  role: "user",
  content: text,
  timestamp,
});
const usage = (input = 0, output = 0) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "local",
  model: "fixture",
  usage: usage(),
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});
const tools: ToolDefinition[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "shell",
    description: "Run a command",
    parameters: { type: "object", properties: { command: { type: "string" } } },
  },
];
const reasoningModel: EndpointCapabilities = {
  reasoning: ["off", "low", "high"],
  contextWindow: 64000,
  maxOutputTokens: 2048,
};

describe("Chat Completions parity with pi-ai", () => {
  it("streams plain text with a system prompt, anonymously", async () => {
    const { request } = await compare({
      systemPrompt: "You are terse.",
      messages: [user("Hello")],
      reply: sse(
        chunk({ role: "assistant", content: "" }),
        chunk({ content: "Hi" }),
        chunk({ content: " there" }),
        chunk({}, "stop"),
      ),
    });
    expect(request.headers.authorization).toBeUndefined();
    expect(request.url).toBe("/v1/chat/completions");
  });

  it("clamps reasoning, streams thinking and parses usage", async () => {
    await compare({
      capabilities: reasoningModel,
      reasoning: "medium",
      systemPrompt: "Think first.",
      messages: [user("2+2?")],
      reply: sse(
        chunk({ reasoning_content: "Adding " }),
        chunk({ reasoning_content: "two and two." }),
        chunk({ content: "4" }),
        chunk({}, "stop"),
        {
          id: "chatcmpl-1",
          choices: [],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 9,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 6 },
          },
        },
      ),
    });
  });

  it("sends the off level when reasoning is off", async () => {
    await compare({
      capabilities: reasoningModel,
      messages: [user("hi")],
      reply: sse(chunk({ content: "ok" }, "stop")),
    });
  });

  it("assembles streamed tool calls by index", async () => {
    const { ogma } = await compare({
      tools,
      systemPrompt: "Use tools.",
      messages: [user("Look around")],
      reply: sse(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_a",
              type: "function",
              function: { name: "read", arguments: "" },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
        chunk({
          tool_calls: [
            {
              index: 1,
              id: "call_b",
              type: "function",
              function: { name: "shell", arguments: '{"command":' },
            },
          ],
        }),
        chunk({
          tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }],
        }),
        chunk({ tool_calls: [{ index: 1, function: { arguments: '"ls"}' } }] }),
        chunk({}, "tool_calls"),
      ),
    });
    expect(ogma.end.message.content).toMatchObject([
      {
        type: "toolCall",
        id: "call_a",
        name: "read",
        arguments: { path: "a.txt" },
      },
      {
        type: "toolCall",
        id: "call_b",
        name: "shell",
        arguments: { command: "ls" },
      },
    ]);
  });

  it("reports malformed tool arguments and repairs raw control characters", async () => {
    await compare({
      tools,
      messages: [user("go")],
      reply: sse(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_a",
              function: { name: "read", arguments: "{not json" },
            },
          ],
        }),
        chunk({
          tool_calls: [
            {
              index: 1,
              id: "call_b",
              function: {
                name: "shell",
                arguments: '{"command":"echo\ta\\q"}',
              },
            },
          ],
        }),
        chunk({}, "tool_calls"),
      ),
    });
  });

  it("replays a mixed history the same way", async () => {
    const image = {
      type: "image" as const,
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
    };
    const messages: TranscriptMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "see" }, image],
        timestamp: 1,
      },
      assistant([
        {
          type: "thinking",
          thinking: "plan",
          thinkingSignature: "reasoning_content",
        },
        { type: "text", text: "Reading." },
        {
          type: "toolCall",
          id: "call_1",
          name: "read",
          arguments: { path: "a" },
        },
      ]),
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }, image],
        isError: false,
        timestamp: 3,
      },
      assistant(
        [
          {
            type: "toolCall",
            id: "call_2",
            name: "shell",
            arguments: { command: "ls" },
          },
        ],
        { timestamp: 4 },
      ),
      user("never mind", 5),
      assistant([{ type: "text", text: "partial" }], {
        stopReason: "error",
        timestamp: 6,
      }),
      assistant(
        [
          { type: "thinking", thinking: "foreign", thinkingSignature: "sig" },
          { type: "text", text: "From another model." },
          {
            type: "toolCall",
            id: "fc_1|item_with+special/chars=and-a-very-long-suffix-0123456789",
            name: "read",
            arguments: { path: "b" },
          },
        ],
        {
          provider: "openai",
          api: "openai-responses",
          model: "gpt",
          timestamp: 7,
        },
      ),
      {
        role: "toolResult",
        toolCallId:
          "fc_1|item_with+special/chars=and-a-very-long-suffix-0123456789",
        toolName: "read",
        content: [],
        isError: false,
        timestamp: 8,
      },
      user("continue \uD800 with a stray surrogate", 9),
    ];
    await compare({
      tools,
      systemPrompt: "sys",
      messages,
      reply: sse(chunk({ content: "done" }, "stop")),
    });
    await compare({
      tools,
      systemPrompt: "sys",
      messages,
      capabilities: { images: true },
      reply: sse(chunk({ content: "done" }, "stop")),
    });
  });

  it("fits the output cap to the context left after reported usage", async () => {
    const long = "x".repeat(20000);
    await compare({
      contextWindow: 16000,
      maxTokens: 8192,
      messages: [
        user(long),
        assistant([{ type: "text", text: "ok" }], { usage: usage(9000, 10) }),
        user(long, 3),
      ],
      reply: sse(chunk({ content: "ok" }, "stop")),
    });
  });

  it("uses DeepSeek's wire details when the endpoint is named deepseek", async () => {
    await compare({
      provider: "deepseek",
      capabilities: reasoningModel,
      reasoning: "high",
      messages: [
        user("a"),
        assistant([{ type: "text", text: "b" }], { provider: "deepseek" }),
        user("c", 3),
      ],
      reply: sse(chunk({ content: "d" }, "stop")),
    });
  });

  it("adds OpenRouter session and cache headers and keeps reasoning details", async () => {
    const { ogma } = await compare({
      provider: "openrouter",
      model: "anthropic/claude-test",
      capabilities: reasoningModel,
      reasoning: "low",
      sessionId: "session-123",
      systemPrompt: "sys",
      tools,
      messages: [user("hi")],
      reply: sse(
        chunk({
          reasoning: "r1",
          reasoning_details: [
            {
              type: "reasoning.text",
              text: "r1",
              format: "anthropic-claude-v1",
              index: 0,
            },
          ],
        }),
        chunk({
          reasoning: "r2",
          reasoning_details: [
            { type: "reasoning.text", text: "r2", signature: "sig", index: 0 },
          ],
        }),
        chunk({ content: "hello" }, "stop"),
      ),
    });
    expect(ogma.end.message.content[0]).toMatchObject({
      type: "thinking",
      thinkingSignature: expect.stringContaining("r1r2"),
    });
  });

  it("sends a saved key, and an explicit key in its place", async () => {
    const saved = await compare({
      storedKey: "saved-test-key",
      messages: [user("hi")],
      reply: sse(chunk({ content: "ok" }, "stop")),
    });
    expect(saved.request.headers.authorization).toBe("Bearer saved-test-key");
    const explicit = await compare({
      storedKey: "saved-test-key",
      apiKey: "explicit-test-key",
      messages: [user("hi")],
      reply: sse(chunk({ content: "ok" }, "stop")),
    });
    expect(explicit.request.headers.authorization).toBe(
      "Bearer explicit-test-key",
    );
  });

  it("ends with length when the output cap is reached", async () => {
    const { ogma } = await compare({
      messages: [user("long")],
      reply: sse(chunk({ content: "trunc" }, "length")),
    });
    expect(ogma.end).toMatchObject({ type: "done", reason: "length" });
  });

  it.each([
    [
      "a JSON error body",
      400,
      '{"error":{"message":"Bad model","type":"invalid_request_error"}}',
    ],
    ["a JSON body without error", 404, '{"detail":"Not found"}'],
    [
      "an error with a structured message",
      422,
      '{"error":{"message":{"field":"model"}}}',
    ],
    ["a JSON scalar body", 500, '"boom"'],
    ["a JSON null error", 429, '{"error":null,"detail":"slow down"}'],
    ["a text body", 502, "upstream down"],
    ["an empty body", 503, ""],
  ])(
    "words an HTTP error with %s the same way",
    async (_name, status, body) => {
      const { ogma } = await compare({
        messages: [user("hi")],
        reply: (res) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(body);
        },
      });
      expect(ogma.end.type).toBe("error");
    },
  );

  it("surfaces an error inside the stream after partial text", async () => {
    const { ogma } = await compare({
      messages: [user("hi")],
      reply: sse(chunk({ content: "par" }), {
        error: { message: "Overloaded", code: 529 },
      }),
    });
    expect(ogma.end.message.errorMessage).toBe("Overloaded");
  });

  it("fails a stream that ends without a finish reason", async () => {
    const { ogma } = await compare({
      messages: [user("hi")],
      reply: sse(chunk({ content: "cut" })),
    });
    expect(ogma.end.message.errorMessage).toBe(
      "Stream ended without finish_reason",
    );
  });

  it("maps a content filter stop to an error", async () => {
    await compare({
      messages: [user("hi")],
      reply: sse(chunk({ content: "x" }, "content_filter")),
    });
  });

  it("rejects malformed event JSON", async () => {
    await compare({ messages: [user("hi")], reply: sse("data: {oops\n\n") });
  });

  it("parses CRLF line endings and comments", async () => {
    await compare({
      messages: [user("hi")],
      reply: (res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": keep-alive\r\n\r\n");
        res.write(`data: ${JSON.stringify(chunk({ content: "a" }))}\r\n\r\n`);
        res.write(
          `data: ${JSON.stringify(chunk({ content: "b" }, "stop"))}\r\n\r\ndata: [DONE]\r\n\r\n`,
        );
        res.end();
      },
    });
  });
});

describe("Chat Completions transport", () => {
  it("words a refused connection like the SDK", async () => {
    const target = await server(() => {});
    const closed = target.baseUrl;
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    const c: Case = { messages: [user("hi")], reply: () => {} };
    const pi = await run(c, closed, "pi");
    const ogma = await run(c, closed, "ogma");
    // The port is a fresh one on every run.
    const port = (message?: string) => message?.replace(/:\d+$/, ":<port>");
    expect(port(ogma.end.message.errorMessage)).toBe(
      port(pi.end.message.errorMessage),
    );
    expect(ogma.end.message.errorMessage).toMatch(
      /^Connection error\.: .*ECONNREFUSED/,
    );
  });

  it("stops at once when aborted mid-stream", async () => {
    const target = await server((res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(chunk({ content: "first" }))}\n\n`);
      // Never finishes.
    });
    const controller = new AbortController();
    const model = endpointModel({
      provider: "local",
      model: "fixture",
      baseUrl: target.baseUrl,
    });
    const events: TransportEvent[] = [];
    for await (const event of streamEndpoint({
      model: model as unknown as ChatModel,
      messages: [user("hi")],
      signal: controller.signal,
      maxTokens: 100,
      speed: false,
    })) {
      events.push(event);
      if (event.type === "text_delta") controller.abort();
    }
    expect(events.at(-1)).toMatchObject({
      type: "error",
      reason: "aborted",
      error: { stopReason: "aborted", errorMessage: "Request was aborted." },
    });
  });
});

/** pi-ai's provider for a custom endpoint, as Ogma used it before C1. */
async function compatibleEndpointProvider(
  model: ReturnType<typeof endpointModel>,
  credentials?: InMemoryCredentialStore,
): Promise<any> {
  const { stream, streamSimple } = await piAi("api/openai-completions");
  const id = endpointCredentialId(model.baseUrl);
  return {
    id: model.provider,
    name: model.provider,
    baseUrl: model.baseUrl,
    getModels: () => [model],
    auth: {
      apiKey: {
        name: "Endpoint API key",
        async resolve({ credential, signal }: any) {
          signal.throwIfAborted();
          const stored =
            credential ?? (await credentials?.read(id, { signal }));
          signal.throwIfAborted();
          if (stored && (stored.type !== "api_key" || !stored.key?.trim()))
            throw Error("Invalid saved endpoint API key.");
          return {
            auth: stored?.key
              ? { apiKey: stored.key }
              : { apiKey: "local", headers: { Authorization: null } },
          };
        },
      },
    },
    stream,
    streamSimple,
  };
}
