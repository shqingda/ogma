// Ogma's own OpenAI provider (Responses API, API keys and Sign in with
// ChatGPT) against pi-ai 1.5.2's, on the same inputs and the same scripted
// server: the requests on the wire and the parsed turns must match. Removed
// with pi-ai in C8.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absolute, asPi, piAi, relative } from "./helpers/pi-recording.ts";
import { builtinModel as ownModel } from "../packages/provider/src/models.ts";
import {
  builtinProviders,
  streamBuiltin,
} from "../packages/provider/src/providers.ts";
import { login } from "../packages/provider/src/auth.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import {
  installationId,
  ProviderCatalog,
} from "../packages/provider/src/catalog.ts";
import type { ResponsesModel } from "../packages/provider/src/transport/openai-responses.ts";
import {
  InMemoryCredentialStore,
  type AssistantMessage,
  type AuthInteraction,
  type AuthPrompt,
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

const OPENAI = "https://api.openai.com/v1";
const realFetch = globalThis.fetch;
let savedKey: string | undefined;
beforeEach(() => {
  // A real key in the developer's environment must not leak into the tests.
  savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
  await closeServers();
});

const urlOf = (input: RequestInfo | URL) =>
  String(input instanceof Request ? input.url : input);

/** Sends requests for api.openai.com to the local server and token requests to `token`. */
function intercept(
  baseUrl: string | undefined,
  token?: (body: URLSearchParams) => Response,
) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (baseUrl && url.startsWith(OPENAI))
      return realFetch(baseUrl + url.slice(OPENAI.length), init);
    if (token && url.startsWith("https://auth.openai.com/"))
      return token(new URLSearchParams(String(init?.body)));
    return realFetch(input, init);
  }) as typeof fetch;
}

type Case = {
  model?: string;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  reasoning?: ThinkingLevel;
  /** A service tier, sent as Ogma sends a speed preference. */
  speed?: { tier: string; effort: string };
  sessionId?: string;
  apiKey?: string;
  stored?: Credential;
  env?: string;
  /** Keep api.openai.com as the base URL, as a ChatGPT sign-in needs. */
  official?: boolean;
  reply: Reply;
};

function catalogModel(id: string, baseUrl: string) {
  const model = ownModel("openai", id);
  if (!model) throw Error(`Ogma has no openai/${id}`);
  return { ...model, baseUrl };
}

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
      return { turn, saved: relative(await credentials.read("openai")) };
    },
    ...observed,
  );
  const credentials = new InMemoryCredentialStore();
  if (saved) await credentials.modify("openai", async () => absolute(saved));
  return { turn, credentials };
}

async function runOn(
  c: Case,
  baseUrl: string,
  transport: "pi" | "ogma",
): Promise<{ turn: Turn; credentials: InMemoryCredentialStore }> {
  const model = catalogModel(
    c.model ?? "gpt-5.5",
    c.official ? OPENAI : baseUrl,
  );
  const credentials = new InMemoryCredentialStore();
  if (c.stored) await credentials.modify("openai", async () => c.stored);
  if (c.env) process.env.OPENAI_API_KEY = c.env;
  const events: TransportEvent[] = [];
  const signal = AbortSignal.timeout(5000);
  try {
    if (transport === "pi") {
      const { createModels, openaiProvider } = await piModule();
      const models = createModels({ credentials });
      models.setProvider(openaiProvider());
      const context = {
        systemPrompt: c.systemPrompt,
        messages: c.messages as any,
        tools: c.tools as any,
      };
      const stream = c.speed
        ? models.stream(model, context, {
            apiKey: c.apiKey,
            sessionId: c.sessionId,
            maxTokens: 4096,
            signal,
            serviceTier: c.speed.tier,
            reasoningEffort: c.speed.effort,
          } as any)
        : models.streamSimple(model, context, {
            apiKey: c.apiKey,
            reasoning: c.reasoning,
            sessionId: c.sessionId,
            maxTokens: 4096,
            signal,
          });
      for await (const event of stream)
        if (
          ["text_delta", "thinking_delta", "done", "error"].includes(event.type)
        )
          events.push(event as unknown as TransportEvent);
    } else {
      for await (const event of streamBuiltin({
        model: model as unknown as ResponsesModel,
        systemPrompt: c.systemPrompt,
        messages: c.messages,
        tools: c.tools,
        apiKey: c.apiKey,
        credentials,
        sessionId: c.sessionId,
        signal,
        maxTokens: 4096,
        reasoning: c.reasoning,
        ...(c.speed
          ? { serviceTier: c.speed.tier, speedEffort: c.speed.effort }
          : {}),
      }))
        events.push(event);
    }
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
  return { turn: settle(events, transport === "ogma"), credentials };
}

/** Runs a case through both providers and checks the wire and the result match. */
async function compare(c: Case) {
  const target = await server(c.reply);
  if (c.official) intercept(target.baseUrl);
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
    "session-id",
    "x-client-request-id",
    "x-session-id",
  ])
    expect([name, b.headers[name]]).toEqual([name, a.headers[name]]);
  expect(ogma.turn).toEqual(pi.turn);
  return { pi, ogma, request: a };
}

