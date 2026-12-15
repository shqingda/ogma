// Built-in providers that Ogma serves with its own transports instead of
// pi-ai. Each entry names the wire API it implements; a model of that provider
// with a different API still goes through pi-ai. Anthropic takes API keys
// only: Claude subscription sign-in is refused (see resolveAnthropicAuth).
// The OpenAI-compatible services and MiniMax (Anthropic Messages) take API
// keys only, as in pi-ai. Kimi For Coding also takes its subscription sign-in,
// using the vendor's own client ID (see oauth/kimi.ts).
import {
  authError,
  resolveApiKey,
  resolveOAuthBaseUrl,
  type ProviderAuth,
} from "./auth.ts";
import { openaiChatGPTOAuth } from "./oauth/openai-chatgpt.ts";
import { xaiOAuth } from "./oauth/xai.ts";
import { openRouterOAuth } from "./oauth/openrouter.ts";
import { kimiOAuth } from "./oauth/kimi.ts";
import { githubCopilotOAuth } from "./oauth/github-copilot.ts";
import { builtinModels } from "./models.ts";
import {
  RESPONSES_API,
  streamResponses,
  type ResponsesModel,
} from "./transport/openai-responses.ts";
import {
  ANTHROPIC_API,
  anthropicSimpleOptions,
  streamAnthropic,
  type AnthropicModel,
  type AnthropicRequest,
} from "./transport/anthropic-messages.ts";
import {
  GOOGLE_API,
  googleSimpleOptions,
  streamGoogle,
  type GoogleModel,
} from "./transport/google-generative-ai.ts";
import {
  CHAT_COMPLETIONS_API,
  streamChatCompletions,
  type ChatModel,
} from "./transport/openai-chat.ts";
import { elapsed, emptyUsage, simpleOptions } from "./transport/shared.ts";
import type {
  AssistantMessage,
  CredentialStore,
  ThinkingLevel,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "./types.ts";

/**
 * Where a provider's models are served when its model list comes only from
 * the provider itself (no entries in models.json): the wire API, base URL and
 * request dialect that `/model` › Refresh gives the models it finds.
 */
export type ProviderTemplate = {
  api: string;
  baseUrl: string;
  compat?: ChatModel["compat"];
  headers?: Record<string, string>;
  /** Window assumed when the listing gives none. */
  contextWindow?: number;
  maxTokens?: number;
};

/** A provider Ogma serves, with the wire APIs its models use. */
export type BuiltinProvider = ProviderAuth & {
  apis: readonly string[];
  /** For providers whose models are listed live only. */
  template?: ProviderTemplate;
  /**
   * A server on this computer (Ollama, LM Studio): the key is optional, and
   * without one requests carry no Authorization header.
   */
  local?: boolean;
};

/** An OpenAI-compatible service: Chat Completions with an API key. */
const chat = (
  id: string,
  name: string,
  keyName: string,
  envVar: string,
): BuiltinProvider => ({
  id,
  name,
  apis: [CHAT_COMPLETIONS_API],
  apiKey: { name: keyName, envVars: [envVar] },
});

// Names, key prompts and environment variables as in pi-ai 1.5.2.
const chatProviders: BuiltinProvider[] = [
  chat("ant-ling", "Ant Ling", "Ant Ling API key", "ANT_LING_API_KEY"),
  chat("baseten", "Baseten", "Baseten API key", "BASETEN_API_KEY"),
  chat("cerebras", "Cerebras", "Cerebras API key", "CEREBRAS_API_KEY"),
  chat("deepseek", "DeepSeek", "DeepSeek API key", "DEEPSEEK_API_KEY"),
  {
    ...chat(
      "github-copilot",
      "GitHub Copilot",
      "GitHub Copilot token",
      "GITHUB_COPILOT_TOKEN",
    ),
    oauth: githubCopilotOAuth,
    // The account's models are listed live after sign-in, at the API host
    // the token exchange names (see oauth/github-copilot.ts).
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "https://api.githubcopilot.com",
      compat: { supportsStore: false },
    },
  },
  chat("groq", "Groq", "Groq API key", "GROQ_API_KEY"),
  chat("huggingface", "Hugging Face", "Hugging Face token", "HF_TOKEN"),
  {
    ...chat("kimi-coding", "Kimi For Coding", "Kimi API key", "KIMI_API_KEY"),
    oauth: kimiOAuth,
  },
  chat("moonshotai", "Moonshot AI", "Moonshot AI API key", "MOONSHOT_API_KEY"),
  chat(
    "moonshotai-cn",
    "Moonshot AI CN",
    "Moonshot AI API key",
    "MOONSHOT_API_KEY",
  ),
  chat("nvidia", "NVIDIA", "NVIDIA API key", "NVIDIA_API_KEY"),
  chat(
    "qwen-token-plan",
    "Qwen Token Plan",
    "Qwen Token Plan API key",
    "QWEN_TOKEN_PLAN_API_KEY",
  ),
  chat(
    "qwen-token-plan-cn",
    "Qwen Token Plan CN",
    "Qwen Token Plan CN API key",
    "QWEN_TOKEN_PLAN_CN_API_KEY",
  ),
  chat(
    "qwen-token-plan-individual",
    "Qwen Token Plan Individual",
    "Qwen Token Plan Individual API key",
    "QWEN_TOKEN_PLAN_API_KEY",
  ),
  chat(
    "qwen-token-plan-individual-cn",
    "Qwen Token Plan Individual CN",
    "Qwen Token Plan Individual CN API key",
    "QWEN_TOKEN_PLAN_CN_API_KEY",
  ),
  chat("together", "Together", "Together API key", "TOGETHER_API_KEY"),
  chat("xiaomi", "Xiaomi", "Xiaomi API key", "XIAOMI_API_KEY"),
  chat(
    "xiaomi-token-plan-ams",
    "Xiaomi Token Plan AMS",
    "Xiaomi Token Plan AMS API key",
    "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  ),
  chat(
    "xiaomi-token-plan-cn",
    "Xiaomi Token Plan CN",
    "Xiaomi Token Plan CN API key",
    "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  ),
  chat(
    "xiaomi-token-plan-sgp",
    "Xiaomi Token Plan SGP",
    "Xiaomi Token Plan SGP API key",
    "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  ),
  chat("zai", "Z.AI", "Z.AI API key", "ZAI_API_KEY"),
  // Endpoints pi-ai lacked: the same models at another base URL.
  chat(
    "kimi-coding-global",
    "Kimi For Coding Global",
    "Kimi API key",
    "KIMI_API_KEY",
  ),
  chat("zai-api", "Z.AI Pay-as-you-go", "Z.AI API key", "ZAI_API_KEY"),
  chat("zhipuai", "Zhipu AI", "Zhipu AI API key", "ZHIPU_API_KEY"),
  chat(
    "zai-coding-cn",
    "Z.AI Coding CN",
    "Z.AI Coding CN API key",
    "ZAI_CODING_CN_API_KEY",
  ),
];

// Providers whose models are listed live after sign-in, not kept in
// models.json: a fixed list goes stale as the service retires models.
// Endpoints from each vendor's documentation (checked 2026-12-15).
const QWEN_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  thinkingFormat: "qwen",
} as const;
/** OpenAI-compatible servers that take no OpenAI-only fields. */
const PLAIN_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
} as const;
const LOCAL_CONTEXT = { contextWindow: 32_768, maxTokens: 8_192 };

const liveProviders: BuiltinProvider[] = [
  {
    // Alibaba Cloud Model Studio, pay as you go (Singapore).
    ...chat("alibaba", "Alibaba Model Studio", "DashScope API key", "DASHSCOPE_API_KEY"),
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      compat: QWEN_COMPAT,
    },
  },
  {
    // Alibaba Cloud Bailian, pay as you go (Beijing).
    ...chat("alibaba-cn", "Alibaba Model Studio CN", "DashScope CN API key", "DASHSCOPE_CN_API_KEY"),
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      compat: QWEN_COMPAT,
    },
  },
  {
    ...chat("mistral", "Mistral", "Mistral API key", "MISTRAL_API_KEY"),
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "https://api.mistral.ai/v1",
      compat: { ...PLAIN_COMPAT, toolCallIdFormat: "mistral" },
    },
  },
  {
    // Claude models are served on Anthropic Messages only; the listing says
    // which endpoints serve each model (see discovery.ts).
    ...chat("command-code", "Command Code", "Command Code API key", "COMMAND_CODE_API_KEY"),
    apis: [CHAT_COMPLETIONS_API, ANTHROPIC_API],
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "https://api.commandcode.ai/provider/v1",
      compat: PLAIN_COMPAT,
    },
  },
  {
    ...chat("ollama", "Ollama", "Ollama API key (optional)", "OLLAMA_LOCAL_API_KEY"),
    local: true,
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "http://127.0.0.1:11434/v1",
      compat: PLAIN_COMPAT,
      ...LOCAL_CONTEXT,
    },
  },
  {
    ...chat("lmstudio", "LM Studio", "LM Studio API key (optional)", "LM_STUDIO_API_KEY"),
    local: true,
    template: {
      api: CHAT_COMPLETIONS_API,
      baseUrl: "http://127.0.0.1:1234/v1",
      compat: PLAIN_COMPAT,
      ...LOCAL_CONTEXT,
    },
  },
];

