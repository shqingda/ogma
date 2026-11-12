// Built-in providers that Ogma serves with its own transports instead of
// pi-ai. Each entry names the wire API it implements; a model of that provider
// with a different API (none today) still goes through pi-ai.
import { resolveApiKey, type ProviderAuth } from "./auth.ts";
import { openaiChatGPTOAuth } from "./oauth/openai-chatgpt.ts";
import { xaiOAuth } from "./oauth/xai.ts";
import {
  RESPONSES_API,
  streamResponses,
  type ResponsesModel,
} from "./transport/openai-responses.ts";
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

export type BuiltinRequest = {
  model: ResponsesModel;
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
  let apiKey: string | undefined;
  try {
    if (!provider)
      throw new Error(`Provider ${model.provider} is not served by Ogma`);
    apiKey = await resolveApiKey(provider, request.credentials, {
      apiKey: request.apiKey,
      signal: request.signal,
      env: request.env,
    });
    if (!apiKey)
      throw new Error(`Provider is not configured: ${model.provider}`);
  } catch (error) {
    // Failures before the request are reported as pi-ai reports them: the
    // message alone, without its cause.
    const reason = request.signal?.aborted ? "aborted" : "error";
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api ?? RESPONSES_API,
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
  const resolved =
    request.serviceTier !== undefined
      ? { reasoningEffort: request.speedEffort, maxTokens: request.maxTokens }
      : simpleOptions(request, {
          reasoning: request.reasoning,
          maxTokens: request.maxTokens,
        });
  yield* streamResponses({ ...request, ...resolved, apiKey });
}