const assistant = (
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-responses",
  provider: "openai",
  model: "gpt-5.5",
  usage: zeroUsage,
  stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  timestamp: 2,
  ...extra,
});
const key: Credential = { type: "api_key", key: "sk-test-key" };
const subscription = (extra: Record<string, unknown> = {}): Credential => ({
  type: "oauth",
  access: "chatgpt-access",
  refresh: "chatgpt-refresh",
  expires: Date.now() + 3_600_000,
  clientId: "issued-client",
  scopes: ["openid", "chatgpt.tokens.use.direct"],
  ...extra,
});
const done = sse(created, ...message(0, "ok"), completed());

describe("OpenAI parity with pi-ai", () => {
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
    expect(request.url).toBe("/v1/responses");
    expect(request.headers.authorization).toBe("Bearer sk-test-key");
    expect(request.body.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it.each(["gpt-5.5", "o4-mini", "gpt-4.1"])(
    "sends no reasoning level as %s defines it",
    async (model) => {
      await compare({
        model,
        stored: key,
        messages: [user("hi")],
        reply: done,
      });
    },
  );

  it("sends strict-capable tools to a model without reasoning", async () => {
    const { request } = await compare({
      model: "gpt-4.1",
      stored: key,
      tools,
      systemPrompt: "sys",
      messages: [user("look")],
      reply: sse(created, ...call(0, "read", '{"path":"a"}'), completed()),
    });
    expect(request.body.tools[0].strict).toBe(false);
    expect(request.body.input[0].role).toBe("system");
  });

  it("declares tools in an additional_tools item where the model takes them", async () => {
    const { request } = await compare({
      model: "gpt-5.6-luna",
      stored: key,
      tools,
      reasoning: "low",
      systemPrompt: "sys",
      messages: [user("look")],
      reply: sse(
        created,
        ...call(0, "read", '{"path":"a"}'),
        ...call(1, "shell", '{"command":"ls"}'),
        completed(),
      ),
    });
    expect(request.body.tools).toBeUndefined();
    expect(request.body.input[0].type).toBe("additional_tools");
  });

  it("carries the reasoning level in configuration updates for gpt-6", async () => {
    const messages: TranscriptMessage[] = [
      user("first"),
      assistant([{ type: "text", text: "one" }], {
        model: "gpt-6-sol",
        providerThinkingLevel: "low",
      }),
      user("second", 3),
      assistant([{ type: "text", text: "two" }], {
        providerThinkingLevel: "xhigh",
        timestamp: 4,
      }),
      user("third", 5),
    ];
    const { ogma, request } = await compare({
      model: "gpt-6-sol",
      stored: key,
      reasoning: "high",
      systemPrompt: "sys",
      messages,
      reply: done,
    });
    expect(request.body.reasoning.effort).toBe("medium");
    expect(
      request.body.input.filter(
        (item: { type?: string }) => item.type === "configuration_update",
      ),
    ).toEqual([
      { type: "configuration_update", reasoning: { effort: "low" } },
      { type: "configuration_update", reasoning: { effort: "high" } },
    ]);
    expect(ogma.turn.end.message.providerThinkingLevel).toBe("high");
  });

  it.each([
    ["priority", "high"],
    ["flex", "none"],
  ])("prices the %s service tier", async (tier, effort) => {
    const { request } = await compare({
      stored: key,
      speed: { tier, effort },
      messages: [user("hi")],
      reply: sse(
        created,
        ...message(0, "ok"),
        completed({ service_tier: tier }),
      ),
    });
    expect(request.body.service_tier).toBe(tier);
  });

  it("prices input above the long-context tier", async () => {
    await compare({
      stored: key,
      messages: [user("long")],
      reply: sse(
        created,
        ...message(0, "ok"),
        completed({
          usage: { ...usage, input_tokens: 300_000, total_tokens: 300_300 },
        }),
      ),
    });
  });

  it("replays a history from xAI and from another OpenAI model", async () => {
    await compare({
      stored: key,
      tools,
      messages: [
        user("go"),
        assistant(
          [
            {
              type: "toolCall",
              id: "call_1|fc_1",
              name: "read",
              arguments: { path: "a" },
            },
          ],
          { provider: "xai", model: "grok-4.3" },
        ),
        {
          role: "toolResult",
          toolCallId: "call_1|fc_1",
          toolName: "read",
          content: [{ type: "text", text: "contents" }],
          isError: false,
          timestamp: 3,
        },
        assistant(
          [
            { type: "text", text: "Next." },
            {
              type: "toolCall",
              id: "call_2|fc_2",
              name: "shell",
              arguments: { command: "ls" },
              namespace: "functions",
            },
          ],
          { model: "gpt-5.4", timestamp: 4 },
        ),
        {
          role: "toolResult",
          toolCallId: "call_2|fc_2",
          toolName: "shell",
          content: [],
          isError: true,
          timestamp: 5,
        },
      ],
      reply: done,
    });
  });

  it("reports an HTTP error with the usage-limit hint", async () => {
    const { ogma } = await compare({
      stored: key,
      messages: [user("hi")],
      reply: (res) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "subscription_sharing_usage_limit_exceeded",
              message: "Usage limit reached",
            },
          }),
        );
      },
    });
    expect(ogma.turn.end.message.errorMessage).toMatch(
      /^OpenAI API error \(400\)[\s\S]*\nCheck your ChatGPT usage: https:\/\/chatgpt.com\/settings\/usage$/,
    );
  });
});

