// Ogma's own Gemini provider (Gemini API with an API key) against pi-ai
// 1.5.2's, which sends through @google/genai: on the same inputs and the same
// scripted server, the requests on the wire and the parsed turns must match.
// Offline only: no request ever reaches Google. Removed with pi-ai in C8.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asPi, piAi } from "./helpers/pi-recording.ts";
import { builtinModel as ownModel } from "../packages/provider/src/models.ts";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import { streamBuiltin } from "../packages/provider/src/providers.ts";
import type { GoogleModel } from "../packages/provider/src/transport/google-generative-ai.ts";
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
  tools,
  user,
  zeroUsage,
  type Captured,
  type Reply,
  type Turn,
} from "./helpers/responses-fixtures.ts";

const realFetch = globalThis.fetch;
let savedKey: string | undefined;
beforeEach(() => {
  // A real key in the developer's environment must not leak into the tests.
  savedKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedKey;
  await closeServers();
});

// ---------------------------------------------------------------------------
// Stream chunks

/** A Gemini stream: one `data:` event per chunk, or raw text. */
const stream =
  (...chunks: (Record<string, unknown> | string)[]): Reply =>
  (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of chunks)
      res.write(
        typeof chunk === "string"
          ? chunk
          : `data: ${JSON.stringify(chunk)}\r\n\r\n`,
      );
    res.end();
  };
const parts = (
  list: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) => ({
  candidates: [{ content: { role: "model", parts: list }, index: 0, ...extra }],
  responseId: "resp_1",
  modelVersion: "gemini",
});
const finish = (reason = "STOP", usage: Record<string, unknown> = {}) => ({
  candidates: [
    { content: { role: "model", parts: [{ text: "" }] }, finishReason: reason },
  ],
  usageMetadata: {
    promptTokenCount: 1000,
    candidatesTokenCount: 300,
    cachedContentTokenCount: 200,
    thoughtsTokenCount: 120,
    totalTokenCount: 1420,
    ...usage,
  },
  responseId: "resp_1",
});
const done = stream(
  parts([{ text: "Hel" }]),
  parts([{ text: "lo" }]),
  finish(),
);

// ---------------------------------------------------------------------------
// Running a case through both transports

type Case = {
  model?: string;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  apiKey?: string;
  stored?: Credential;
  env?: Record<string, string>;
  reply: Reply;
};

function catalogModel(id: string, baseUrl: string) {
  const model = ownModel("google", id);
  if (!model) throw Error(`Ogma has no google/${id}`);
  return { ...model, baseUrl };
}

/** Generated function call ids carry a time and a process-wide counter. */
const normalize = (turn: Turn): Turn => ({
  ...turn,
  end: {
    ...turn.end,
    message: {
      ...turn.end.message,
      content: turn.end.message.content.map((block) =>
        block.type === "toolCall"
          ? { ...block, id: block.id.replace(/_\d+_\d+$/, "_<generated>") }
          : block,
      ),
    },
  },
});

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
  const model = catalogModel(c.model ?? "gemini-3-flash-preview", baseUrl);
  const credentials = new InMemoryCredentialStore();
  if (c.stored) await credentials.modify("google", async () => c.stored);
  for (const [name, value] of Object.entries(c.env ?? {}))
    process.env[name] = value;
  const events: TransportEvent[] = [];
  const signal = AbortSignal.timeout(5000);
  try {
    if (transport === "pi") {
      const { createModels, googleProvider } = await piModule();
      const models = createModels({ credentials });
      models.setProvider(googleProvider());
      for await (const event of models.streamSimple(
        model,
        {
          systemPrompt: c.systemPrompt,
          messages: c.messages as any,
          tools: c.tools as any,
        },
        { apiKey: c.apiKey, reasoning: c.reasoning, maxTokens: 4096, signal },
      ))
        if (
          ["text_delta", "thinking_delta", "done", "error"].includes(event.type)
        )
          events.push(event as unknown as TransportEvent);
    } else
      for await (const event of streamBuiltin({
        model: model as unknown as GoogleModel,
        systemPrompt: c.systemPrompt,
        messages: c.messages,
        tools: c.tools,
        apiKey: c.apiKey,
        credentials,
        signal,
        maxTokens: 4096,
        reasoning: c.reasoning,
      }))
        events.push(event);
  } finally {
    for (const name of Object.keys(c.env ?? {})) delete process.env[name];
  }
  return normalize(settle(events, transport === "ogma"));
}

