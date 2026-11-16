// Kimi Code and GitHub Copilot sign-ins, and `/model` › Refresh, offline: a
// fake fetch answers every request and refuses any URL it does not expect.
// Request fields follow pi-ai 1.5.2's oauth/kimi-coding.js and
// oauth/github-copilot.js.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import {
  builtinModel,
  builtinModels,
  setDiscoveredModels,
} from "../packages/provider/src/models.ts";
import { streamBuiltin } from "../packages/provider/src/providers.ts";
import {
  copilotBaseUrl,
  parseCopilotModels,
} from "../packages/provider/src/oauth/github-copilot.ts";
import {
  DISCOVERED_FILE,
  parseGoogleModels,
  parseOpenAIModels,
} from "../packages/provider/src/discovery.ts";
import {
  InMemoryCredentialStore,
  type AuthEvent,
  type AuthInteraction,
  type TransportEvent,
} from "../packages/provider/src/types.ts";
import type { ChatModel } from "../packages/provider/src/transport/openai-chat.ts";

type Call = { url: string; init: RequestInit; body?: string };
const realFetch = globalThis.fetch;
const homes: string[] = [];
afterEach(async () => {
  globalThis.fetch = realFetch;
  setDiscoveredModels([]);
  while (homes.length) await rm(homes.pop()!, { recursive: true, force: true });
});

/** Answers each request with the first route whose prefix matches its URL. */
function fakeFetch(routes: Array<[string, (call: Call) => Response]>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init: RequestInit = {},
  ) => {
    const url = String(input);
    const call = {
      url,
      init,
      body: typeof init.body === "string" ? init.body : init.body?.toString(),
    };
    calls.push(call);
    const route = routes.find(([prefix]) => url.startsWith(prefix));
    if (!route) throw Error(`Unexpected request: ${url}`);
    return route[1](call);
  }) as typeof fetch;
  return calls;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const header = (call: Call, name: string) =>
  new Headers(call.init.headers).get(name);

function interaction(answer = "") {
  const events: AuthEvent[] = [];
  const value: AuthInteraction = {
    signal: AbortSignal.timeout(20_000),
    prompt: async () => answer,
    notify: (event) => events.push(event),
  };
  return { value, events };
}

async function catalog() {
  const home = await mkdtemp(join(tmpdir(), "ogma-logins-"));
  homes.push(home);
  const credentials = new InMemoryCredentialStore();
  return { home, credentials, catalog: new ProviderCatalog(home, credentials) };
}

