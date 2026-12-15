// Providers whose models are listed live (Alibaba, Mistral, Command Code,
// Ollama, LM Studio, GitHub Copilot): request shapes and listing parsers.
// Offline only: a local server stands in for every service.
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildChatRequest } from "../packages/provider/src/transport/openai-chat.ts";
import {
  builtinProviders,
  streamBuiltin,
} from "../packages/provider/src/providers.ts";
import {
  commandCodeModel,
  discoveredModel,
  parseCopilotModels,
  parseOpenAIModels,
} from "../packages/provider/src/discovery.ts";
import { copilotApiBase } from "../packages/provider/src/oauth/github-copilot.ts";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";

let open: Server | undefined;
afterEach(() => open?.close());

const template = (id: string) => {
  const t = builtinProviders[id]!.template!;
  return {
    id: "",
    name: "",
    provider: id,
    api: t.api,
    baseUrl: t.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: t.contextWindow ?? 128_000,
    maxTokens: t.maxTokens ?? 16_384,
    compat: t.compat,
  } as Parameters<typeof discoveredModel>[0];
};

describe("live-listed providers", () => {
  it("are declared with documented endpoints", () => {
    expect(
      Object.fromEntries(
        ["alibaba", "alibaba-cn", "mistral", "command-code", "ollama", "lmstudio", "github-copilot"].map(
          (id) => [id, builtinProviders[id]?.template?.baseUrl],
        ),
      ),
    ).toEqual({
      alibaba: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      "alibaba-cn": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      mistral: "https://api.mistral.ai/v1",
      "command-code": "https://api.commandcode.ai/provider/v1",
      ollama: "http://127.0.0.1:11434/v1",
      lmstudio: "http://127.0.0.1:1234/v1",
      "github-copilot": "https://api.githubcopilot.com",
    });
    expect(builtinProviders.ollama!.local && builtinProviders.lmstudio!.local).toBe(true);
  });

  it("give Mistral 9-character tool call ids, the same for call and result", () => {
    const model = discoveredModel(template("mistral"), { id: "devstral-latest" });
    const { body } = buildChatRequest({
      model: model as never,
      messages: [
        { role: "user", content: "hi", timestamp: 0 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_abc|fc_123456789", name: "ls", arguments: {} }],
          api: "openai-responses",
          provider: "openai",
          model: "x",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 0,
        },
        { role: "toolResult", toolCallId: "call_abc|fc_123456789", toolName: "ls", content: [{ type: "text", text: "a" }], isError: false, timestamp: 0 },
      ] as never,
    });
    const messages = (body as { messages: Record<string, unknown>[] }).messages;
    const call = (messages.find((m) => m.tool_calls)!.tool_calls as { id: string }[])[0]!.id;
    const result = messages.find((m) => m.role === "tool")!.tool_call_id;
    expect(call).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(result).toBe(call);
    expect(body).not.toHaveProperty("store");
  });

  it("do not ask Qwen3 Coder models for thinking", () => {
    expect(discoveredModel(template("alibaba"), { id: "qwen3-coder-plus" }).reasoning).toBe(false);
    expect(discoveredModel(template("alibaba"), { id: "qwen3.7-max" }).reasoning).toBe(true);
  });

  it("route Command Code models by the endpoints that serve them", async () => {
    const { discoverModels } = await import("../packages/provider/src/discovery.ts");
    expect(discoverModels).toBeTypeOf("function");
    const listed = parseOpenAIModels({
      data: [
        { id: "claude-sonnet-4-6", supported_endpoints: ["/v1/messages"] },
        { id: "deepseek/deepseek-v4-flash", supported_endpoints: ["/v1/chat/completions", "/v1/responses"] },
      ],
    });
    expect(listed.map((l) => l.endpoints)).toEqual([
      ["/v1/messages"],
      ["/v1/chat/completions", "/v1/responses"],
    ]);
    const routed = listed.map((l) =>
      commandCodeModel(discoveredModel(template("command-code"), l), l),
    );
    expect(routed.map((m) => [m.api, m.baseUrl])).toEqual([
      ["anthropic-messages", "https://api.commandcode.ai/provider"],
      ["openai-completions", "https://api.commandcode.ai/provider/v1"],
    ]);
  });

  it("send a local server no Authorization header without a key", async () => {
    const seen: (string | undefined)[] = [];
    open = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
    await new Promise<void>((r) => open!.listen(0, "127.0.0.1", r));
    const port = (open.address() as AddressInfo).port;
    const model = {
      ...discoveredModel(template("ollama"), { id: "qwen3:8b" }),
      baseUrl: `http://127.0.0.1:${port}/v1`,
    };
    const events = [];
    for await (const event of streamBuiltin({
      model: model as never,
      messages: [{ role: "user", content: "hi", timestamp: 0 }] as never,
      credentials: new InMemoryCredentialStore(),
      maxTokens: 16,
      env: {},
    }))
      events.push(event.type);
    expect(events).toContain("done");
    expect(seen).toEqual([undefined]);
    expect(model.contextWindow).toBe(32_768);
  });
});

describe("GitHub Copilot", () => {
  it("takes the account's API host only under githubcopilot.com over https", () => {
    expect(copilotApiBase({ api: "https://api.individual.githubcopilot.com" })).toBe(
      "https://api.individual.githubcopilot.com",
    );
    expect(copilotApiBase({ api: "https://api.business.githubcopilot.com/" })).toBe(
      "https://api.business.githubcopilot.com",
    );
    for (const api of [
      "http://api.individual.githubcopilot.com",
      "https://evil.example.com",
      "https://githubcopilot.com.evil.example",
      "https://user:pw@api.githubcopilot.com",
      42,
    ])
      expect(copilotApiBase({ api })).toBeUndefined();
    expect(copilotApiBase(undefined)).toBeUndefined();
  });

  it("lists the chat models the account may pick, with their limits", () => {
    expect(
      parseCopilotModels({
        data: [
          {
            id: "gpt-5.5",
            name: "GPT-5.5",
            model_picker_enabled: true,
            capabilities: { type: "chat", limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { vision: true } },
          },
          { id: "text-embedding-3-small", capabilities: { type: "embeddings" } },
          { id: "old", model_picker_enabled: false, capabilities: { type: "chat" } },
          { id: "off", policy: { state: "disabled" }, capabilities: { type: "chat" } },
        ],
      }),
    ).toEqual([
      { id: "gpt-5.5", name: "GPT-5.5", contextWindow: 400000, maxTokens: 128000, images: true },
    ]);
  });

  it("sends chat to the account's API host from the stored sign-in", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("github-copilot", async () => ({
      type: "oauth",
      access: "tok",
      refresh: "gh",
      expires: Date.now() + 3_600_000,
      apiBase: "https://api.individual.githubcopilot.com",
    }));
    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      throw new Error("offline");
    }) as typeof fetch;
    try {
      const model = discoveredModel(template("github-copilot"), { id: "gpt-5.5" });
      for await (const _ of streamBuiltin({
        model: model as never,
        messages: [{ role: "user", content: "hi", timestamp: 0 }] as never,
        credentials,
        maxTokens: 16,
        env: {},
      }));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(urls[0]).toBe("https://api.individual.githubcopilot.com/chat/completions");
  });
});
