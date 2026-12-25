import {
  stalled,
  STREAM_LIMITS,
  unavailableOutputs,
} from "./transport/http.ts";
import {
  modelCapabilities,
  validateModelSettings,
  type ModelSettings,
} from "./settings.ts";
import { endpointApiKey, endpointModel } from "./endpoint.ts";
import { builtinProviders, streamBuiltin } from "./providers.ts";
import { builtinModel, builtinModels } from "./models.ts";
import { supportsNativeCodemode } from "./transport/anthropic-messages.ts";
import type { ResponsesModel } from "./transport/openai-responses.ts";
import {
  simpleOptions,
  streamChatCompletions,
  type ChatModel,
} from "./transport/openai-chat.ts";
import type {
  ProviderAdapter,
  Message,
  ProviderEvent,
  EndpointCapabilities,
} from "@ogma/core/types";
import type {
  AssistantMessage,
  CredentialStore,
  ProviderModel,
  ThinkingLevel,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "./types.ts";
import { sleep } from "@ogma/core/util";
const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function toTranscript(
  message: Message,
  model: ProviderModel,
): TranscriptMessage {
  if (message.role === "user")
    return {
      role: "user",
      content: message.images?.length
        ? [
            { type: "text", text: message.text },
            ...message.images.map((i) => ({ type: "image" as const, ...i })),
          ]
        : message.text,
      timestamp: message.timestamp,
    };
  if (message.role === "tool")
    return {
      role: "toolResult",
      toolCallId: message.callId!,
      toolName: message.name!,
      content: [
        { type: "text", text: message.text },
        ...(message.images ?? []).map((i) => ({
          type: "image" as const,
          ...i,
        })),
      ],
      isError: message.isError ?? false,
      timestamp: message.timestamp,
    };
  if (message.providerData) return message.providerData as AssistantMessage;
  return {
    role: "assistant",
    content: [
      ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
      ...(message.toolCalls ?? []).map((t) => ({
        type: "toolCall" as const,
        ...t,
        arguments: t.arguments as Record<string, unknown>,
      })),
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage,
    stopReason: message.toolCalls?.length ? "toolUse" : "stop",
    timestamp: message.timestamp,
  };
}
export async function createProvider(options: {
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  endpointCapabilities?: EndpointCapabilities;
  reasoning?: ThinkingLevel;
  contextWindow?: number;
  credentials?: CredentialStore;
  settings?: ModelSettings;
  /**
   * Codemode engine: "auto" (default) runs the provider's own programmatic
   * tool calling where the model has it and Ogma's codemode elsewhere;
   * "native" uses only the provider's; "local" only Ogma's.
   */
  codemode?: "auto" | "native" | "local";
}): Promise<ProviderAdapter> {
  if (options.endpointCapabilities && !options.baseUrl)
    throw Error("Endpoint capabilities require a base URL");
  // Custom endpoints use the Chat Completions transport, isolated from the
  // built-in providers and their credentials.
  const model: ProviderModel | undefined = options.baseUrl
    ? endpointModel(options, options.contextWindow)
    : Object.hasOwn(builtinProviders, options.provider)
      ? builtinModel(options.provider, options.model)
      : undefined;
  if (!model)
    throw Error(
      `Unknown model ${options.provider}/${options.model}. Use --models or configure --base-url for a compatible server.`,
    );
  const preferences = validateModelSettings(
    model,
    options.settings ?? {
      contextWindow: options.contextWindow,
      reasoning: options.reasoning,
    },
  );
  const selected = model;
  const capabilities = modelCapabilities(
    selected,
    options.baseUrl ? (options.endpointCapabilities ?? null) : undefined,
  );
  const maxOutputTokens = Math.min(
    selected.maxTokens,
    16384,
    Math.max(
      256,
      Math.floor((preferences.contextWindow ?? selected.contextWindow) * 0.35),
    ),
  );
  const engine = options.codemode ?? "auto";
  const nativeCodemode =
    engine !== "local" && !options.baseUrl && supportsNativeCodemode(selected);
  const subscription = async () => {
    if (options.baseUrl || options.apiKey) return false;
    if (!builtinProviders[options.provider]?.oauth?.isSubscription)
      return false;
    const stored = await options.credentials
      ?.read(options.provider)
      .catch(() => undefined);
    return stored?.type === "oauth";
  };
  return {
    id: options.provider,
    model: options.model,
    codemode: nativeCodemode
      ? "native"
      : engine === "native"
        ? "none"
        : "local",
    contextWindow: preferences.contextWindow ?? selected.contextWindow,
    maxOutputTokens,
    supportsImages: capabilities.images,
    async *stream(input): AsyncGenerator<ProviderEvent> {
      if (
        capabilities.images !== true &&
        input.messages.some((message) => message.images?.length)
      )
        throw Error(
          capabilities.images === false
            ? "This model does not support image input."
            : "Image support is unknown. Configure this endpoint with --endpoint-capabilities '{\"images\":true}' before sending images.",
        );
      const context = {
        systemPrompt: input.system,
        messages: input.messages.map((m) => toTranscript(m, selected)),
        tools: input.tools as any,
      };
      // Keepalives keep the connection alive but do not count as an answer.
      const silence = new AbortController();
      const signal = AbortSignal.any([input.signal, silence.signal]);
      const { contentMs } = STREAM_LIMITS;
      const speed = preferences.speed && preferences.speed !== "default";
      const stream: AsyncIterable<TransportEvent> = options.baseUrl
        ? streamEndpoint({
            model: selected as unknown as ChatModel,
            systemPrompt: input.system,
            messages: context.messages,
            tools: input.tools as unknown as ToolDefinition[],
            apiKey: options.apiKey,
            credentials: options.credentials,
            sessionId: input.sessionId,
            signal,
            maxTokens: maxOutputTokens,
            reasoning:
              preferences.reasoning === "off"
                ? undefined
                : preferences.reasoning,
            speed: !!speed,
            speedEffort:
              preferences.reasoning === "off" ? "none" : preferences.reasoning,
          })
        : streamBuiltin({
            model: selected as unknown as ResponsesModel,
            systemPrompt: input.system,
            messages: context.messages,
            tools: input.tools as unknown as ToolDefinition[],
            apiKey: options.apiKey,
            credentials: options.credentials,
            sessionId: input.sessionId,
            signal,
            maxTokens: maxOutputTokens,
            reasoning:
              preferences.reasoning === "off"
                ? undefined
                : preferences.reasoning,
            ...(nativeCodemode ? { codeExecution: true } : {}),
            ...(speed
              ? {
                  serviceTier: preferences.speed,
                  speedEffort:
                    preferences.reasoning === "off"
                      ? "none"
                      : preferences.reasoning,
                }
              : {}),
          });
      let timer = setTimeout(() => silence.abort(), contentMs);
      try {
        for await (const event of stream) {
          clearTimeout(timer);
          timer = setTimeout(() => silence.abort(), contentMs);
          if (event.type === "text_delta")
            yield { type: "text", text: event.delta };
          else if (event.type === "thinking_delta")
            yield { type: "thinking", text: event.delta };
          else if (event.type === "error") {
            if (silence.signal.aborted && !input.signal.aborted)
              throw Object.assign(stalled("sent no content", contentMs), {
                unavailable: true,
                retryable: true,
              });
            throw Object.assign(
              Error(event.error.errorMessage ?? `Provider ${event.reason}`),
              {
                unavailable: unavailableOutputs.has(event.error),
                ...unavailableOutputs.get(event.error),
              },
            );
          } else if (event.type === "done") {
            const m = event.message;
            yield {
              type: "done",
              truncated: event.reason === "length",
              ...((await subscription()) ? { subscription: true } : {}),
              message: {
                role: "assistant",
                text: m.content
                  .filter((c) => c.type === "text")
                  .map((c) => c.text)
                  .join(""),
                thinking:
                  m.content
                    .filter((c) => c.type === "thinking")
                    .map((c) => c.thinking)
                    .join("") || undefined,
                toolCalls: m.content
                  .filter((c) => c.type === "toolCall")
                  .map((c) => ({
                    id: c.id,
                    name: c.name,
                    arguments: c.arguments,
                    ...(c.argumentsError
                      ? { unreadable: c.argumentsError.split("\n", 1)[0]! }
                      : {}),
                  })),
                timestamp: m.timestamp,
                providerData: m,
              },
              usage: {
                input: m.usage.input,
                output: m.usage.output,
                cost: m.usage.cost.total,
                cacheRead: m.usage.cacheRead,
                cacheWrite: m.usage.cacheWrite,
                prompt: m.usage.input + m.usage.cacheRead + m.usage.cacheWrite,
              },
            };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
/** One turn against a custom endpoint through Ogma's own transport. */
export async function* streamEndpoint(request: {
  model: ChatModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  apiKey?: string;
  credentials?: CredentialStore;
  sessionId?: string;
  signal?: AbortSignal;
  maxTokens: number;
  reasoning?: ThinkingLevel;
  speed: boolean;
  speedEffort?: string;
}): AsyncGenerator<TransportEvent> {
  const apiKey = await endpointApiKey(
    request.model.provider,
    request.model.baseUrl,
    request.apiKey,
    request.credentials,
    request.signal,
  );
  // As with pi-ai: the simple path clamps the reasoning level and fits the
  // output cap to the context window; an explicit speed tier sends both as given.
  const resolved = request.speed
    ? { reasoningEffort: request.speedEffort, maxTokens: request.maxTokens }
    : simpleOptions(request, {
        reasoning: request.reasoning,
        maxTokens: request.maxTokens,
      });
  yield* streamChatCompletions({ ...request, ...resolved, apiKey });
}
export async function listModels() {
  return builtinModels().map((m) => ({
    provider: m.provider,
    id: m.id,
    context: m.contextWindow,
  }));
}
/** Offline fixture for UI development and deterministic integration tests. Never selected as a fallback. */
export function demoProvider(): ProviderAdapter {
  return {
    id: "demo",
    model: "offline",
    contextWindow: 32000,
    // Accept images so attachment flows can be exercised offline.
    supportsImages: true,
    async *stream({ messages, signal }) {
      const last = messages.at(-1);
      const prompt = last?.text ?? "";
      const images = last?.images?.length
        ? `\n\nReceived ${last.images.length} image${last.images.length === 1 ? "" : "s"}.`
        : "";
      const text = `Ogma is ready.\n\nThis is **offline demo mode**. No model request or tool execution occurred.\n\nYou wrote: ${prompt}${images}`;
      for (const part of text.match(/.{1,12}/gs) ?? []) {
        signal.throwIfAborted();
        yield { type: "text", text: part };
        await sleep(12);
      }
      yield {
        type: "done",
        message: { role: "assistant", text, timestamp: Date.now() },
        usage: { input: 0, output: 0, cost: 0 },
      };
    },
  };
}