async function collect(stream: AsyncIterable<TransportEvent>) {
  const events: TransportEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("Kimi Code sign-in", () => {
  it("runs the device flow and saves the tokens", async () => {
    const { catalog: models, credentials } = await catalog();
    let polls = 0;
    const calls = fakeFetch([
      [
        "https://auth.kimi.com/api/oauth/device_authorization",
        () =>
          json({
            device_code: "dev-1",
            user_code: "X1TR-CTSH",
            verification_uri: "https://www.kimi.com/code/authorize_device",
            verification_uri_complete:
              "https://www.kimi.com/code/authorize_device?user_code=X1TR-CTSH",
            interval: 1,
            expires_in: 60,
          }),
      ],
      [
        "https://auth.kimi.com/api/oauth/token",
        () =>
          ++polls === 1
            ? json({ error: "authorization_pending" }, 400)
            : json({
                access_token: "acc",
                refresh_token: "ref",
                expires_in: 3600,
              }),
      ],
    ]);
    const { value, events } = interaction();
    await models.login("kimi-coding", "oauth", value);
    expect(events[0]).toMatchObject({
      type: "device_code",
      userCode: "X1TR-CTSH",
      verificationUri:
        "https://www.kimi.com/code/authorize_device?user_code=X1TR-CTSH",
    });
    expect(calls[0]!.body).toBe(
      "client_id=17e5f671-d194-4dfb-9706-5516cb48c098",
    );
    expect(new URLSearchParams(calls.at(-1)!.body)).toEqual(
      new URLSearchParams({
        client_id: "17e5f671-d194-4dfb-9706-5516cb48c098",
        device_code: "dev-1",
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    );
    expect(await credentials.read("kimi-coding")).toMatchObject({
      type: "oauth",
      access: "acc",
      refresh: "ref",
    });
  });

  it("sends the access token as a bearer token, refreshing it first when due", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("kimi-coding", async () => ({
      type: "oauth",
      access: "old",
      refresh: "ref",
      expires: Date.now() + 60_000,
    }));
    const calls = fakeFetch([
      [
        "https://auth.kimi.com/api/oauth/token",
        () =>
          json({
            access_token: "new",
            refresh_token: "ref2",
            expires_in: 3600,
          }),
      ],
      ["https://api.kimi.com/coding/v1/chat/completions", () => json({}, 500)],
    ]);
    await collect(
      streamBuiltin({
        model: builtinModels("kimi-coding")[0] as unknown as ChatModel,
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
        credentials,
        maxTokens: 1024,
        env: {},
      }),
    );
    expect(new URLSearchParams(calls[0]!.body).get("grant_type")).toBe(
      "refresh_token",
    );
    const request = calls.find((c) => c.url.includes("/chat/completions"))!;
    expect(header(request, "Authorization")).toBe("Bearer new");
    expect(await credentials.read("kimi-coding")).toMatchObject({
      access: "new",
      refresh: "ref2",
    });
  });

  it("asks to sign in again when the refresh token is refused", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("kimi-coding", async () => ({
      type: "oauth",
      access: "a",
      refresh: "dead",
      expires: 0,
    }));
    fakeFetch([
      [
        "https://auth.kimi.com/api/oauth/token",
        () =>
          json({ error: "invalid_grant", error_description: "revoked" }, 400),
      ],
    ]);
    const events = await collect(
      streamBuiltin({
        model: builtinModels("kimi-coding")[0] as unknown as ChatModel,
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
        credentials,
        maxTokens: 1024,
        env: {},
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({
          errorMessage:
            "OAuth refresh failed for kimi-coding: Kimi Code token refresh unauthorized (status 400): revoked",
        }),
      }),
    ]);
  });
});

