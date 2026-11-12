import {
  modelCapabilities,
  validateModelSettings,
  type ModelSettings,
} from "./settings.ts";
import { endpointApiKey, endpointModel } from "./endpoint.ts";
import { builtinProviders, ownProvider, streamBuiltin } from "./providers.ts";
import { builtinModel, builtinModels } from "./models.ts";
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
} from "../../core/src/types.ts";
import type {
  Model,
  Api,
  Message as PiMessage,
  AssistantMessage,
  JsonObject,
  MutableModels,
} from "@earendil-works/pi-ai";
import type {
  CredentialStore,
  ThinkingLevel,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "./types.ts";
import { sleep } from "../../core/src/util.ts";
const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function toPi(message: Message, model: Model<Api>): PiMessage {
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
        arguments: t.arguments as JsonObject,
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
export async function createPiProvider(options: {
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  endpointCapabilities?: EndpointCapabilities;
  reasoning?: ThinkingLevel;
  contextWindow?: number;
  credentials?: CredentialStore;
  collection?: MutableModels;
  settings?: ModelSettings;
}): Promise<ProviderAdapter> {
  if (options.endpointCapabilities && !options.baseUrl)
    throw Error("Endpoint capabilities require a base URL");
  // Providers Ogma serves itself take their models from Ogma's own table, so
  // a session with one of them never loads pi-ai.
  const own =
    !options.baseUrl &&
    !options.collection &&
    Object.hasOwn(builtinProviders, options.provider);
  let models: MutableModels | undefined = options.collection;
  if (!options.baseUrl && !options.collection && !own) {
    const { createModels } = await import("@earendil-works/pi-ai/models");
    models = createModels({ credentials: options.credentials });
    if (!/^[a-z0-9-]+$/.test(options.provider))
      throw Error("Invalid provider identifier");
    try {
      const module = await import(
        `@earendil-works/pi-ai/providers/${options.provider}`
      );
      const factory = Object.entries(module).find(
        ([name, value]) =>
          name.endsWith("Provider") && typeof value === "function",
      )?.[1] as (() => any) | undefined;
      if (!factory) throw Error("No provider factory");
      models.setProvider(factory());
    } catch {
      const { builtinModels: piModels } =
        await import("@earendil-works/pi-ai/providers/all");
      models = piModels({ credentials: options.credentials });
    }
  }
  // Custom endpoints use Ogma's own Chat Completions transport, isolated from
  // the built-in provider collection and its credentials.
  const model = options.baseUrl
    ? endpointModel(options, options.contextWindow)
    : own
      ? (builtinModel(options.provider, options.model) as
          Model<Api> | undefined)
      : models!.getModel(options.provider, options.model);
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
  return {
    id: options.provider,
    model: options.model,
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
        messages: input.messages.map((m) => toPi(m, selected)),
        tools: input.tools as any,
      };
      const settings = {
        signal: input.signal,
        apiKey: options.apiKey,
        reasoning:
          preferences.reasoning === "off" ? undefined : preferences.reasoning,
        sessionId: input.sessionId,
        maxTokens: maxOutputTokens,
      };
      const speed = preferences.speed && preferences.speed !== "default";
      const stream: AsyncIterable<TransportEvent> = options.baseUrl
        ? streamEndpoint({
            model: selected as unknown as ChatModel,
            systemPrompt: input.system,
            messages: context.messages as unknown as TranscriptMessage[],
            tools: input.tools as unknown as ToolDefinition[],
            apiKey: options.apiKey,
            credentials: options.credentials,
            sessionId: input.sessionId,
            signal: input.signal,
            maxTokens: maxOutputTokens,
            reasoning:
              preferences.reasoning === "off"
                ? undefined
                : preferences.reasoning,
            speed: !!speed,
            speedEffort:
              preferences.reasoning === "off" ? "none" : preferences.reasoning,
          })
        : ownProvider(selected)
          ? streamBuiltin({
              model: selected as unknown as ResponsesModel,
              systemPrompt: input.system,
              messages: context.messages as unknown as TranscriptMessage[],
              tools: input.tools as unknown as ToolDefinition[],
              apiKey: options.apiKey,
              credentials: options.credentials,
              sessionId: input.sessionId,
              signal: input.signal,
              maxTokens: maxOutputTokens,
              reasoning:
                preferences.reasoning === "off"
                  ? undefined
                  : preferences.reasoning,
              ...(speed
                ? {
                    serviceTier: preferences.speed,
                    speedEffort:
                      preferences.reasoning === "off"
                        ? "none"
                        : preferences.reasoning,
                  }
                : {}),
            })
          : ((speed
              ? models!.stream(selected, context, {
                  ...settings,
                  serviceTier: preferences.speed,
                  reasoningEffort:
                    preferences.reasoning === "off"
                      ? "none"
                      : preferences.reasoning,
                } as any)
              : models!.streamSimple(
                  selected,
                  context,
                  settings,
                )) as unknown as AsyncIterable<TransportEvent>);
      for await (const event of stream) {
        if (event.type === "text_delta")
          yield { type: "text", text: event.delta };
        else if (event.type === "thinking_delta")
          yield { type: "thinking", text: event.delta };
        else if (event.type === "error")
          throw Error(event.error.errorMessage ?? `Provider ${event.reason}`);
        else if (event.type === "done") {
          const m = event.message;
          yield {
            type: "done",
            truncated: event.reason === "length",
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
                })),
              timestamp: m.timestamp,
              providerData: m,
            },
            usage: {
              input: m.usage.input,
              output: m.usage.output,
              cost: m.usage.cost.total,
            },
          };
        }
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
  const { builtinModels: piModels } =
    await import("@earendil-works/pi-ai/providers/all");
  return [
    ...builtinModels(),
    ...piModels()
      .getModels()
      .filter((m) => !Object.hasOwn(builtinProviders, m.provider)),
  ].map((m) => ({ provider: m.provider, id: m.id, context: m.contextWindow }));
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