/** Command Code serves Anthropic Messages at `<base>/v1/messages`. */
export const COMMAND_CODE_MESSAGES_BASE = "https://api.commandcode.ai/provider";

const OPENCODE_APIS = [
  ANTHROPIC_API,
  GOOGLE_API,
  CHAT_COMPLETIONS_API,
  RESPONSES_API,
];

export const builtinProviders: Readonly<Record<string, BuiltinProvider>> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    apis: [ANTHROPIC_API],
    // Resolved by resolveAnthropicAuth; the name words the login prompt.
    apiKey: { name: "Anthropic API key", envVars: ["ANTHROPIC_API_KEY"] },
  },
  google: {
    id: "google",
    name: "Google",
    apis: [GOOGLE_API],
    apiKey: { name: "Gemini API key", envVars: ["GEMINI_API_KEY"] },
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    apis: [RESPONSES_API],
    apiKey: { name: "OpenAI API key", envVars: ["OPENAI_API_KEY"] },
    oauth: openaiChatGPTOAuth,
  },
  xai: {
    id: "xai",
    name: "xAI",
    apis: [RESPONSES_API],
    apiKey: { name: "xAI API key", envVars: ["XAI_API_KEY"] },
    oauth: xaiOAuth,
  },
  ...Object.fromEntries(chatProviders.map((p) => [p.id, p])),
  ...Object.fromEntries(liveProviders.map((p) => [p.id, p])),
  minimax: {
    id: "minimax",
    name: "MiniMax",
    apis: [ANTHROPIC_API],
    apiKey: { name: "MiniMax API key", envVars: ["MINIMAX_API_KEY"] },
  },
  // Gateways serving several wire APIs, one per model.
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    apis: [ANTHROPIC_API, CHAT_COMPLETIONS_API],
    apiKey: { name: "OpenRouter API key", envVars: ["OPENROUTER_API_KEY"] },
    oauth: openRouterOAuth,
  },
  fireworks: {
    id: "fireworks",
    name: "Fireworks",
    apis: [ANTHROPIC_API, CHAT_COMPLETIONS_API],
    apiKey: { name: "Fireworks API key", envVars: ["FIREWORKS_API_KEY"] },
  },
  "vercel-ai-gateway": {
    id: "vercel-ai-gateway",
    name: "Vercel AI Gateway",
    apis: [ANTHROPIC_API],
    apiKey: {
      name: "Vercel AI Gateway API key",
      envVars: ["AI_GATEWAY_API_KEY"],
    },
  },
  opencode: {
    id: "opencode",
    name: "OpenCode Zen",
    apis: OPENCODE_APIS,
    apiKey: { name: "OpenCode API key", envVars: ["OPENCODE_API_KEY"] },
  },
  "opencode-go": {
    id: "opencode-go",
    name: "OpenCode Go",
    apis: OPENCODE_APIS,
    apiKey: { name: "OpenCode API key", envVars: ["OPENCODE_API_KEY"] },
  },
  "minimax-cn": {
    id: "minimax-cn",
    name: "MiniMax CN",
    apis: [ANTHROPIC_API],
    apiKey: { name: "MiniMax CN API key", envVars: ["MINIMAX_CN_API_KEY"] },
  },
};

