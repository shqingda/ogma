// Built-in providers that Ogma serves with its own transports instead of
// pi-ai. Each entry names the wire API it implements; a model of that provider
// with a different API still goes through pi-ai. Anthropic takes API keys
// only: Claude subscription sign-in is refused (see resolveAnthropicAuth).
import { authError, resolveApiKey, type ProviderAuth } from "./auth.ts";
import { openaiChatGPTOAuth } from "./oauth/openai-chatgpt.ts";
import { xaiOAuth } from "./oauth/xai.ts";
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
import { elapsed, emptyUsage, simpleOptions } from "./transport/shared.ts";
import type {
  AssistantMessage,
  CredentialStore,
  ThinkingLevel,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "./types.ts";

export type BuiltinProvider = ProviderAuth & { api: string };

export const builtinProviders: Readonly<Record<string, BuiltinProvider>> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    api: ANTHROPIC_API,
    // Resolved by resolveAnthropicAuth; the name words the login prompt.
    apiKey: { name: "Anthropic API key", envVars: ["ANTHROPIC_API_KEY"] },
  },
  google: {
    id: "google",
    name: "Google",
    api: GOOGLE_API,
    apiKey: { name: "Gemini API key", envVars: ["GEMINI_API_KEY"] },
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    api: RESPONSES_API,
    apiKey: { name: "OpenAI API key", envVars: ["OPENAI_API_KEY"] },
    oauth: openaiChatGPTOAuth,
  },
  xai: {
    id: "xai",
    name: "xAI",
    api: RESPONSES_API,
    apiKey: { name: "xAI API key", envVars: ["XAI_API_KEY"] },
    oauth: xaiOAuth,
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
  return provider && provider.api === model.api ? provider : undefined;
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
  model: ResponsesModel | AnthropicModel | GoogleModel;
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
};

/** One turn against a built-in provider through Ogma's own transport. Never throws. */
export async function* streamBuiltin(
  request: BuiltinRequest,
): AsyncGenerator<TransportEvent> {
  const { model } = request;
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
    if (provider.api === ANTHROPIC_API)
      auth = await resolveAnthropicAuth(request.credentials, options);
    else {
      const apiKey = await resolveApiKey(
        provider,
        request.credentials,
        options,
      );
      auth = apiKey ? { apiKey } : undefined;
    }
    if (!auth) throw new Error(`Provider is not configured: ${model.provider}`);
  } catch (error) {
    // Failures before the request are reported as pi-ai reports them: the
    // message alone, without its cause.
    const reason = request.signal?.aborted ? "aborted" : "error";
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api ?? provider?.api ?? RESPONSES_API,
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
  if (provider!.api === ANTHROPIC_API) {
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
  if (provider!.api === GOOGLE_API) {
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