describe("GitHub Copilot sign-in", () => {
  const token = "tid=1;exp=9;proxy-ep=proxy.individual.githubcopilot.com;sku=x";

  it("signs in, takes a Copilot token, lists and enables the account's models", async () => {
    const { catalog: models, credentials } = await catalog();
    const [claude, gpt, other] = builtinModels("github-copilot").map(
      (m) => m.id,
    );
    const calls = fakeFetch([
      [
        "https://github.com/login/device/code",
        () =>
          json({
            device_code: "dc",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 60,
          }),
      ],
      [
        "https://github.com/login/oauth/access_token",
        () => json({ access_token: "gho_github" }),
      ],
      [
        "https://api.github.com/copilot_internal/v2/token",
        () => json({ token, expires_at: 2_000_000_000 }),
      ],
      [
        `https://api.individual.githubcopilot.com/models/${claude}/policy`,
        () => json({}),
      ],
      [
        "https://api.individual.githubcopilot.com/models",
        () =>
          json({
            data: [
              {
                id: gpt,
                model_picker_enabled: true,
                policy: { state: "enabled" },
              },
              {
                id: claude,
                model_picker_enabled: true,
                policy: { state: "unconfigured" },
              },
              {
                id: "embedder",
                capabilities: { supports: { tool_calls: false } },
              },
            ],
          }),
      ],
    ]);
    const { value, events } = interaction("");
    await models.login("github-copilot", "oauth", value);
    expect(events[0]).toMatchObject({
      type: "device_code",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
    });
    const device = calls[0]!;
    expect(header(device, "User-Agent")).toBe("GitHubCopilotChat/0.35.0");
    expect(new URLSearchParams(device.body).get("scope")).toBe("read:user");
    const exchange = calls.find((c) => c.url.includes("copilot_internal"))!;
    expect(header(exchange, "Authorization")).toBe("Bearer gho_github");
    expect(header(exchange, "Editor-Version")).toBe("vscode/1.107.0");
    const policy = calls.find((c) => c.url.endsWith("/policy"))!;
    expect(policy.body).toBe('{"state":"enabled"}');
    const saved = await credentials.read("github-copilot");
    expect(saved).toMatchObject({
      type: "oauth",
      refresh: "gho_github",
      access: token,
      expires: 2_000_000_000_000 - 5 * 60 * 1000,
    });
    expect(saved?.type === "oauth" && saved.availableModelIds).toEqual([
      gpt,
      claude,
    ]);
    // The picker shows only what the account may use, without reading secrets.
    let reads = 0;
    const read = credentials.read.bind(credentials);
    credentials.read = (...args) => (reads++, read(...args));
    const listed = (await models.available("github-copilot")).map((m) => m.id);
    expect(reads).toBe(0);
    expect(listed).toEqual(
      builtinModels("github-copilot")
        .map((m) => m.id)
        .filter((id) => id === gpt || id === claude),
    );
    expect(listed).not.toContain(other);
    // Signing out shows the whole table again.
    await models.logout("github-copilot");
    expect(await models.available("github-copilot")).toHaveLength(
      builtinModels("github-copilot").length,
    );
  });

  it("asks GitHub Enterprise for the device code at its own domain", async () => {
    const { catalog: models } = await catalog();
    const calls = fakeFetch([
      [
        "https://company.ghe.com/login/device/code",
        () => json({ error: "nope" }, 404),
      ],
    ]);
    await expect(
      models.login(
        "github-copilot",
        "oauth",
        interaction("https://company.ghe.com/x").value,
      ),
    ).rejects.toThrow("404");
    expect(calls).toHaveLength(1);
  });

  it("sends requests to the token's endpoint with the editor's headers", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("github-copilot", async () => ({
      type: "oauth",
      access: token,
      refresh: "gho",
      expires: Date.now() + 3_600_000,
    }));
    const calls = fakeFetch([
      ["https://api.individual.githubcopilot.com/", () => json({}, 500)],
    ]);
    for (const api of [
      "anthropic-messages",
      "openai-completions",
      "openai-responses",
    ]) {
      const model = builtinModels("github-copilot").find((m) => m.api === api)!;
      await collect(
        streamBuiltin({
          model: model as unknown as ChatModel,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "look" },
                { type: "image", data: "aGk=", mimeType: "image/png" },
              ],
              timestamp: 1,
            },
          ],
          credentials,
          maxTokens: 1024,
          env: {},
        }),
      );
      const request = calls.at(-1)!;
      expect(request.url, api).toMatch(
        /^https:\/\/api\.individual\.githubcopilot\.com\/(v1\/messages|chat\/completions|responses)/,
      );
      expect(header(request, "Authorization"), api).toBe(`Bearer ${token}`);
      expect(header(request, "x-api-key"), api).toBeNull();
      expect(header(request, "Copilot-Integration-Id"), api).toBe(
        "vscode-chat",
      );
      expect(header(request, "X-Initiator"), api).toBe("user");
      expect(header(request, "Openai-Intent"), api).toBe("conversation-edits");
      expect(header(request, "Copilot-Vision-Request"), api).toBe("true");
    }
  });

  it("finds the endpoint and the pickable models as pi-ai does", () => {
    expect(
      copilotBaseUrl("a;proxy-ep=proxy.business.githubcopilot.com;b"),
    ).toBe("https://api.business.githubcopilot.com");
    expect(copilotBaseUrl("no-endpoint", "co.ghe.com")).toBe(
      "https://copilot-api.co.ghe.com",
    );
    expect(copilotBaseUrl()).toBe("https://api.individual.githubcopilot.com");
    const known = new Set(["a", "b"]);
    // Individual accounts with every picker flag off fall back to policies.
    expect(
      parseCopilotModels(
        {
          data: [
            { id: "a", policy: { state: "enabled" } },
            { id: "b", policy: { state: "unconfigured" } },
          ],
        },
        true,
        known,
      ),
    ).toEqual({ availableModelIds: ["a"], policyModelIds: ["b"] });
    expect(
      parseCopilotModels(
        { data: [{ id: "a", policy: { state: "enabled" } }] },
        false,
        known,
      ),
    ).toEqual({ availableModelIds: [], policyModelIds: [] });
  });
});