function expectSameRequest(a: Captured, b: Captured) {
  expect(b.url).toBe(a.url);
  expect(b.body).toEqual(a.body);
  for (const name of ["content-type", "x-goog-api-key", "authorization"])
    expect([name, b.headers[name]]).toEqual([name, a.headers[name]]);
  // Ogma does not pose as the SDK.
  expect(b.headers["x-goog-api-client"]).toBeUndefined();
  expect(b.headers["user-agent"]).toMatch(/^ogma \(/);
}

/** Runs a case through both providers and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  const pi = await run(c, target.baseUrl, "pi");
  const ogma = await run(c, target.baseUrl, "ogma");
  expect(target.captured).toHaveLength(2);
  const [a, b] = target.captured as [Captured, Captured];
  expectSameRequest(a, b);
  expect(ogma).toEqual(pi);
  return { pi, ogma, request: a };
}

const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "google-generative-ai",
  provider: "google",
  model: "gemini-3-flash-preview",
  usage: zeroUsage,
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});
const key: Credential = { type: "api_key", key: "gemini-test-key" };
const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgo=",
};

describe("Gemini parity with pi-ai", () => {
  it("streams thinking and text with their signatures and prices usage", async () => {
    const { request, ogma } = await compare({
      stored: key,
      reasoning: "high",
      systemPrompt: "You are terse.",
      messages: [user("2+2?")],
      reply: stream(
        parts([
          { text: "Adding", thought: true, thoughtSignature: "c2lnMQ==" },
        ]),
        parts([{ text: ".", thought: true }]),
        parts([{ text: "4 ", thoughtSignature: "c2lnMg==" }]),
        parts([{ text: "exactly" }]),
        finish(),
      ),
    });
    expect(request.url).toBe(
      "/v1/models/gemini-3-flash-preview:streamGenerateContent?alt=sse",
    );
    expect(request.headers["x-goog-api-key"]).toBe("gemini-test-key");
    expect(request.body.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
    expect(ogma.end.message.content).toMatchObject([
      { type: "thinking", thinkingSignature: "c2lnMQ==" },
      { type: "text", text: "4 exactly", textSignature: "c2lnMg==" },
    ]);
  });

  it.each([
    ["gemini-2.5-pro", undefined],
    ["gemini-2.5-pro", "medium"],
    ["gemini-2.5-flash", "xhigh"],
    ["gemini-2.5-flash-lite", "minimal"],
    ["gemini-3-flash-preview", undefined],
    ["gemini-3.1-pro-preview", undefined],
    ["gemini-3.1-pro-preview", "minimal"],
    ["gemini-4-argon", "max"],
    ["gemma-4-31b-it", "medium"],
    ["deep-research-preview-04-2026", "low"],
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

  it("takes function calls, generating ids that are missing or repeated", async () => {
    const { ogma } = await compare({
      stored: key,
      tools,
      systemPrompt: "Use tools.",
      messages: [user("look")],
      reply: stream(
        parts([{ text: "Looking." }]),
        parts([
          {
            functionCall: { id: "fc_1", name: "read", args: { path: "a" } },
            thoughtSignature: "c2ln",
          },
          { functionCall: { id: "fc_1", name: "read", args: { path: "b" } } },
          { functionCall: { name: "shell" } },
        ]),
        finish(),
      ),
    });
    expect(ogma.end).toMatchObject({
      reason: "toolUse",
      message: {
        content: [
          { type: "text" },
          { id: "fc_1", arguments: { path: "a" }, thoughtSignature: "c2ln" },
          { id: "read_<generated>", arguments: { path: "b" } },
          { id: "shell_<generated>", arguments: {} },
          // The finishing chunk's empty text starts a block, as in pi-ai.
          { type: "text", text: "" },
        ],
      },
    });
  });

  it.each(["gemini-3-flash-preview", "gemini-2.5-flash"])(
    "replays a mixed history to %s the same way",
    async (model) => {
      const messages: TranscriptMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "see" }, image],
          timestamp: 1,
        },
        assistant(
          [
            { type: "thinking", thinking: "plan", thinkingSignature: "c2ln" },
            { type: "thinking", thinking: "", thinkingSignature: "c2ln" },
            { type: "thinking", thinking: " ", thinkingSignature: "" },
            {
              type: "thinking",
              thinking: "bad",
              thinkingSignature: "not b64!",
            },
            { type: "text", text: "", textSignature: "dGV4dA==" },
            { type: "text", text: "   " },
            { type: "text", text: "Reading." },
            {
              type: "toolCall",
              id: "call|weird/id",
              name: "read",
              arguments: { path: "a" },
              thoughtSignature: "Y2FsbA==",
            },
            {
              type: "toolCall",
              id: "call_2",
              name: "shell",
              arguments: { command: "ls" },
            },
          ],
          { model },
        ),
        {
          role: "toolResult",
          toolCallId: "call|weird/id",
          toolName: "read",
          content: [{ type: "text", text: "contents" }, image],
          isError: false,
          timestamp: 3,
        },
        {
          role: "toolResult",
          toolCallId: "call_2",
          toolName: "shell",
          content: [image],
          isError: true,
          timestamp: 4,
        },
        user("", 5),
        assistant(
          [
            {
              type: "thinking",
              thinking: "foreign",
              thinkingSignature: "eA==",
            },
            {
              type: "text",
              text: "From another model.",
              textSignature: "eA==",
            },
          ],
          { model: "gemini-2.5-pro", timestamp: 6 },
        ),
        assistant([{ type: "text", text: "cut" }], {
          model,
          stopReason: "aborted",
          timestamp: 7,
        }),
        user("continue \uD800 with a stray surrogate", 8),
      ];
      await compare({
        model,
        stored: key,
        systemPrompt: "sys \uDC00",
        tools: [
          ...tools,
          {
            name: "mode",
            description: "Pick a mode",
            parameters: {
              type: "object",
              properties: {
                mode: { const: "fast" },
                level: { anyOf: [{ const: 1 }, { const: true }] },
                properties: {
                  type: "object",
                  properties: { const: { const: "x" } },
                },
              },
            },
          },
        ],
        messages,
        reply: done,
      });
    },
  );

  it.each([
    ["the length cap", stream(parts([{ text: "cut" }]), finish("MAX_TOKENS"))],
    ["a safety stop", stream(parts([{ text: "no" }]), finish("SAFETY"))],
    ["an unknown finish reason", stream(finish("MISSING_THOUGHT_SIGNATURE"))],
    ["a stream without a finish reason", stream(parts([{ text: "half" }]))],
    ["malformed chunk JSON", stream(parts([{ text: "a" }]), "data: {nope\n\n")],
    [
      "text left after the last event",
      stream(parts([{ text: "a" }]), finish(), "data: {"),
    ],
    [
      "an error object in place of events",
      ((res) => {
        // Written apart, so it arrives as a read of its own.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(parts([{ text: "a" }]))}\r\n\r\n`);
        setTimeout(
          () =>
            res.end(
              JSON.stringify({
                error: {
                  code: 429,
                  message: "Quota",
                  status: "RESOURCE_EXHAUSTED",
                },
              }),
            ),
          30,
        );
      }) satisfies Reply,
    ],
    [
      "comments, other events and LF or CR separators",
      stream(
        ": keep-alive\n\n",
        "event: ping\ndata: ignored\n\n".replace("data: ignored", "id: 1"),
        `data: ${JSON.stringify(parts([{ text: "Hi" }]))}\n\n`,
        `data: ${JSON.stringify(finish())}\r\r`,
      ),
    ],
    [
      "an HTTP error",
      ((res) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: "API key not valid.",
              status: "INVALID_ARGUMENT",
            },
          }),
        );
      }) satisfies Reply,
    ],
    [
      "an HTTP error without a JSON body",
      ((res) => {
        res.writeHead(403, "Forbidden");
        res.end("forbidden");
      }) satisfies Reply,
    ],
    [
      "an HTTP error with a malformed JSON body",
      ((res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end("{oops");
      }) satisfies Reply,
    ],
  ])("ends %s like pi-ai", async (name, reply) => {
    const { ogma } = await compare({
      stored: key,
      messages: [user("hi")],
      reply,
    });
    if (name === "an error object in place of events")
      expect(ogma.end.message.errorMessage).toMatch(
        /^got status: RESOURCE_EXHAUSTED\. /,
      );
  });

  it("reports a request without contents before sending it", async () => {
    const target = await server(done);
    const c: Case = { stored: key, messages: [], reply: done };
    const pi = await run(c, target.baseUrl, "pi");
    const ogma = await run(c, target.baseUrl, "ogma");
    expect(ogma).toEqual(pi);
    expect(ogma.end.message.errorMessage).toBe("contents are required");
    expect(target.captured).toHaveLength(0);
  });

  it("reports a refused connection like pi-ai", async () => {
    const c: Case = { stored: key, messages: [user("hi")], reply: done };
    const pi = await run(c, "http://127.0.0.1:1/v1beta", "pi");
    const ogma = await run(c, "http://127.0.0.1:1/v1beta", "ogma");
    expect(ogma).toEqual(pi);
    expect(ogma.end.message.errorMessage).toMatch(/^fetch failed: /);
  });
});

describe("Gemini credentials", () => {
  it("prefers an explicit key, then the stored one, then GEMINI_API_KEY", async () => {
    const explicit = await compare({
      apiKey: "explicit",
      stored: key,
      env: { GEMINI_API_KEY: "env" },
      messages: [user("hi")],
      reply: done,
    });
    expect(explicit.request.headers["x-goog-api-key"]).toBe("explicit");
    const stored = await compare({
      stored: key,
      env: { GEMINI_API_KEY: "env" },
      messages: [user("hi")],
      reply: done,
    });
    expect(stored.request.headers["x-goog-api-key"]).toBe("gemini-test-key");
    const env = await compare({
      env: { GEMINI_API_KEY: "env" },
      messages: [user("hi")],
      reply: done,
    });
    expect(env.request.headers["x-goog-api-key"]).toBe("env");
  });

  it("reports an unconfigured provider without a request", async () => {
    const target = await server(done);
    const c: Case = { messages: [user("hi")], reply: done };
    const pi = await run(c, target.baseUrl, "pi");
    const ogma = await run(c, target.baseUrl, "ogma");
    expect(ogma).toEqual(pi);
    expect(target.captured).toHaveLength(0);
  });
});

describe("Gemini through Ogma's provider", () => {
  it("serves the turn with Ogma's transport", async () => {
    const seen: { url: string; agent: string | null }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seen.push({
        url: String(input),
        agent: new Headers(init?.headers).get("user-agent"),
      });
      return new Response(
        [parts([{ text: "Hello" }]), finish()]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`)
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("google", async () => key);
    const provider = await createProvider({
      provider: "google",
      model: "gemini-3-flash-preview",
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
    expect(seen).toEqual([
      {
        url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse",
        agent: expect.stringMatching(/^ogma \(/),
      },
    ]);
  });

  it("saves an API key through Ogma's login", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-google-"));
    try {
      const credentials = new InMemoryCredentialStore();
      const prompts: string[] = [];
      await new ProviderCatalog(home, credentials).login("google", "api_key", {
        prompt: async (prompt) => {
          prompts.push(prompt.message);
          return "typed-key";
        },
        notify: () => {},
      });
      expect(prompts).toEqual(["Enter Gemini API key"]);
      expect(await credentials.read("google")).toEqual({
        type: "api_key",
        key: "typed-key",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

/** pi-ai's models and google provider, loaded only while recording. */
async function piModule() {
  const { createModels } = await piAi("models");
  const { googleProvider } = await piAi("providers/google");
  return { createModels, googleProvider };
}