describe("OpenAI credentials", () => {
  it("prefers an explicit key, then the stored one, then OPENAI_API_KEY", async () => {
    const explicit = await compare({
      apiKey: "sk-explicit",
      stored: key,
      env: "sk-env",
      messages: [user("hi")],
      reply: done,
    });
    expect(explicit.request.headers.authorization).toBe("Bearer sk-explicit");
    const env = await compare({
      env: "sk-env",
      messages: [user("hi")],
      reply: done,
    });
    expect(env.request.headers.authorization).toBe("Bearer sk-env");
  });

  it("omits the fields a ChatGPT sign-in rejects", async () => {
    for (const model of ["gpt-5.5", "gpt-6-sol"]) {
      const { request, ogma } = await compare({
        model,
        official: true,
        stored: subscription(),
        reasoning: "high",
        sessionId: "s-1",
        messages: [user("hi")],
        reply: done,
      });
      expect(request.headers.authorization).toBe("Bearer chatgpt-access");
      expect(request.body.max_output_tokens).toBeUndefined();
      // Sign in with ChatGPT rejects configuration_update items.
      expect(request.body.reasoning.effort).toBe("high");
      expect(ogma.turn.end.message.providerThinkingLevel).toBeUndefined();
    }
  });

  it("refreshes an expiring ChatGPT token like pi-ai", async () => {
    const tokenBodies: string[] = [];
    const target = await server(done);
    intercept(target.baseUrl, (body) => {
      tokenBodies.push(body.toString());
      const issued = tokenBodies.length;
      return Response.json({
        access_token: `fresh-${issued}`,
        refresh_token: `rotated-${issued}`,
        scope: "openid offline_access chatgpt.tokens.use.direct",
        expires_in: 3600,
      });
    });
    const stale = subscription({ access: "stale", expires: Date.now() });
    const c: Case = {
      official: true,
      stored: stale,
      messages: [user("hi")],
      reply: done,
    };
    const pi = await run(c, target.baseUrl, "pi", tokenBodies);
    const ogma = await run(c, target.baseUrl, "ogma");
    expect(ogma.turn).toEqual(pi.turn);
    expect(tokenBodies).toEqual([
      "grant_type=refresh_token&client_id=issued-client&refresh_token=chatgpt-refresh&resource=https%3A%2F%2Fapi.openai.com%2Fv1",
      "grant_type=refresh_token&client_id=issued-client&refresh_token=chatgpt-refresh&resource=https%3A%2F%2Fapi.openai.com%2Fv1",
    ]);
    expect(target.captured.map((c) => c.headers.authorization)).toEqual([
      "Bearer fresh-1",
      "Bearer fresh-2",
    ]);
    const saved = [
      await pi.credentials.read("openai"),
      await ogma.credentials.read("openai"),
    ] as Record<string, unknown>[];
    const shape = (c: Record<string, unknown>) => ({
      ...c,
      access: "*",
      refresh: "*",
      expires: typeof c.expires,
    });
    expect(shape(saved[1]!)).toEqual(shape(saved[0]!));
    expect(saved[1]).toMatchObject({
      clientId: "issued-client",
      scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
    });
  });

  it.each([
    ["a credential without a client id", { clientId: undefined }, undefined],
    [
      "a grant without the direct-token scope",
      {},
      {
        scope: "openid",
        access_token: "a",
        refresh_token: "r",
        expires_in: 60,
      },
    ],
  ])("reports a refresh of %s like pi-ai", async (_, extra, token) => {
    const target = await server(done);
    intercept(target.baseUrl, () => Response.json(token));
    const c: Case = {
      official: true,
      stored: subscription({ ...extra, expires: 0 }),
      messages: [user("hi")],
      reply: done,
    };
    const pi = await run(c, target.baseUrl, "pi");
    const ogma = await run(c, target.baseUrl, "ogma");
    expect(ogma.turn).toEqual(pi.turn);
    expect(ogma.turn.end.message.errorMessage).toMatch(
      /^OAuth refresh failed for openai: /,
    );
    expect(target.captured).toHaveLength(0);
  });
});