/** The provider entry when Ogma serves this model itself. */
export function ownProvider(model: {
  provider: string;
  api?: string;
}): BuiltinProvider | undefined {
  const provider = Object.hasOwn(builtinProviders, model.provider)
    ? builtinProviders[model.provider]
    : undefined;
  return provider &&
    model.api !== undefined &&
    provider.apis.includes(model.api)
    ? provider
    : undefined;
}

type Env = Record<string, string | undefined>;

const envValue = (env: Env, name: string) => {
  const value = env[name];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
};

/** Claude subscription tokens, which Anthropic accepts only from Claude Code. */
const isClaudeSubscriptionToken = (key: string) => key.includes("sk-ant-oat");

/**
 * Anthropic's terms allow a Claude subscription only in Anthropic's own apps,
 * and using one elsewhere means posing as Claude Code, so Ogma refuses it.
 */
export const CLAUDE_SUBSCRIPTION_UNSUPPORTED =
  "Ogma does not support Claude subscription sign-in (Claude Pro/Max). Use an Anthropic API key: run /login, or set ANTHROPIC_API_KEY.";

/** The environment variable an Anthropic request would take its credential from. */
export function anthropicEnvSource(env: Env = process.env) {
  return ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].find((name) => {
    const value = envValue(env, name);
    return value !== undefined && !isClaudeSubscriptionToken(value);
  });
}

