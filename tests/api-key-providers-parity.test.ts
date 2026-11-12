// The API-key services Ogma serves itself (DeepSeek, Z.AI, Qwen, Groq, Kimi,
// MiniMax ...) against pi-ai 1.5.2, which sends them through its
// openai-completions or anthropic-messages transport: on the same inputs and
// the same scripted server, the requests on the wire and the parsed turns must
// match. Every catalog model is checked at every reasoning level it offers.
// Endpoints pi-ai lacks are checked against the pi-ai provider whose models
// they serve. Offline only. Removed with pi-ai in C8.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { asPi, piAi } from "./helpers/pi-recording.ts";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import {
  builtinModel,
  builtinModels,
} from "../packages/provider/src/models.ts";
import {
  builtinProviders,
  streamBuiltin,
} from "../packages/provider/src/providers.ts";
import {
  loginOpenRouter,
  OPENROUTER_AUTHORIZE_URL,
  OPENROUTER_KEYS_URL,
  pastedCode,
} from "../packages/provider/src/oauth/openrouter.ts";
import { CHAT_COMPLETIONS_API } from "../packages/provider/src/transport/openai-chat.ts";
import { ANTHROPIC_API } from "../packages/provider/src/transport/anthropic-messages.ts";
import { RESPONSES_API } from "../packages/provider/src/transport/openai-responses.ts";
import { GOOGLE_API } from "../packages/provider/src/transport/google-generative-ai.ts";
import type {
  ChatCompat,
  ChatModel,
} from "../packages/provider/src/transport/openai-chat.ts";
import { supportedThinkingLevels } from "../packages/provider/src/transport/shared.ts";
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
  completed,
  created,
  message,
  server,
  sse as responsesSse,
  settle,
  tools,
  user,
  zeroUsage,
  type Captured,
  type Reply,
  type Turn,
} from "./helpers/responses-fixtures.ts";

afterEach(closeServers);

/** A catalog model's declared Chat Completions settings. */
const compatOf = (model: { compat?: object }) =>
  model.compat as ChatCompat | undefined;

/** Providers with parity tests of their own (sign-ins, threads, Gemini). */
const TESTED_ELSEWHERE = new Set(["anthropic", "google", "openai", "xai"]);
const services = Object.keys(builtinProviders).filter(
  (id) => !TESTED_ELSEWHERE.has(id),
);
const chatProviders = services.filter((id) =>
  builtinProviders[id]!.apis.includes(CHAT_COMPLETIONS_API),
);

/** Endpoints pi-ai lacks, and the pi-ai providers whose models they serve. */
const SOURCES: Record<string, string[]> = {
  "kimi-coding-global": ["kimi-coding"],
  "zai-api": ["zai"],
  zhipuai: ["zai-coding-cn", "zai"],
};

// ---------------------------------------------------------------------------
// Stream chunks

const sse =
  (...events: (object | string)[]): Reply =>
  (res: ServerResponse) => {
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
const ok = sse(chunk({ content: "Hel" }), chunk({ content: "lo" }, "stop"));

/** A Messages API stream: each event under its type's name. */
const messagesStream =
  (...events: Record<string, unknown>[]): Reply =>
  (res: ServerResponse) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of events)
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  };
const messagesOk = messagesStream(
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "served-model",
      content: [],
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "", signature: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "hm" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "sig" },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Hello" },
  },
  { type: "content_block_stop", index: 1 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 20 },
  },
  { type: "message_stop" },
);
/** A Gemini stream: a text part, then the finish with usage. */
const geminiOk: Reply = (res: ServerResponse) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    { candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] },
    {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "lo" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 20,
        totalTokenCount: 120,
      },
    },
  ])
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
};
const responsesOk = responsesSse(created, ...message(0, "Hello"), completed());
/** A successful reply in the model's wire API. */
const okFor = (api: string) =>
  api === ANTHROPIC_API
    ? messagesOk
    : api === GOOGLE_API
      ? geminiOk
      : api === CHAT_COMPLETIONS_API
        ? ok
        : responsesOk;
