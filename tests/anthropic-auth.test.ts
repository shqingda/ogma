// Ogma serves Anthropic with an API key (or a gateway's bearer token) only. A
// Claude subscription, which works outside Anthropic's own apps only by posing
// as Claude Code, is refused with a message that says what to use instead,
// and never reaches the network.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCatalog } from "../packages/provider-pi/src/catalog.ts";
import { createPiProvider } from "../packages/provider-pi/src/index.ts";
import {
  CLAUDE_SUBSCRIPTION_UNSUPPORTED,
  streamBuiltin,
} from "../packages/provider-pi/src/providers.ts";
import type { AnthropicModel } from "../packages/provider-pi/src/transport/anthropic-messages.ts";
import {
  InMemoryCredentialStore,
  type Credential,
  type TransportEvent,
} from "../packages/provider-pi/src/types.ts";

const ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
];
const realFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();
let requests: string[];
beforeEach(() => {
  for (const name of ENV) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response("unexpected request", { status: 500 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of savedEnv)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const model = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200_000,
  maxTokens: 64_000,
} as unknown as AnthropicModel;

const subscription: Credential = {
  type: "oauth",
  access: "sk-ant-oat01-x",
  refresh: "r",
  expires: Date.now() + 3_600_000,
};

async function turn(setup: {
  stored?: Credential;
  apiKey?: string;
  env?: Record<string, string>;
}) {
  const credentials = new InMemoryCredentialStore();
  if (setup.stored)
    await credentials.modify("anthropic", async () => setup.stored);
  const events: TransportEvent[] = [];
  for await (const event of streamBuiltin({
    model,
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    credentials,
    apiKey: setup.apiKey,
    env: setup.env ?? {},
    maxTokens: 1024,
  }))
    events.push(event);
  return events;
}

describe("Claude subscriptions", () => {
  it.each([
    ["a stored subscription sign-in", { stored: subscription }],
    ["a subscription token given as the key", { apiKey: "sk-ant-oat01-x" }],
    [
      "a subscription token saved as an API key",
      { stored: { type: "api_key", key: "sk-ant-oat01-x" } as Credential },
    ],
    [
      "a subscription token in ANTHROPIC_API_KEY",
      { env: { ANTHROPIC_API_KEY: "sk-ant-oat01-x" } },
    ],
    [
      "ANTHROPIC_OAUTH_TOKEN",
      { env: { ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-x" } },
    ],
  ])("refuses %s without a request", async (_, setup) => {
    const events = await turn(setup);
    expect(events).toMatchObject([
      {
        type: "error",
        reason: "error",
        error: { errorMessage: CLAUDE_SUBSCRIPTION_UNSUPPORTED },
      },
    ]);
    expect(requests).toEqual([]);
  });

  it("uses an API key that is also set beside a subscription token", async () => {
    await turn({
      env: { ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-x", ANTHROPIC_API_KEY: "k" },
    });
    expect(requests).toEqual([
      "https://api.anthropic.com/v1/messages?beta=true",
    ]);
  });

  it("does not take workload identity federation", async () => {
    const events = await turn({
      env: {
        ANTHROPIC_FEDERATION_RULE_ID: "r",
        ANTHROPIC_ORGANIZATION_ID: "o",
        ANTHROPIC_IDENTITY_TOKEN_FILE: "/nonexistent",
      },
    });
    expect(events).toMatchObject([
      {
        type: "error",
        error: { errorMessage: "Provider is not configured: anthropic" },
      },
    ]);
    expect(requests).toEqual([]);
  });

  it("explains the refusal through Ogma's provider", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("anthropic", async () => subscription);
    const provider = await createPiProvider({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      credentials,
    });
    const stream = async () => {
      for await (const _ of provider.stream({
        system: "test",
        messages: [{ role: "user", text: "Hi", timestamp: 1 }],
        tools: [],
        signal: AbortSignal.timeout(5000),
      }));
    };
    await expect(stream()).rejects.toThrow(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
    expect(requests).toEqual([]);
  });
});

describe("Anthropic sign-in", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ogma-anthropic-auth-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("offers only an API key, and counts no subscription token as configured", async () => {
    process.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat01-x";
    const catalog = new ProviderCatalog(home, new InMemoryCredentialStore());
    const anthropic = (await catalog.providers()).find(
      (p) => p.id === "anthropic",
    );
    expect(anthropic).toMatchObject({
      configured: false,
      source: "none",
      methods: [{ id: "api_key" }],
    });
    process.env.ANTHROPIC_API_KEY = "k";
    const configured = (await catalog.providers()).find(
      (p) => p.id === "anthropic",
    );
    expect(configured).toMatchObject({
      configured: true,
      ambientSource: "ANTHROPIC_API_KEY",
    });
    // The other built-in providers keep their account sign-in.
    const openai = (await catalog.providers()).find((p) => p.id === "openai");
    expect(openai?.methods.map((m) => m.id)).toEqual(["oauth", "api_key"]);
  });

  it("refuses a subscription login before it starts", async () => {
    const credentials = new InMemoryCredentialStore();
    let prompted = false;
    await expect(
      new ProviderCatalog(home, credentials).login("anthropic", "oauth", {
        prompt: async () => {
          prompted = true;
          return "";
        },
        notify: () => {},
      }),
    ).rejects.toThrow(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
    expect(prompted).toBe(false);
    expect(await credentials.read("anthropic")).toBeUndefined();
    expect(requests).toEqual([]);
  });
});