/**
 * The credential an Anthropic request sends, in pi-ai's order: an explicit
 * key, the stored credential, then ANTHROPIC_AUTH_TOKEN (sent as a bearer
 * token, as for a gateway) and ANTHROPIC_API_KEY. A Claude subscription
 * (a stored sign-in, an `sk-ant-oat` token or ANTHROPIC_OAUTH_TOKEN) is
 * rejected with CLAUDE_SUBSCRIPTION_UNSUPPORTED instead of being ignored.
 */
export async function resolveAnthropicAuth(
  credentials: CredentialStore | undefined,
  options: { apiKey?: string; signal?: AbortSignal; env?: Env } = {},
): Promise<AnthropicRequest["auth"] | undefined> {
  const env = options.env ?? process.env;
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const key = (value: string) => {
    if (isClaudeSubscriptionToken(value))
      throw new Error(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
    return { apiKey: value };
  };
  if (options.apiKey) return key(options.apiKey);
  let stored;
  try {
    stored = await credentials?.read("anthropic", { signal });
  } catch (error) {
    throw authError("Credential store read failed for anthropic", error);
  }
  if (stored?.type === "oauth")
    throw new Error(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
  if (stored?.type === "api_key" && stored.key) return key(stored.key);
  const bearer = envValue(env, "ANTHROPIC_AUTH_TOKEN");
  if (bearer) return { bearer };
  const apiKey = envValue(env, "ANTHROPIC_API_KEY");
  if (apiKey) return key(apiKey);
  if (envValue(env, "ANTHROPIC_OAUTH_TOKEN"))
    throw new Error(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
  return undefined;
}

export type BuiltinRequest = {
  model: ResponsesModel | AnthropicModel | GoogleModel | ChatModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  /** An explicit key; otherwise the stored credential or the environment. */
  apiKey?: string;
  credentials?: CredentialStore;
  sessionId?: string;
  signal?: AbortSignal;
  maxTokens: number;
  reasoning?: ThinkingLevel;
  /**
   * An explicit service tier (such as "priority" or "flex"). As with pi-ai,
   * the request then sends `speedEffort` and `maxTokens` as given instead of
   * clamping them to the model.
   */
  serviceTier?: string;
  speedEffort?: string;
  env?: Record<string, string | undefined>;
  /** Anthropic programmatic tool calling, where supported. */
  codeExecution?: boolean;
};

/** One turn against a built-in provider through Ogma's own transport. Never throws. */
export async function* streamBuiltin(
  request: BuiltinRequest,
): AsyncGenerator<TransportEvent> {
  let { model } = request;
  const provider = ownProvider(model);
  const startedAt = Date.now();
  const startedClock = performance.now();
  let auth: AnthropicRequest["auth"] | undefined;
  try {
    if (!provider)
      throw new Error(`Provider ${model.provider} is not served by Ogma`);
    const options = {
      apiKey: request.apiKey,
      signal: request.signal,
      env: request.env,
    };
    if (provider.id === "anthropic")
      auth = await resolveAnthropicAuth(request.credentials, options);
    else {
      const apiKey = await resolveApiKey(
        provider,
        request.credentials,
        options,
      );
      // A local server without a key: no Authorization header.
      auth = apiKey ? { apiKey } : provider.local ? { apiKey: "" } : undefined;
      const accountBase =
        apiKey && request.apiKey === undefined
          ? await resolveOAuthBaseUrl(
              provider,
              request.credentials,
              request.signal,
            )
          : undefined;
      if (accountBase && model.api === CHAT_COMPLETIONS_API)
        request = { ...request, model: (model = { ...model, baseUrl: accountBase }) };
    }
    if (!auth) {
      // An account sign-in saved for a provider Ogma serves with keys only.
      const stored = await request.credentials
        ?.read(model.provider, { signal: request.signal })
        .catch(() => undefined);
      if (stored?.type === "oauth" && !provider.oauth)
        throw new Error(
          `Ogma does not support ${provider.name} account sign-in. Use ${provider.apiKey ? `a ${provider.apiKey.name}: run /login, or set ${provider.apiKey.envVars[0]}` : "an API key"}.`,
        );
      throw new Error(`Provider is not configured: ${model.provider}`);
    }
  } catch (error) {
    // Failures before the request are reported as pi-ai reports them: the
    // message alone, without its cause.
    const reason = request.signal?.aborted ? "aborted" : "error";
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api ?? provider?.apis[0] ?? RESPONSES_API,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: reason,
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: startedAt,
      durationMs: elapsed(startedClock),
    };
    yield { type: "error", reason, error: message };
    return;
  }
  // OpenCode routes a conversation by its session, on every wire API.
  if (
    request.sessionId &&
    (model.provider === "opencode" || model.provider === "opencode-go")
  )
    request = {
      ...request,
      model: (model = {
        ...model,
        headers: { ...model.headers, "x-opencode-session": request.sessionId },
      }),
    };
  if (model.api === ANTHROPIC_API) {
    yield* streamAnthropic({
      ...request,
      model: model as AnthropicModel,
      ...anthropicSimpleOptions(
        { ...request, model: model as AnthropicModel },
        { reasoning: request.reasoning, maxTokens: request.maxTokens },
      ),
      auth,
    });
    return;
  }
  const apiKey = "apiKey" in auth ? auth.apiKey : auth.bearer;
  if (model.api === GOOGLE_API) {
    yield* streamGoogle({
      ...request,
      model: model as GoogleModel,
      ...googleSimpleOptions(
        { ...request, model: model as GoogleModel },
        { reasoning: request.reasoning, maxTokens: request.maxTokens },
      ),
      apiKey,
    });
    return;
  }
  if (model.api === CHAT_COMPLETIONS_API) {
    yield* streamChatCompletions({
      ...request,
      model: model as ChatModel,
      ...simpleOptions(request, {
        reasoning: request.reasoning,
        maxTokens: request.maxTokens,
      }),
      apiKey,
    });
    return;
  }
  const resolved =
    request.serviceTier !== undefined
      ? { reasoningEffort: request.speedEffort, maxTokens: request.maxTokens }
      : simpleOptions(request, {
          reasoning: request.reasoning,
          maxTokens: request.maxTokens,
        });
  yield* streamResponses({
    ...request,
    model: model as ResponsesModel,
    ...resolved,
    apiKey,
  });
}