describe("model refresh", () => {
  it("adds the models a provider lists that the table lacks, kept across restarts", async () => {
    const { home, catalog: models, credentials } = await catalog();
    await credentials.modify("deepseek", async () => ({
      type: "api_key",
      key: "sk-ds",
    }));
    const known = builtinModels("deepseek")[0]!;
    const calls = fakeFetch([
      [
        "https://api.deepseek.com/models",
        () => json({ data: [{ id: known.id }, { id: "deepseek-v9" }] }),
      ],
    ]);
    // After a login nothing is fetched.
    expect(
      await models.refresh("deepseek", AbortSignal.timeout(5000), false),
    ).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(
      await models.refresh("deepseek", AbortSignal.timeout(5000)),
    ).toBeUndefined();
    expect(header(calls[0]!, "Authorization")).toBe("Bearer sk-ds");
    const found = builtinModel("deepseek", "deepseek-v9")!;
    expect(found).toMatchObject({
      api: known.api,
      baseUrl: known.baseUrl,
      reasoning: false,
      input: ["text"],
      contextWindow: 32000,
      maxTokens: 8192,
      cost: { input: 0, output: 0 },
    });
    const saved = JSON.parse(
      await readFile(join(home, DISCOVERED_FILE), "utf8"),
    );
    expect(saved.deepseek.models.map((m: { id: string }) => m.id)).toEqual([
      "deepseek-v9",
    ]);
    // A new process finds it again.
    setDiscoveredModels([]);
    const again = new ProviderCatalog(home, credentials);
    expect((await again.available("deepseek")).map((m) => m.id)).toContain(
      "deepseek-v9",
    );
    expect(
      (await again.capabilities({ provider: "deepseek", model: "deepseek-v9" }))
        .contextWindow,
    ).toBe(32000);
  });

  it("reports a failed listing as a warning and keeps the table", async () => {
    const { catalog: models, credentials } = await catalog();
    await credentials.modify("groq", async () => ({
      type: "api_key",
      key: "bad",
    }));
    fakeFetch([
      ["https://api.groq.com/", () => json({ error: "unauthorized" }, 401)],
    ]);
    const warning = await models.refresh("groq", AbortSignal.timeout(5000));
    expect(warning).toMatch(/^groq model list failed \(HTTP 401\)/);
    expect(
      await models.refresh("nobody", AbortSignal.timeout(5000)),
    ).toBeUndefined();
  });

  it("reads limits and prices where a listing has them", () => {
    expect(
      parseOpenAIModels({
        data: [
          {
            id: "vendor/new",
            name: "New",
            context_length: 200000,
            pricing: { prompt: "0.000003", completion: "0.000015" },
            top_provider: { max_completion_tokens: 64000 },
            architecture: { input_modalities: ["text", "image"] },
          },
        ],
      }),
    ).toEqual([
      {
        id: "vendor/new",
        name: "New",
        contextWindow: 200000,
        maxTokens: 64000,
        input: 3,
        output: 15,
        images: true,
      },
    ]);
    expect(
      parseGoogleModels({
        models: [
          {
            name: "models/gemini-9",
            displayName: "Gemini 9",
            inputTokenLimit: 1048576,
            outputTokenLimit: 65536,
            supportedGenerationMethods: ["generateContent"],
          },
          {
            name: "models/embed",
            supportedGenerationMethods: ["embedContent"],
          },
        ],
      }),
    ).toEqual([
      {
        id: "gemini-9",
        name: "Gemini 9",
        contextWindow: 1048576,
        maxTokens: 65536,
      },
    ]);
  });
});
