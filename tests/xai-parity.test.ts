// Ogma's own xAI provider (Responses API, credentials and OAuth refresh)
// against pi-ai 1.5.2's, on the same inputs and the same scripted server: the
// requests on the wire and the parsed turns must match. Removed with pi-ai in C8.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { absolute, asPi, piAi, relative } from "./helpers/pi-recording.ts";
import { builtinModel } from "../packages/provider/src/models.ts";
import {
  builtinProviders,
  streamBuiltin,
} from "../packages/provider/src/providers.ts";
import { login } from "../packages/provider/src/auth.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResponsesModel } from "../packages/provider/src/transport/openai-responses.ts";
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
  call,
  closeServers,
  completed,
  created,
  message,
  reasoning,
  server,
  settle,
  sse,
  tools,
  usage,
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
  savedKey = process.env.XAI_API_KEY;
  delete process.env.XAI_API_KEY;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.XAI_API_KEY;
  else process.env.XAI_API_KEY = savedKey;
  await closeServers();
});

type Case = {
  model?: string;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  sessionId?: string;
  apiKey?: string;
  stored?: Credential;
  env?: string;
  reply: Reply;
};

function catalogModel(id: string, baseUrl: string) {
  const model = builtinModel("xai", id);
  if (!model) throw Error(`Ogma has no xai/${id}`);
  return { ...model, baseUrl };
}

async function piXai() {
  const { createModels } = await piAi("models");
  const { xaiProvider } = await piAi("providers/xai");
  return { createModels, xaiProvider };
}

async function run(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
  ...observed: unknown[][]
): Promise<{ turn: Turn; credentials: InMemoryCredentialStore }> {
  if (transport === "pi") {
    const { turn, saved } = await asPi(
      async () => {
        const { turn, credentials } = await runOn(c, baseUrl, "pi");
        return { turn, saved: relative(await credentials.read("xai")) };
      },
      ...observed,
    );
    const credentials = new InMemoryCredentialStore();
    if (saved) await credentials.modify("xai", async () => absolute(saved));
    return { turn, credentials };
  }
  return runOn(c, baseUrl, "ogma");
}

