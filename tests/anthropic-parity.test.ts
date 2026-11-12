// Ogma's own Anthropic provider (Messages API with an API key or bearer
// token) against pi-ai 1.5.2's, on the same inputs and the same scripted
// server: the requests on the wire and the parsed turns must match. Offline
// only: no request ever reaches Anthropic. Removed with pi-ai in C8.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { absolute, asPi, piAi, relative } from "./helpers/pi-recording.ts";
import { builtinModel as ownModel } from "../packages/provider/src/models.ts";
import { streamBuiltin } from "../packages/provider/src/providers.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnthropicModel } from "../packages/provider/src/transport/anthropic-messages.ts";
import {
  InMemoryCredentialStore,
  type AssistantMessage,
  type Credential,
  type ThinkingLevel,
  type ToolDefinition,
  type TranscriptMessage,
  type TransportEvent,
} from "../packages/provider/src/types.ts";
import {
  closeServers,
  server,
  settle,
  sse,
  tools,
  user,
  zeroUsage,
  type Captured,
  type Reply,
  type Turn,
} from "./helpers/responses-fixtures.ts";

const ANTHROPIC = "https://api.anthropic.com";
const ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "PI_CACHE_RETENTION",
];
const realFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();
beforeEach(() => {
  // Real credentials in the developer's environment must not leak into the tests.
  for (const name of ENV) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of savedEnv)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  await closeServers();
});

// ---------------------------------------------------------------------------
// Stream events

const begin = (
  extra: Record<string, unknown> = {},
  usage: Record<string, unknown> = {},
) => ({
  type: "message_start",
  message: {
    id: "msg_reply",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [],
    usage: {
      input_tokens: 1000,
      output_tokens: 1,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 50,
      ...usage,
    },
    ...extra,
  },
});
const ping = { type: "ping" };
const text = (index: number, value: string) => [
  {
    type: "content_block_start",
    index,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "text_delta", text: value.slice(0, 2) },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "text_delta", text: value.slice(2) },
  },
  { type: "content_block_stop", index },
];
const thinking = (index: number, value: string) => [
  {
    type: "content_block_start",
    index,
    content_block: { type: "thinking", thinking: "", signature: "" },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "thinking_delta", thinking: value },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "signature_delta", signature: "sig-" },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "signature_delta", signature: "abc" },
  },
  { type: "content_block_stop", index },
];
const toolUse = (index: number, id: string, name: string, json: string) => [
  {
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id, name, input: {} },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: json.slice(0, 4) },
  },
  {
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: json.slice(4) },
  },
  { type: "content_block_stop", index },
];
const end = (
  reason = "end_turn",
  usage: Record<string, unknown> = { output_tokens: 300 },
  extra: Record<string, unknown> = {},
) => [
  {
    type: "message_delta",
    delta: { stop_reason: reason, stop_sequence: null, ...extra },
    usage,
  },
  { type: "message_stop" },
];
const done = sse(begin(), ping, ...text(0, "Hello"), ...end());

// ---------------------------------------------------------------------------
// Running a case through both transports

type Case = {
  model?: string;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  /** A session; each transport gets its own, so their thread states stay apart. */
  session?: string;
  apiKey?: string;
  stored?: Credential;
  env?: Record<string, string>;
  /** Keep api.anthropic.com as the base URL, which turns message threads on. */
  official?: boolean;
  reply: Reply;
};

let sessions = 0;
/** A session id per test, so pi-ai's process-wide thread state never carries over. */
const newSession = () => `session-${++sessions}-${Date.now()}`;

function catalogModel(id: string, baseUrl: string) {
  const model = ownModel("anthropic", id);
  if (!model) throw Error(`Ogma has no anthropic/${id}`);
  return { ...model, baseUrl };
}

/** Sends requests for api.anthropic.com to the local server. */
function intercept(baseUrl: string) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return realFetch(
      url.startsWith(ANTHROPIC) ? baseUrl + url.slice(ANTHROPIC.length) : url,
      init,
    );
  }) as typeof fetch;
}

/** Diagnostics carry their own timestamps. */
const normalize = (turn: Turn): Turn => ({
  ...turn,
  end: {
    ...turn.end,
    message: {
      ...turn.end.message,
      ...(turn.end.message.diagnostics
        ? {
            diagnostics: turn.end.message.diagnostics.map((d) => ({
              ...d,
              timestamp: 0,
            })),
          }
        : {}),
    },
  },
});