/** The wire API a provider's model is served on. */
const apiOf = (provider: string, model: string) =>
  builtinModel(provider, model)?.api ?? builtinProviders[provider]!.apis[0]!;

// ---------------------------------------------------------------------------
// Running a case through both transports

type Case = {
  provider: string;
  model: string;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  sessionId?: string;
  apiKey?: string;
  stored?: Credential;
  reply: Reply;
};

/** The pi-ai provider serving this model: the provider itself, or its source. */
function piSource(provider: string, id: string) {
  for (const source of SOURCES[provider] ?? [provider])
    if (builtinModel(source, id)) return source;
  throw Error(`pi-ai has no ${provider}/${id}`);
}

/** The model at the test server; Messages API base URLs carry no /v1. */
function atServer<T extends { api: string }>(model: T, baseUrl: string): T {
  return {
    ...model,
    baseUrl:
      model.api === ANTHROPIC_API ? baseUrl.replace(/\/v1$/, "") : baseUrl,
  };
}

const key: Credential = { type: "api_key", key: "test-key" };

async function run(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<Turn> {
  if (transport === "pi") return asPi(() => runPi(c, baseUrl));
  const model = atServer(builtinModel(c.provider, c.model)!, baseUrl);
  const credentials = new InMemoryCredentialStore();
  const stored = c.stored === undefined && !c.apiKey ? key : c.stored;
  if (stored) await credentials.modify(c.provider, async () => stored);
  const events: TransportEvent[] = [];
  for await (const event of streamBuiltin({
    model: model as unknown as ChatModel,
    systemPrompt: c.systemPrompt,
    messages: c.messages,
    tools: c.tools,
    apiKey: c.apiKey,
    credentials,
    sessionId: c.sessionId,
    signal: AbortSignal.timeout(5000),
    maxTokens: 4096,
    reasoning: c.reasoning,
  }))
    events.push(event);
  return settle(events);
}

async function runPi(c: Case, baseUrl: string): Promise<Turn> {
  const source = piSource(c.provider, c.model);
  const { builtinModels: piCatalog } = await piAi("providers/all");
  const { createModels } = await piAi("models");
  const model = atServer(piCatalog().getModel(source, c.model)!, baseUrl);
  const credentials = new InMemoryCredentialStore();
  const stored = c.stored === undefined && !c.apiKey ? key : c.stored;
  if (stored) await credentials.modify(source, async () => stored);
  const events: TransportEvent[] = [];
  const models = createModels({ credentials });
  const module = await piAi(`providers/${source}`);
  const factory = Object.values(module).find(
    (value) => typeof value === "function",
  ) as () => any;
  models.setProvider(factory());
  // History from the endpoint pi-ai lacks counts as its source's.
  const messages = c.messages.map((m) =>
    m.role === "assistant" && m.provider === c.provider
      ? { ...m, provider: source }
      : m,
  );
  for await (const event of models.streamSimple(
    model,
    { systemPrompt: c.systemPrompt, messages, tools: c.tools },
    {
      apiKey: c.apiKey,
      reasoning: c.reasoning,
      sessionId: c.sessionId,
      maxTokens: 4096,
      signal: AbortSignal.timeout(5000),
    },
  ))
    if (["text_delta", "thinking_delta", "done", "error"].includes(event.type))
      events.push(event);
  const turn = settle(events, false);
  // pi-ai's reply names the provider it went through.
  turn.end.message.provider = c.provider;
  return turn;
}

const HEADERS = [
  "authorization",
  "x-api-key",
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "content-type",
  "accept",
  "session_id",
  "x-client-request-id",
  "x-session-affinity",
  "x-session-id",
  "x-opencode-session",
  "http-referer",
  "x-title",
];

function expectSameRequest(a: Captured, b: Captured, label = "") {
  expect([label, b.url]).toEqual([label, a.url]);
  expect([label, b.body]).toEqual([label, a.body]);
  for (const name of HEADERS)
    expect([label, name, b.headers[name]]).toEqual([
      label,
      name,
      a.headers[name],
    ]);
  expect(b.headers["user-agent"]).toMatch(/^ogma \(/);
}

/** Runs a case through both transports and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  const pi = await run(c, target.baseUrl, "pi");
  const ogma = await run(c, target.baseUrl, "ogma");
  expect(target.captured).toHaveLength(2);
  const [a, b] = target.captured as [Captured, Captured];
  expectSameRequest(a, b, `${c.provider}/${c.model}`);
  expect(ogma).toEqual(pi);
  return { pi, ogma, request: a };
}

const assistant = (
  provider: string,
  model: string,
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: apiOf(provider, model),
  provider,
  model,
  usage: zeroUsage,
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});

/** A turn with thinking, a tool call and its result, then a new question. */
const history = (provider: string, model: string): TranscriptMessage[] => [
  user("read a"),
  assistant(provider, model, [
    {
      type: "thinking",
      thinking: "I should read it.",
      // Responses replays its reasoning item; the others take a name or token.
      thinkingSignature:
        apiOf(provider, model) === RESPONSES_API
          ? JSON.stringify({
              type: "reasoning",
              id: "rs_1",
              summary: [{ type: "summary_text", text: "I should read it." }],
            })
          : "reasoning_content",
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
    content: [{ type: "text", text: "contents" }],
    isError: false,
    timestamp: 3,
  },
  user("and now?", 4),
];

// ---------------------------------------------------------------------------

describe("API-key services", () => {
  it("serve exactly the catalog's providers, each model on a wire API its provider speaks", () => {
    expect(new Set(builtinModels().map((m) => m.provider))).toEqual(
      new Set(Object.keys(builtinProviders)),
    );
    for (const provider of services)
      for (const model of builtinModels(provider))
        expect([
          provider,
          model.id,
          builtinProviders[provider]!.apis.includes(model.api),
        ]).toEqual([provider, model.id, true]);
  });

  it("serve the endpoints pi-ai lacks at their documented base URLs", () => {
    const urls = Object.fromEntries(
      Object.keys(SOURCES).map((provider) => [
        provider,
        [...new Set(builtinModels(provider).map((m) => m.baseUrl))],
      ]),
    );
    expect(urls).toEqual({
      "kimi-coding-global": ["https://api.kimi.ai/coding/v1"],
      "zai-api": ["https://api.z.ai/api/paas/v4"],
      zhipuai: ["https://open.bigmodel.cn/api/paas/v4"],
    });
    // Otherwise the same models as pi-ai's.
    for (const provider of Object.keys(SOURCES))
      for (const model of builtinModels(provider)) {
        const source = builtinModel(piSource(provider, model.id), model.id);
        expect({ ...model, provider: "", baseUrl: "" }).toEqual(
          JSON.parse(JSON.stringify({ ...source, provider: "", baseUrl: "" })),
        );
      }
  });

  it("lists the endpoints pi-ai lacks for sign-in, with their keys", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-catalog-"));
    const saved = process.env.ZHIPU_API_KEY;
    process.env.ZHIPU_API_KEY = "from-env";
    try {
      const catalog = new ProviderCatalog(home, new InMemoryCredentialStore());
      const providers = await catalog.providers();
      for (const id of Object.keys(SOURCES))
        expect(providers.find((p) => p.id === id)).toMatchObject({
          name: builtinProviders[id]!.name,
          methods: [{ id: "api_key" }],
        });
      expect(providers.find((p) => p.id === "zhipuai")).toMatchObject({
        configured: true,
        source: "environment",
        ambientSource: "ZHIPU_API_KEY",
      });
      expect(providers.find((p) => p.id === "kimi-coding")?.methods).toEqual([
        { id: "api_key", label: "Sign in with an API key" },
      ]);
    } finally {
      if (saved === undefined) delete process.env.ZHIPU_API_KEY;
      else process.env.ZHIPU_API_KEY = saved;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("send every catalog model the same request at every reasoning level", async () => {
    let pairs = 0;
    const targets = new Map<string, Awaited<ReturnType<typeof server>>>();
    for (const provider of services) {
      for (const model of builtinModels(provider)) {
        let target = targets.get(model.api);
        if (!target)
          targets.set(model.api, (target = await server(okFor(model.api))));
        const levels = supportedThinkingLevels(model) as (
          ThinkingLevel | "off"
        )[];
        for (const level of levels) {
          const c: Case = {
            provider,
            model: model.id,
            systemPrompt: "You are terse.",
            tools,
            sessionId: "session-1",
            reasoning: level === "off" ? undefined : level,
            messages: model.reasoning
              ? history(provider, model.id)
              : [user("hi")],
            reply: okFor(model.api),
          };
          const pi = await run(c, target.baseUrl, "pi");
          const ogma = await run(c, target.baseUrl, "ogma");
          const [a, b] = target.captured.splice(0) as [Captured, Captured];
          if (!b)
            throw Error(
              `${provider}/${model.id}@${level}: ${JSON.stringify([a?.url, pi.end, ogma.end]).slice(0, 1500)}`,
            );
          expectSameRequest(a, b, `${provider}/${model.id}@${level}`);
          expect(ogma).toEqual(pi);
          expect([provider, model.id, pi.end.type]).toEqual([
            provider,
            model.id,
            "done",
          ]);
          pairs++;
        }
      }
    }
    expect(pairs).toBeGreaterThan(300);
  }, 180_000);
});

describe("Chat Completions dialects", () => {
  it("DeepSeek: thinking switch, reasoning_content replay and cache hits", async () => {
    const { request, ogma } = await compare({
      provider: "deepseek",
      model: "deepseek-flash",
      reasoning: "high",
      tools,
      messages: history("deepseek", "deepseek-flash"),
      reply: sse(
        chunk({ reasoning_content: "Think" }),
        chunk({ reasoning_content: "ing" }),
        chunk({ content: "Done" }),
        chunk({}, "stop", {
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_cache_hit_tokens: 600,
            completion_tokens_details: { reasoning_tokens: 20 },
          },
        }),
      ),
    });
    expect(request.body).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      max_tokens: expect.any(Number),
    });
    expect(request.body.messages[1]).toMatchObject({
      role: "assistant",
      reasoning_content: "I should read it.",
    });
    expect(ogma.deltas).toEqual([
      "thinking:Think",
      "thinking:ing",
      "text:Done",
    ]);
    expect(ogma.end.message.usage).toMatchObject({
      input: 400,
      cacheRead: 600,
    });
  });

  it("DeepSeek: turns thinking off", async () => {
    const { request } = await compare({
      provider: "deepseek",
      model: "deepseek-flash",
      messages: [user("hi")],
      reply: ok,
    });
    expect(request.body.thinking).toEqual({ type: "disabled" });
    expect(request.body.reasoning_effort).toBeUndefined();
  });

  it("Z.AI: thinking object, streamed tool arguments and strict flags", async () => {
    const model = builtinModels("zai").find((m) => m.reasoning)!.id;
    const { request, ogma } = await compare({
      provider: "zai",
      model,
      reasoning: "high",
      tools,
      messages: [user("read a")],
      reply: sse(
        chunk({ reasoning_content: "plan" }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_9",
              type: "function",
              function: { name: "read", arguments: '{"pa' },
            },
          ],
        }),
        chunk({
          tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }],
        }),
        chunk({}, "tool_calls"),
      ),
    });
    expect(request.body).toMatchObject({
      thinking: { type: "enabled", clear_thinking: false },
      tool_stream: true,
    });
    expect(request.body.tools[0].function.strict).toBe(false);
    expect(ogma.end.message.content.at(-1)).toMatchObject({
      type: "toolCall",
      id: "call_9",
      arguments: { path: "a" },
    });
  });

  it("Qwen: enable_thinking with and without reasoning", async () => {
    const model = builtinModels("qwen-token-plan").find(
      (m) => m.reasoning && compatOf(m)?.supportsReasoningEffort === true,
    )!.id;
    const on = await compare({
      provider: "qwen-token-plan",
      model,
      reasoning: "medium",
      messages: [user("hi")],
      reply: ok,
    });
    expect(on.request.body.enable_thinking).toBe(true);
    const off = await compare({
      provider: "qwen-token-plan",
      model,
      messages: [user("hi")],
      reply: ok,
    });
    expect(off.request.body.enable_thinking).toBe(false);
  });

  it("Baseten: chat template arguments and session affinity headers", async () => {
    const model = builtinModels("baseten").find(
      (m) => compatOf(m)?.thinkingFormat === "baseten",
    )!.id;
    const { request } = await compare({
      provider: "baseten",
      model,
      reasoning: "high",
      sessionId: "session-42",
      messages: [user("hi")],
      reply: ok,
    });
    expect(request.body.chat_template_args).toEqual({ enable_thinking: true });
    expect(request.headers["x-session-affinity"]).toBe("session-42");
  });

  it("Together and Ant Ling: nested reasoning objects", async () => {
    const together = builtinModels("together").find(
      (m) => compatOf(m)?.thinkingFormat === "together" && m.reasoning,
    )!.id;
    const a = await compare({
      provider: "together",
      model: together,
      reasoning: "high",
      messages: [user("hi")],
      reply: ok,
    });
    expect(a.request.body.reasoning).toEqual({ enabled: true });
    const ling = builtinModels("ant-ling").find((m) => m.reasoning)!;
    const level = supportedThinkingLevels(ling).find((l) => l !== "off") as
      ThinkingLevel | undefined;
    const b = await compare({
      provider: "ant-ling",
      model: ling.id,
      reasoning: level,
      messages: [user("hi")],
      reply: ok,
    });
    if (level) expect(b.request.body.reasoning).toBeDefined();
  });

  it("MiniMax: Messages API with its key, thinking and adaptive models", async () => {
    for (const model of ["MiniMax-M3", "MiniMax-M3.1-Flash"]) {
      const { request, ogma } = await compare({
        provider: "minimax-cn",
        model,
        reasoning: "high",
        systemPrompt: "sys",
        tools,
        messages: [user("hi")],
        reply: messagesOk,
      });
      expect(request.url).toMatch(/^\/v1\/messages/);
      expect(request.headers["x-api-key"]).toBe("test-key");
      expect(request.body.thinking).toBeDefined();
      expect(ogma.deltas).toEqual(["thinking:hm", "text:Hello"]);
    }
  });

  it("Kimi Code outside China: Kimi For Coding's request at api.kimi.ai", async () => {
    const { request } = await compare({
      provider: "kimi-coding-global",
      model: "kimi-for-coding",
      reasoning: "high",
      messages: history("kimi-coding-global", "kimi-for-coding"),
      reply: ok,
    });
    expect(request.body.messages[1]).toMatchObject({
      reasoning_content: "I should read it.",
    });
  });

  it("an explicit key goes in place of a stored one", async () => {
    const { request } = await compare({
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      apiKey: "explicit-key",
      stored: key,
      messages: [user("hi")],
      reply: ok,
    });
    expect(request.headers.authorization).toBe("Bearer explicit-key");
  });

  it("a provider error ends the turn the same way", async () => {
    const { ogma } = await compare({
      provider: "cerebras",
      model: builtinModels("cerebras")[0]!.id,
      messages: [user("hi")],
      reply: (res) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad request" } }));
      },
    });
    expect(ogma.end).toMatchObject({ type: "error" });
  });

  it("explains that a saved Kimi account sign-in is not supported", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("kimi-coding", async () => ({
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 60_000,
    }));
    const events: TransportEvent[] = [];
    for await (const event of streamBuiltin({
      model: builtinModels("kimi-coding")[0] as unknown as ChatModel,
      messages: [user("hi")],
      credentials,
      maxTokens: 1024,
      env: {},
    }))
      events.push(event);
    expect(events).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({
          errorMessage:
            "Ogma does not support Kimi For Coding account sign-in. Use a Kimi API key: run /login, or set KIMI_API_KEY.",
        }),
      }),
    ]);
  });
});