async function runOn(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<{ turn: Turn; credentials: InMemoryCredentialStore }> {
  const credentials = new InMemoryCredentialStore();
  if (c.stored) await credentials.modify("xai", async () => c.stored);
  if (c.env) process.env.XAI_API_KEY = c.env;
  const events: TransportEvent[] = [];
  try {
    if (transport === "pi") {
      const { createModels, xaiProvider } = await piXai();
      const model = xaiProvider()
        .getModels()
        .find((m: { id: string }) => m.id === (c.model ?? "grok-4.3"));
      const models = createModels({ credentials });
      models.setProvider(xaiProvider());
      const stream = models.streamSimple(
        { ...model, baseUrl },
        {
          systemPrompt: c.systemPrompt,
          messages: c.messages,
          tools: c.tools,
        },
        {
          apiKey: c.apiKey,
          reasoning: c.reasoning,
          sessionId: c.sessionId,
          maxTokens: 4096,
          signal: AbortSignal.timeout(5000),
        },
      );
      for await (const event of stream)
        if (
          ["text_delta", "thinking_delta", "done", "error"].includes(event.type)
        )
          events.push(event);
    } else {
      for await (const event of streamBuiltin({
        model: catalogModel(
          c.model ?? "grok-4.3",
          baseUrl,
        ) as unknown as ResponsesModel,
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
    }
  } finally {
    delete process.env.XAI_API_KEY;
  }
  return { turn: settle(events, transport === "ogma"), credentials };
}

/** Runs a case through both providers and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  const pi = await run(c, target.baseUrl, "pi");
  const ogma = await run(c, target.baseUrl, "ogma");
  expect(target.captured.length).toBe(
    pi.turn.end.message.errorMessage?.startsWith("Provider is not configured")
      ? 0
      : 2,
  );
  if (target.captured.length === 2) {
    const [a, b] = target.captured as [Captured, Captured];
    expect(b.url).toBe(a.url);
    expect(b.body).toEqual(a.body);
    for (const name of [
      "authorization",
      "content-type",
      "accept",
      "session-id",
      "x-client-request-id",
      "x-session-id",
    ])
      expect([name, b.headers[name]]).toEqual([name, a.headers[name]]);
  }
  expect(ogma.turn).toEqual(pi.turn);
  return { pi, ogma, request: target.captured[0] };
}

const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-responses",
  provider: "xai",
  model: "grok-4.3",
  usage: zeroUsage,
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});
const key: Credential = { type: "api_key", key: "xai-test-key" };
const done = sse(created, ...message(0, "ok"), completed());

describe("xAI parity with pi-ai", () => {
  it("streams reasoning and text with a session, and prices usage", async () => {
    const { request } = await compare({
      stored: key,
      reasoning: "high",
      sessionId: "session-123",
      systemPrompt: "You are terse.",
      messages: [user("2+2?")],
      reply: sse(
        created,
        ...reasoning(0, "Adding."),
        ...message(1, "4"),
        completed(),
      ),
    });
    expect(request!.url).toBe("/v1/responses");
    expect(request!.headers.authorization).toBe("Bearer xai-test-key");
  });

  it("prices input above the long-context tier", async () => {
    await compare({
      stored: key,
      messages: [user("long")],
      reply: sse(
        created,
        ...message(0, "ok"),
        completed({
          usage: {
            ...usage,
            input_tokens: 250_000,
            total_tokens: 250_300,
          },
        }),
      ),
    });
  });

  it.each(["grok-4.3", "grok-4.5"])(
    "sends the off level as %s defines it",
    async (model) => {
      await compare({
        model,
        stored: key,
        messages: [user("hi")],
        reply: done,
      });
    },
  );

  it("assembles parallel tool calls", async () => {
    const { ogma } = await compare({
      stored: key,
      tools,
      systemPrompt: "Use tools.",
      messages: [user("look")],
      reply: sse(
        created,
        ...call(0, "read", '{"path":"a.txt"}'),
        ...call(1, "shell", '{"command":"ls"}'),
        completed(),
      ),
    });
    expect(ogma.turn.end).toMatchObject({
      reason: "toolUse",
      message: {
        content: [
          { id: "call_0|fc_0", arguments: { path: "a.txt" } },
          { id: "call_1|fc_1", arguments: { command: "ls" } },
        ],
      },
    });
  });

  it("reports malformed arguments", async () => {
    await compare({
      stored: key,
      tools,
      messages: [user("go")],
      reply: sse(created, ...call(0, "read", "{not json"), completed()),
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
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_9",
            summary: [],
            encrypted_content: "x",
          }),
        },
        {
          type: "text",
          text: "Reading.",
          textSignature: JSON.stringify({
            v: 1,
            id: "msg_9",
            phase: "commentary",
          }),
        },
        {
          type: "toolCall",
          id: "call_1|fc_1",
          name: "read",
          arguments: { path: "a" },
        },
      ]),
      {
        role: "toolResult",
        toolCallId: "call_1|fc_1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }, image],
        isError: false,
        timestamp: 3,
      },
      assistant(
        [
          { type: "text", text: "Other grok." },
          {
            type: "toolCall",
            id: "call_2|fc_2",
            name: "shell",
            arguments: { command: "ls" },
          },
        ],
        { model: "grok-4.5", timestamp: 4 },
      ),
      user("never mind", 5),
      assistant([{ type: "text", text: "partial" }], {
        stopReason: "aborted",
        timestamp: 6,
      }),
      assistant(
        [
          { type: "thinking", thinking: "foreign", thinkingSignature: "sig" },
          { type: "text", text: "From another provider." },
          {
            type: "toolCall",
            id: "toolu_01|weird/id+chars",
            name: "read",
            arguments: { path: "b" },
          },
        ],
        {
          provider: "anthropic",
          api: "anthropic-messages",
          model: "claude",
          timestamp: 7,
        },
      ),
      {
        role: "toolResult",
        toolCallId: "toolu_01|weird/id+chars",
        toolName: "read",
        content: [],
        isError: false,
        timestamp: 8,
      },
      assistant([{ type: "text", text: "a".repeat(10) }], {
        content: [
          {
            type: "text",
            text: "long id",
            textSignature: "msg_" + "x".repeat(80),
          },
        ],
        timestamp: 9,
      }),
      user("continue \uD800 with a stray surrogate", 10),
    ];
    for (const model of ["grok-4.3", "grok-4.5"])
      await compare({
        model,
        stored: key,
        tools,
        systemPrompt: "sys",
        messages,
        reply: done,
      });
  });

  it("ends with length at the output cap", async () => {
    const { ogma } = await compare({
      stored: key,
      messages: [user("long")],
      reply: sse(created, ...message(0, "trunc"), {
        type: "response.incomplete",
        response: {
          id: "resp_1",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage,
        },
      }),
    });
    expect(ogma.turn.end.reason).toBe("length");
  });

  it.each([
    [
      "an incomplete content filter",
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        },
      },
    ],
    [
      "a failed response",
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "server_error", message: "boom" },
        },
      },
    ],
    ["an error event", { type: "error", code: 529, message: "Overloaded" }],
  ])("fails on %s", async (_name, event) => {
    const { ogma } = await compare({
      stored: key,
      messages: [user("hi")],
      reply: sse(created, ...message(0, "par"), event),
    });
    expect(ogma.turn.end.type).toBe("error");
  });

  it("fails on an error sent as an SSE error event", async () => {
    await compare({
      stored: key,
      messages: [user("hi")],
      reply: sse(
        created,
        'event: error\ndata: {"error":{"message":"Rate limited","code":"rate_limit"}}\n\n',
      ),
    });
  });

  it("fails when the stream stops before a terminal event", async () => {
    await compare({
      stored: key,
      messages: [user("hi")],
      reply: sse(created, ...message(0, "cut")),
    });
  });

  it("refuses a tool call that never finished", async () => {
    await compare({
      stored: key,
      tools,
      messages: [user("hi")],
      reply: sse(
        created,
        ...call(0, "read", '{"path":"a"}').slice(0, 2),
        completed(),
      ),
    });
  });

  it.each([
    [
      "a JSON error",
      401,
      '{"error":{"message":"Invalid token","type":"auth"}}',
    ],
    ["a body without error", 404, '{"detail":"no such model"}'],
    ["a text error", 502, "upstream down"],
    ["an empty body", 503, ""],
  ])(
    "words an HTTP error with %s the same way",
    async (_name, status, body) => {
      const { ogma } = await compare({
        stored: key,
        messages: [user("hi")],
        reply: (res) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(body);
        },
      });
      expect(ogma.turn.end.message.errorMessage).toMatch(
        new RegExp(`^xai API error \\(${status}\\)`),
      );
    },
  );
});

describe("xAI credentials", () => {
  it("prefers an explicit key, then the stored one, then XAI_API_KEY", async () => {
    const explicit = await compare({
      apiKey: "explicit-key",
      stored: key,
      env: "env-key",
      messages: [user("hi")],
      reply: done,
    });
    expect(explicit.request!.headers.authorization).toBe("Bearer explicit-key");
    const stored = await compare({
      stored: key,
      env: "env-key",
      messages: [user("hi")],
      reply: done,
    });
    expect(stored.request!.headers.authorization).toBe("Bearer xai-test-key");
    const env = await compare({
      env: "env-key",
      messages: [user("hi")],
      reply: done,
    });
    expect(env.request!.headers.authorization).toBe("Bearer env-key");
  });

  it("reports an unconfigured provider without a request", async () => {
    const { ogma } = await compare({ messages: [user("hi")], reply: done });
    expect(ogma.turn.end.message.errorMessage).toBe(
      "Provider is not configured: xai",
    );
  });

  it("sends a valid subscription token as is", async () => {
    const { request } = await compare({
      stored: {
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 3_600_000,
      },
      messages: [user("hi")],
      reply: done,
    });
    expect(request!.headers.authorization).toBe("Bearer access-token");
  });

  it("refreshes an expiring subscription token like pi-ai", async () => {
    const tokenRequests: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://auth.x.ai/")) return realFetch(input, init);
      tokenRequests.push(`${url} ${String(init?.body)}`);
      const issued = tokenRequests.length;
      return new Response(
        JSON.stringify({
          access_token: `fresh-${issued}`,
          refresh_token: issued === 1 ? "rotated" : undefined,
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const stale: Credential = {
      type: "oauth",
      access: "stale",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    };
    const target = await server(done);
    const pi = await run(
      { stored: stale, messages: [user("hi")], reply: done },
      target.baseUrl,
      "pi",
      tokenRequests,
    );
    const ogma = await run(
      { stored: stale, messages: [user("hi")], reply: done },
      target.baseUrl,
      "ogma",
    );
    expect(ogma.turn).toEqual(pi.turn);
    expect(tokenRequests).toHaveLength(2);
    expect(tokenRequests[1]).toBe(tokenRequests[0]);
    expect(target.captured.map((c) => c.headers.authorization)).toEqual([
      "Bearer fresh-1",
      "Bearer fresh-2",
    ]);
    const saved = [
      await pi.credentials.read("xai"),
      await ogma.credentials.read("xai"),
    ] as { type: string; refresh: string; expires: number }[];
    // The first refresh rotated the token; the second kept the old one.
    expect(saved.map((c) => c.refresh)).toEqual(["rotated", "refresh-token"]);
    expect(Math.abs(saved[0]!.expires - saved[1]!.expires)).toBeLessThan(5_000);
  });

  it("reports a failed refresh like pi-ai", async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://auth.x.ai/")) return realFetch(input, init);
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    }) as typeof fetch;
    const stale: Credential = {
      type: "oauth",
      access: "stale",
      refresh: "revoked",
      expires: 0,
    };
    const target = await server(done);
    const pi = await run(
      { stored: stale, messages: [user("hi")], reply: done },
      target.baseUrl,
      "pi",
    );
    const ogma = await run(
      { stored: stale, messages: [user("hi")], reply: done },
      target.baseUrl,
      "ogma",
    );
    expect(ogma.turn).toEqual(pi.turn);
    expect(ogma.turn.end.message.errorMessage).toBe(
      "OAuth refresh failed for xai: xAI OAuth token refresh failed (HTTP 400): invalid_grant",
    );
    expect(target.captured).toHaveLength(0);
  });
});

describe("xAI login", () => {
  it("signs in with a device code like pi-ai", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push(`${url} ${String(init?.body)}`);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status });
      if (url.endsWith("/device/code"))
        return json({
          device_code: "dev-1",
          user_code: "ABCD-1234",
          verification_uri: "https://accounts.x.ai/device",
          verification_uri_complete:
            "https://accounts.x.ai/device?code=ABCD-1234",
          interval: 1,
          expires_in: 600,
        });
      return json({
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3600,
      });
    }) as typeof fetch;
    const results = [];
    for (const transport of ["pi", "ogma"] as const) {
      const credentials = new InMemoryCredentialStore();
      const events: unknown[] = [];
      const interaction = {
        signal: AbortSignal.timeout(10_000),
        prompt: async () => "",
        notify: (event: unknown) => events.push(event),
      };
      const signIn = async () => {
        if (transport === "pi") {
          const { createModels, xaiProvider } = await piXai();
          const models = createModels({ credentials });
          models.setProvider(xaiProvider());
          await models.login("xai", "oauth", interaction);
        } else
          await login(builtinProviders.xai!, "oauth", interaction, credentials);
        const saved = (await credentials.read("xai")) as Record<
          string,
          unknown
        >;
        return { events, saved: { ...saved, expires: typeof saved.expires } };
      };
      results.push(
        transport === "pi" ? await asPi(signIn, requests) : await signIn(),
      );
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]!.saved).toEqual({
      type: "oauth",
      access: "access",
      refresh: "refresh",
      expires: "number",
    });
    expect(requests.slice(2)).toEqual(requests.slice(0, 2));
  });

  it("refuses an http verification address", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          device_code: "d",
          user_code: "u",
          verification_uri: "http://evil.example/device",
          expires_in: 600,
        }),
      )) as typeof fetch;
    const interaction = {
      signal: AbortSignal.timeout(5000),
      prompt: async () => "",
      notify: () => {},
    };
    await expect(
      login(
        builtinProviders.xai!,
        "oauth",
        interaction,
        new InMemoryCredentialStore(),
      ),
    ).rejects.toThrow("Untrusted verification URI in xAI OAuth response");
  });

  it("saves an API key entered at the prompt", async () => {
    const credentials = new InMemoryCredentialStore();
    const prompts: unknown[] = [];
    await login(
      builtinProviders.xai!,
      "api_key",
      {
        prompt: async (prompt) => {
          prompts.push({ type: prompt.type, message: prompt.message });
          return "typed-key";
        },
        notify: () => {},
      },
      credentials,
    );
    expect(prompts).toEqual([{ type: "secret", message: "Enter xAI API key" }]);
    expect(await credentials.read("xai")).toEqual({
      type: "api_key",
      key: "typed-key",
    });
  });
});

describe("xAI through Ogma's provider", () => {
  it("refreshes once for concurrent requests", async () => {
    let refreshes = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://auth.x.ai/")) return realFetch(input, init);
      refreshes++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(
        JSON.stringify({ access_token: "fresh", expires_in: 3600 }),
      );
    }) as typeof fetch;
    const target = await server(done);
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("xai", async () => ({
      type: "oauth",
      access: "stale",
      refresh: "refresh-token",
      expires: 0,
    }));
    const model = catalogModel("grok-4.3", target.baseUrl);
    const turn = async () => {
      const events: TransportEvent[] = [];
      for await (const event of streamBuiltin({
        model: model as unknown as ResponsesModel,
        messages: [user("hi")],
        credentials,
        maxTokens: 1024,
      }))
        events.push(event);
      return events.at(-1)!.type;
    };
    expect(await Promise.all([turn(), turn(), turn()])).toEqual([
      "done",
      "done",
      "done",
    ]);
    expect(refreshes).toBe(1);
    expect(target.captured.map((c) => c.headers.authorization)).toEqual([
      "Bearer fresh",
      "Bearer fresh",
      "Bearer fresh",
    ]);
  });

  it("serves xAI models with Ogma's transport", async () => {
    const seen: { url: string; agent: string | null }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push({ url, agent: new Headers(init?.headers).get("user-agent") });
      return new Response(
        [created, ...message(0, "Hello"), completed()]
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("xai", async () => key);
    const provider = await createProvider({
      provider: "xai",
      model: "grok-4.3",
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
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.x.ai/v1/responses");
    expect(seen[0]!.agent).toMatch(/^ogma \(/);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      message: { text: "Hello" },
    });
    // An API key is charged; a sign-in is a subscription.
    expect(events.at(-1)).not.toHaveProperty("subscription");
    await credentials.modify("xai", async () => ({
      type: "oauth",
      access: "token",
      refresh: "r",
      expires: Date.now() + 3_600_000,
    }));
    for await (const event of provider.stream({
      system: "test",
      messages: [{ role: "user", text: "Hi", timestamp: 1 }],
      tools: [],
      signal: AbortSignal.timeout(5000),
    }))
      events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "done", subscription: true });
  });

  it("logs in through Ogma's flow from the catalog", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-xai-"));
    try {
      const credentials = new InMemoryCredentialStore();
      const catalog = new ProviderCatalog(home, credentials);
      await catalog.login("xai", "api_key", {
        prompt: async () => "catalog-key",
        notify: () => {},
      });
      expect(await credentials.read("xai")).toEqual({
        type: "api_key",
        key: "catalog-key",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