async function run(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
  ...observed: unknown[][]
): Promise<{ turn: Turn; credentials: InMemoryCredentialStore }> {
  if (transport === "ogma") return runOn(c, baseUrl, transport);
  const { turn, saved } = await asPi(
    async () => {
      const { turn, credentials } = await runOn(c, baseUrl, "pi");
      return { turn, saved: relative(await credentials.read("anthropic")) };
    },
    ...observed,
  );
  const credentials = new InMemoryCredentialStore();
  if (saved) await credentials.modify("anthropic", async () => absolute(saved));
  return { turn, credentials };
}

async function runOn(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<{ turn: Turn; credentials: InMemoryCredentialStore }> {
  const model = catalogModel(
    c.model ?? "claude-sonnet-4-6",
    c.official ? ANTHROPIC : `${baseUrl.replace(/\/v1$/, "")}`,
  );
  const credentials = new InMemoryCredentialStore();
  if (c.stored) await credentials.modify("anthropic", async () => c.stored);
  for (const [name, value] of Object.entries(c.env ?? {}))
    process.env[name] = value;
  const sessionId = c.session && `${c.session}-${transport}`;
  const events: TransportEvent[] = [];
  const signal = AbortSignal.timeout(5000);
  try {
    if (transport === "pi") {
      const { createModels, anthropicProvider } = await piModule();
      const models = createModels({ credentials });
      models.setProvider(anthropicProvider());
      const stream = models.streamSimple(
        model,
        {
          systemPrompt: c.systemPrompt,
          messages: c.messages as any,
          tools: c.tools as any,
        },
        {
          apiKey: c.apiKey,
          reasoning: c.reasoning,
          sessionId,
          maxTokens: 4096,
          signal,
        },
      );
      for await (const event of stream)
        if (
          ["text_delta", "thinking_delta", "done", "error"].includes(event.type)
        )
          events.push(event as unknown as TransportEvent);
    } else
      for await (const event of streamBuiltin({
        model: model as unknown as AnthropicModel,
        systemPrompt: c.systemPrompt,
        messages: c.messages,
        tools: c.tools,
        apiKey: c.apiKey,
        credentials,
        sessionId,
        signal,
        maxTokens: 4096,
        reasoning: c.reasoning,
      }))
        events.push(event);
  } finally {
    for (const name of Object.keys(c.env ?? {})) delete process.env[name];
  }
  return { turn: normalize(settle(events, transport === "ogma")), credentials };
}

const HEADERS = [
  "x-api-key",
  "authorization",
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "content-type",
  "accept",
  "x-session-affinity",
  "x-session-id",
];

function expectSameRequest(a: Captured, b: Captured) {
  expect(b.url).toBe(a.url);
  expect(b.body).toEqual(a.body);
  for (const name of HEADERS)
    expect([name, b.headers[name]]).toEqual([name, a.headers[name]]);
}

/** Runs a case through both providers and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  if (c.official) intercept(target.baseUrl);
  const pi = await run(c, target.baseUrl, "pi");
  const ogma = await run(c, target.baseUrl, "ogma");
  expect(target.captured).toHaveLength(2);
  const [a, b] = target.captured as [Captured, Captured];
  expectSameRequest(a, b);
  expect(ogma.turn).toEqual(pi.turn);
  return { pi, ogma, request: a };
}

const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  usage: zeroUsage,
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});
const key: Credential = { type: "api_key", key: "sk-ant-api-test" };
const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgo=",
};

describe("Anthropic parity with pi-ai", () => {
  it("streams adaptive thinking and text, caches the prompt and prices usage", async () => {
    const { request, ogma } = await compare({
      stored: key,
      reasoning: "high",
      systemPrompt: "You are terse.",
      messages: [user("2+2?")],
      reply: sse(
        begin(),
        ...thinking(0, "Adding."),
        ...text(1, "4 exactly"),
        ...end("end_turn", {
          output_tokens: 300,
          output_tokens_details: { thinking_tokens: 120 },
        }),
      ),
    });
    expect(request.url).toBe("/v1/messages?beta=true");
    expect(request.headers["x-api-key"]).toBe("sk-ant-api-test");
    expect(request.body.thinking).toEqual({
      type: "adaptive",
      display: "summarized",
    });
    expect(ogma.turn.end.message.content[0]).toMatchObject({
      thinkingSignature: "sig-abc",
    });
  });

  it.each([
    ["claude-sonnet-4-6", undefined],
    ["claude-sonnet-4-5", "medium"],
    ["claude-sonnet-4-5", "xhigh"],
    ["claude-haiku-4-5", undefined],
    ["claude-opus-4-8", "max"],
  ] as const)(
    "sends %s's thinking for reasoning %s",
    async (model, reasoning) => {
      await compare({
        model,
        stored: key,
        reasoning,
        messages: [user("hi")],
        reply: done,
      });
    },
  );

  it("marks each reply's effort for models that change it mid-conversation", async () => {
    const { request, ogma } = await compare({
      model: "claude-sonnet-5-5",
      stored: key,
      reasoning: "medium",
      systemPrompt: "sys",
      messages: [
        user("first"),
        assistant([{ type: "text", text: "one" }], {
          model: "claude-sonnet-5-5",
          providerThinkingLevel: "low",
        }),
        user("second", 3),
        assistant([{ type: "text", text: "two" }], {
          provider: "openai",
          api: "openai-responses",
          model: "gpt-5.5",
          providerThinkingLevel: "high",
          timestamp: 4,
        }),
        user("third", 5),
      ],
      reply: done,
    });
    expect(
      request.body.messages.filter(
        (m: { role: string }) => m.role === "system",
      ),
    ).toEqual([
      { role: "system", content: [], output_config: { effort: "low" } },
      { role: "system", content: [], output_config: { effort: "medium" } },
    ]);
    expect(ogma.turn.end.message.providerThinkingLevel).toBe("medium");
  });

  it("assembles parallel tool calls and reports malformed arguments", async () => {
    const { ogma } = await compare({
      stored: key,
      tools,
      systemPrompt: "Use tools.",
      messages: [user("look")],
      reply: sse(
        begin(),
        ...toolUse(0, "toolu_1", "read", '{"path":"a.txt"}'),
        ...toolUse(1, "toolu_2", "shell", "{not json"),
        ...end("tool_use"),
      ),
    });
    expect(ogma.turn.end).toMatchObject({
      reason: "toolUse",
      message: {
        content: [
          { id: "toolu_1", arguments: { path: "a.txt" } },
          { id: "toolu_2", arguments: {} },
        ],
      },
    });
  });

  it("declares a placeholder tool and answers from a fallback model", async () => {
    const { request, ogma } = await compare({
      model: "claude-fable-5",
      stored: key,
      tools,
      reasoning: "low",
      messages: [user("look")],
      reply: sse(
        begin({ model: "claude-opus-4-8" }),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "fallback" },
        },
        { type: "content_block_stop", index: 0 },
        ...text(1, "From the fallback."),
        ...end(),
      ),
    });
    expect(request.body.tools.at(-1).name).toBe("__pi_deferred_placeholder__");
    expect(request.body.fallbacks).toBeDefined();
    expect(ogma.turn.end.message.responseModel).toBe("claude-opus-4-8");
  });

  it("prices one-hour cache writes and takes the final usage from message_delta", async () => {
    await compare({
      stored: key,
      messages: [user("cache")],
      reply: sse(
        begin(
          {},
          {
            cache_creation_input_tokens: 4000,
            cache_creation: { ephemeral_1h_input_tokens: 3000 },
          },
        ),
        ...text(0, "ok!"),
        ...end("end_turn", {
          input_tokens: 1100,
          output_tokens: 40,
          cache_read_input_tokens: null,
        }),
      ),
    });
  });

  it("replays a mixed history the same way", async () => {
    const messages: TranscriptMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          image,
          { type: "text", text: " " },
        ],
        timestamp: 1,
      },
      assistant([
        { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
        { type: "thinking", thinking: "", thinkingSignature: "" },
        { type: "thinking", thinking: "unsigned", thinkingSignature: "" },
        {
          type: "thinking",
          thinking: "[Reasoning redacted]",
          thinkingSignature: "opaque",
          redacted: true,
        },
        { type: "text", text: "   " },
        { type: "text", text: "Reading." },
        {
          type: "toolCall",
          id: "toolu_1",
          name: "read",
          arguments: { path: "a" },
        },
        {
          type: "toolCall",
          id: "toolu_2",
          name: "shell",
          arguments: { command: "ls" },
        },
      ]),
      {
        role: "toolResult",
        toolCallId: "toolu_1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }, image],
        isError: false,
        timestamp: 3,
      },
      {
        role: "toolResult",
        toolCallId: "toolu_2",
        toolName: "shell",
        content: [{ type: "text", text: "failed" }, image, image],
        isError: true,
        timestamp: 4,
      },
      user("", 5),
      assistant([{ type: "text", text: "partial" }], {
        stopReason: "aborted",
        timestamp: 6,
      }),
      assistant(
        [
          { type: "thinking", thinking: "foreign", thinkingSignature: "x" },
          { type: "text", text: "From another provider." },
          {
            type: "toolCall",
            id: "call_1|fc_weird/id+chars",
            name: "read",
            arguments: { path: "b" },
          },
        ],
        {
          provider: "openai",
          api: "openai-responses",
          model: "gpt-5.5",
          timestamp: 7,
        },
      ),
      user("continue \uD800 with a stray surrogate", 8),
    ];
    await compare({
      stored: key,
      tools,
      systemPrompt: "sys",
      messages,
      reply: done,
    });
  });

  it.each([
    [
      "the length cap",
      sse(begin(), ...text(0, "cut off"), ...end("max_tokens")),
    ],
    [
      "a refusal",
      sse(
        begin(),
        ...end("refusal", {}, { stop_details: { explanation: "No." } }),
      ),
    ],
    ["an unknown stop reason", sse(begin(), ...end("mystery"))],
    [
      "an error event",
      sse(begin(), {
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      }),
    ],
    ["a stream without message_stop", sse(begin(), ...text(0, "half"))],
    ["a stream without a stop reason", sse(begin(), { type: "message_stop" })],
    [
      "malformed event JSON",
      sse(begin(), "event: content_block_start\ndata: {nope\n\n"),
    ],
    [
      "an HTTP error",
      ((res) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "Bad model" },
          }),
        );
      }) satisfies Reply,
    ],
    [
      "an HTTP error without a JSON body",
      ((res) => {
        res.writeHead(403);
        res.end("forbidden");
      }) satisfies Reply,
    ],
  ])("ends %s like pi-ai", async (_, reply) => {
    await compare({ stored: key, messages: [user("hi")], reply });
  });

  it("dispatches a last event that lacks its blank line", async () => {
    await compare({
      stored: key,
      messages: [user("hi")],
      reply: (res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const event of [begin(), ...text(0, "Hi"), ...end()])
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end(`event: ping\ndata: {"type":"ping"}`);
      },
    });
  });
});

describe("Anthropic message threads", () => {
  // A reply from the server, then the next turn that builds on it.
  const firstTurn = (model?: string): Case => ({
    official: true,
    model,
    stored: key,
    systemPrompt: "sys",
    tools,
    messages: [user("first")],
    reply: done,
  });

  async function twoTurns(
    secondReply: (attempt: number) => Reply,
    model?: string,
  ) {
    let requests = 0;
    const target = await server((res) => {
      // Each transport sends a first turn, the second turn, then any resend.
      const attempt = (requests++ % 3) + 1;
      (attempt === 1 ? done : secondReply(attempt))(res);
    });
    intercept(target.baseUrl);
    const results = [];
    for (const transport of ["pi", "ogma"] as const) {
      const session = newSession();
      const first = await run(
        { ...firstTurn(model), session },
        target.baseUrl,
        transport,
      );
      const second = await run(
        {
          ...firstTurn(model),
          session,
          messages: [user("first"), first.turn.end.message, user("second", 3)],
        },
        target.baseUrl,
        transport,
      );
      results.push({ first: first.turn, second: second.turn });
    }
    return { results, captured: target.captured };
  }

  it("creates a thread and continues it with only the new messages", async () => {
    let n = 0;
    const target = await server((res) => {
      n++;
      sse(begin({ id: `msg_${n}` }), ...text(0, `Reply ${n}`), ...end())(res);
    });
    intercept(target.baseUrl);
    for (const transport of ["pi", "ogma"] as const) {
      const session = newSession();
      n = 0;
      const first = await run(
        { ...firstTurn(), session },
        target.baseUrl,
        transport,
      );
      await run(
        {
          ...firstTurn(),
          session,
          messages: [user("first"), first.turn.end.message, user("second", 3)],
        },
        target.baseUrl,
        transport,
      );
    }
    const [piFirst, piSecond, ogmaFirst, ogmaSecond] =
      target.captured as Captured[];
    expectSameRequest(piFirst!, ogmaFirst!);
    expectSameRequest(piSecond!, ogmaSecond!);
    expect(piFirst!.body.thread).toEqual({ type: "create" });
    expect(piSecond!.body.thread).toEqual({
      type: "continue",
      previous_message_id: "msg_1",
    });
    expect(piSecond!.body.system).toBeUndefined();
    expect(piSecond!.body.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "second",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
    expect(piFirst!.headers["anthropic-beta"]).toContain(
      "message-threads-2026-08-12",
    );
  });

  it.each([
    [
      "an expired thread with a new one",
      {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "thread expired",
          details: { error_code: "thread_not_found" },
        },
      },
    ],
    [
      "an endpoint without threads by dropping them",
      {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "thread: Extra inputs are not permitted",
        },
      },
    ],
  ])("answers %s", async (_, rejection) => {
    const { results, captured } = await twoTurns((attempt) =>
      attempt === 2
        ? (res) => {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify(rejection));
          }
        : done,
    );
    expect(results[1]).toEqual(results[0]);
    expect(results[0]!.second.end.message.diagnostics).toHaveLength(1);
    // Each transport: first turn, rejected continue, resend.
    expect(captured).toHaveLength(6);
    for (let i = 0; i < 3; i++)
      expectSameRequest(captured[i]!, captured[i + 3]!);
  });
});

describe("Anthropic credentials", () => {
  it("prefers an explicit key, then the stored one, then the environment", async () => {
    const explicit = await compare({
      apiKey: "sk-explicit",
      stored: key,
      env: { ANTHROPIC_API_KEY: "sk-env" },
      messages: [user("hi")],
      reply: done,
    });
    expect(explicit.request.headers["x-api-key"]).toBe("sk-explicit");
    const bearer = await compare({
      env: {
        ANTHROPIC_AUTH_TOKEN: "gateway-token",
        ANTHROPIC_API_KEY: "sk-env",
      },
      messages: [user("hi")],
      reply: done,
    });
    expect(bearer.request.headers.authorization).toBe("Bearer gateway-token");
    expect(bearer.request.headers["x-api-key"]).toBeUndefined();
    const env = await compare({
      env: { ANTHROPIC_API_KEY: "sk-env" },
      messages: [user("hi")],
      reply: done,
    });
    expect(env.request.headers["x-api-key"]).toBe("sk-env");
  });

  it("reports an unconfigured provider without a request", async () => {
    const target = await server(done);
    const pi = await run(
      { messages: [user("hi")], reply: done },
      target.baseUrl,
      "pi",
    );
    const ogma = await run(
      { messages: [user("hi")], reply: done },
      target.baseUrl,
      "ogma",
    );
    expect(ogma.turn).toEqual(pi.turn);
    expect(target.captured).toHaveLength(0);
  });
});

describe("Anthropic through Ogma's provider", () => {
  it("serves an API key with Ogma's transport", async () => {
    const seen: { agent: string | null; auth: string | null }[] = [];
    globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        agent: headers.get("user-agent"),
        auth: headers.get("x-api-key") ?? headers.get("authorization"),
      });
      return new Response(
        [begin(), ...text(0, "Hello"), ...end()]
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("anthropic", async () => key);
    const provider = await createProvider({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      credentials,
    });
    const events = [];
    for await (const event of provider.stream({
      system: "test",
      messages: [{ role: "user", text: "Hi", timestamp: 1 }],
      tools: [],
      signal: AbortSignal.timeout(5000),
    }))
      events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      message: { text: "Hello" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ auth: "sk-ant-api-test" });
    expect(seen[0]!.agent).toMatch(/^ogma \(/);
  });

  it("saves an API key through Ogma's login", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-anthropic-"));
    try {
      const credentials = new InMemoryCredentialStore();
      const prompts: string[] = [];
      await new ProviderCatalog(home, credentials).login(
        "anthropic",
        "api_key",
        {
          prompt: async (prompt) => {
            prompts.push(prompt.message);
            return "sk-ant-typed";
          },
          notify: () => {},
        },
      );
      expect(prompts).toEqual(["Enter Anthropic API key"]);
      expect(await credentials.read("anthropic")).toEqual({
        type: "api_key",
        key: "sk-ant-typed",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

/** pi-ai's models and anthropic provider, loaded only while recording. */
async function piModule() {
  const { createModels } = await piAi("models");
  const { anthropicProvider } = await piAi("providers/anthropic");
  return { createModels, anthropicProvider };
}