/** An interaction that plays the browser: it follows the sign-in URL's redirect to the callback. */
function browser(
  callback: (state: string) => string | undefined,
  pasted?: string,
) {
  const events: Record<string, unknown>[] = [];
  const prompts: Omit<AuthPrompt, "signal">[] = [];
  const interaction: AuthInteraction = {
    signal: AbortSignal.timeout(10_000),
    notify(event) {
      events.push(event);
      if (event.type !== "auth_url") return;
      const query = callback(new URL(event.url).searchParams.get("state")!);
      if (query)
        void realFetch(`http://127.0.0.1:1455/auth/callback?${query}`).then(
          (response) => response.text(),
        );
    },
    prompt({ signal, ...prompt }) {
      prompts.push(prompt);
      if (pasted !== undefined) return Promise.resolve(pasted);
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  };
  return { interaction, events, prompts };
}

const DEVICE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const grant = {
  access_token: "access",
  refresh_token: "refresh",
  id_token: "id",
  scope: "openid profile email offline_access chatgpt.tokens.use.direct",
  expires_in: 3600,
};

async function chatgptLogin(
  transport: "pi" | "ogma",
  flow: ReturnType<typeof browser>,
  ...observed: unknown[][]
) {
  if (transport === "pi")
    return asPi(
      async () => {
        const credentials = new InMemoryCredentialStore();
        const { createModels, openaiProvider } = await piModule();
        const models = createModels({ credentials });
        models.setProvider(openaiProvider());
        await models.login("openai", "oauth", flow.interaction, {
          agentName: "Ogma",
          getDeviceId: () => DEVICE,
        } as any);
        return (await credentials.read("openai")) ?? null;
      },
      flow.events,
      flow.prompts,
      ...observed,
    );
  const credentials = new InMemoryCredentialStore();
  if (transport === "ogma")
    await login(
      builtinProviders.openai!,
      "oauth",
      flow.interaction,
      credentials,
      { deviceId: DEVICE },
    );
  return credentials.read("openai");
}

describe("Sign in with ChatGPT", () => {
  it("signs in through the browser callback like pi-ai", async () => {
    const tokenBodies: string[] = [];
    intercept(undefined, (body) => {
      tokenBodies.push(body.toString());
      return Response.json(grant);
    });
    const results = [];
    for (const transport of ["pi", "ogma"] as const) {
      const flow = browser(
        (state) => `code=auth-code&state=${state}&client_id=issued-client`,
      );
      const saved = (await chatgptLogin(
        transport,
        flow,
        tokenBodies,
      )) as Record<string, unknown>;
      const authorize = new URL(flow.events[0]!.url as string);
      const params = Object.fromEntries(authorize.searchParams);
      const token = Object.fromEntries(new URLSearchParams(tokenBodies.at(-1)));
      // PKCE: the verifier sent with the code hashes to the challenge.
      expect(
        createHash("sha256").update(token.code_verifier!).digest("base64url"),
      ).toBe(params.code_challenge);
      results.push({
        authorize: {
          origin: authorize.origin + authorize.pathname,
          ...params,
          state: "*",
          nonce: "*",
          code_challenge: "*",
        },
        events: flow.events.map((e) => ({ ...e, url: e.url && "*" })),
        prompts: flow.prompts,
        token: { ...token, code_verifier: "*" },
        saved: { ...saved, expires: typeof saved.expires },
      });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[0]!.authorize).toMatchObject({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Ogma",
      ext_agent_host_id: `urn:uuid:${DEVICE}`,
      redirect_uri: "http://127.0.0.1:1455/auth/callback",
    });
    expect(results[0]!.saved).toEqual({
      type: "oauth",
      access: "access",
      refresh: "refresh",
      expires: "number",
      clientId: "issued-client",
      scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "chatgpt.tokens.use.direct",
      ],
    });
  });

  it("accepts the redirect URL pasted at the prompt", async () => {
    intercept(undefined, () => Response.json(grant));
    let state = "";
    const flow = browser((s) => {
      state = s;
      return undefined;
    });
    // The prompt is answered once the state is known.
    flow.interaction.prompt = async () =>
      `http://127.0.0.1:1455/auth/callback?code=c&state=${state}&client_id=pasted-client`;
    expect(await chatgptLogin("ogma", flow)).toMatchObject({
      clientId: "pasted-client",
    });
  });

  it.each([
    ["not a url", "Paste the full callback URL from the browser"],
    [
      "http://localhost:1455/auth/callback?code=c",
      "The pasted callback URL must start with http://127.0.0.1:1455/auth/callback",
    ],
    [
      "http://127.0.0.1:1455/auth/callback?error=access_denied",
      "ChatGPT authorization failed: access_denied",
    ],
    [
      "http://127.0.0.1:1455/auth/callback?code=c&state=wrong&client_id=x",
      "OAuth state mismatch",
    ],
  ])("refuses the pasted input %s like pi-ai", async (pasted, expected) => {
    for (const transport of ["pi", "ogma"] as const)
      await expect(
        chatgptLogin(
          transport,
          browser(() => undefined, pasted),
        ),
      ).rejects.toThrow(expected);
  });

  it("reports a denied authorization from the browser", async () => {
    for (const transport of ["pi", "ogma"] as const)
      await expect(
        chatgptLogin(
          transport,
          browser(() => "error=access_denied"),
        ),
      ).rejects.toThrow("ChatGPT authorization failed: access_denied");
  });

  it("explains a busy callback port", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(1455, "127.0.0.1", resolve),
    );
    try {
      await expect(
        chatgptLogin(
          "ogma",
          browser(() => undefined),
        ),
      ).rejects.toThrow(
        "Port 1455 is in use, probably by an unfinished login in another Ogma session or by the Codex CLI.",
      );
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it("logs in from the catalog with a stable installation id", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-openai-"));
    try {
      intercept(undefined, () => Response.json(grant));
      const id = await installationId(home);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await installationId(home)).toBe(id);
      expect((await readFile(join(home, "device-id"), "utf8")).trim()).toBe(id);
      const credentials = new InMemoryCredentialStore();
      const catalog = new ProviderCatalog(home, credentials);
      const flow = browser(
        (state) => `code=c&state=${state}&client_id=catalog-client`,
      );
      await catalog.login("openai", "oauth", flow.interaction);
      expect(
        new URL(flow.events[0]!.url as string).searchParams.get(
          "ext_agent_host_id",
        ),
      ).toBe(`urn:uuid:${id}`);
      expect(await credentials.read("openai")).toMatchObject({
        clientId: "catalog-client",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("OpenAI through Ogma's provider", () => {
  it("serves OpenAI models with Ogma's transport, speed tiers included", async () => {
    const seen: { url: string; agent: string | null; body: any }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seen.push({
        url: urlOf(input),
        agent: new Headers(init?.headers).get("user-agent"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        [created, ...message(0, "Hello"), completed()]
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openai", async () => key);
    for (const settings of [{}, { speed: "priority" as const }]) {
      const provider = await createProvider({
        provider: "openai",
        model: "gpt-6-luna",
        credentials,
        settings,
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
    }
    expect(seen.map((s) => s.url)).toEqual([
      `${OPENAI}/responses`,
      `${OPENAI}/responses`,
    ]);
    expect(seen.every((s) => /^ogma \(/.test(s.agent ?? ""))).toBe(true);
    expect(seen.map((s) => s.body.service_tier)).toEqual([
      undefined,
      "priority",
    ]);
  });
});

/** pi-ai's models and openai provider, loaded only while recording. */
async function piModule() {
  const { createModels } = await piAi("models");
  const { openaiProvider } = await piAi("providers/openai");
  return { createModels, openaiProvider };
}