describe("Gateways", () => {
  const first = (provider: string, api: string) =>
    builtinModels(provider).find((m) => m.api === api)!;

  it("OpenCode: every wire API carries the session header", async () => {
    for (const provider of ["opencode", "opencode-go"])
      for (const api of builtinProviders[provider]!.apis) {
        const model = builtinModels(provider).find((m) => m.api === api);
        if (!model) continue;
        const { request } = await compare({
          provider,
          model: model.id,
          sessionId: "session-1",
          messages: [user("hi")],
          reply: okFor(api),
        });
        expect([provider, api, request.headers["x-opencode-session"]]).toEqual([
          provider,
          api,
          "session-1",
        ]);
      }
  });

  it("OpenRouter: Claude on the Messages API, the rest on Chat Completions", async () => {
    for (const api of [ANTHROPIC_API, CHAT_COMPLETIONS_API]) {
      const model = first("openrouter", api);
      await compare({
        provider: "openrouter",
        model: model.id,
        reasoning: model.reasoning ? "high" : undefined,
        messages: [user("hi")],
        reply: okFor(api),
      });
    }
  });

  it("OpenRouter: a signed-in key is sent like an API key", async () => {
    const model = first("openrouter", CHAT_COMPLETIONS_API);
    const { request } = await compare({
      provider: "openrouter",
      model: model.id,
      messages: [user("hi")],
      stored: {
        type: "oauth",
        access: "sk-or-signed-in",
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      },
      reply: ok,
    });
    expect(request.headers.authorization).toBe("Bearer sk-or-signed-in");
  });
});

describe("Sign in with OpenRouter", () => {
  const exchanged: { url: string; body: any }[] = [];
  const fakeFetch = (status: number, body: unknown) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      exchanged.push({
        url: String(url),
        body: JSON.parse(String(init!.body)),
      });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  const interaction = (onUrl: (url: URL) => Promise<string | void>) => {
    const signal = new AbortController().signal;
    let pasted!: (value: string) => void;
    return {
      signal,
      notify(event: { type: string; url?: string }) {
        if (event.type === "auth_url")
          void onUrl(new URL(event.url!)).then((v) => v && pasted(v));
      },
      prompt: () => new Promise<string>((resolve) => (pasted = resolve)),
    } as any;
  };
  afterEach(() => void exchanged.splice(0));

  it("returns through the browser callback and trades the code for a key", async () => {
    let page: Promise<string> = Promise.resolve("");
    const credential = await loginOpenRouter(
      interaction(async (url) => {
        expect(url.origin + url.pathname).toBe(OPENROUTER_AUTHORIZE_URL);
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        const callback = new URL(url.searchParams.get("callback_url")!);
        expect(callback.hostname).toBe("127.0.0.1");
        callback.searchParams.set("code", "code-1");
        page = fetch(callback).then((r) => r.text());
        await page;
      }),
      fakeFetch(200, { key: "sk-or-1" }),
    );
    expect(credential).toEqual({
      type: "oauth",
      access: "sk-or-1",
      refresh: "",
      expires: Number.MAX_SAFE_INTEGER,
    });
    expect(await page).toContain("OpenRouter is connected to Ogma.");
    expect(exchanged).toEqual([
      {
        url: OPENROUTER_KEYS_URL,
        body: {
          code: "code-1",
          code_verifier: expect.any(String),
          code_challenge_method: "S256",
        },
      },
    ]);
  });

  it("takes a pasted redirect URL and reports a failed exchange", async () => {
    await expect(
      loginOpenRouter(
        interaction(async () => "http://127.0.0.1:1/cb?code=code-2"),
        fakeFetch(403, { error: { message: "denied" } }),
      ),
    ).rejects.toThrow(
      "OpenRouter OAuth key exchange failed (HTTP 403): denied",
    );
    expect(exchanged[0]!.body.code).toBe("code-2");
    expect(pastedCode("code-3")).toBe("code-3");
    expect(pastedCode("code=code-4&x=1")).toBe("code-4");
  });

  it("is offered beside the API key", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-catalog-"));
    try {
      const providers = await new ProviderCatalog(
        home,
        new InMemoryCredentialStore(),
      ).providers();
      expect(providers.find((p) => p.id === "openrouter")?.methods).toEqual([
        { id: "oauth", label: "Sign in with OpenRouter" },
        { id: "api_key", label: "Sign in with an API key" },
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
