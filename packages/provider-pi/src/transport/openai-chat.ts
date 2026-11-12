// OpenAI Chat Completions over fetch + SSE, for OpenAI-compatible endpoints.
//
// Builds the same request body as pi-ai 1.5.2's openai-completions transport
// for the compatibility settings it detects, and parses the stream into the
// same assistant message. Provider dialects pi-ai supports through other
// `thinkingFormat`s (zai, qwen, deepseek, openrouter ...) and grammar or
// strict-schema tools are not implemented here; custom endpoints always use the
// plain OpenAI dialect.
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ThinkingContent,
  ThinkingLevel,
  ToolCall,
  ToolDefinition,
  ToolResultMessage,
  TranscriptMessage,
  TransportEvent,
  Usage,
} from "../types.ts";
import { readServerSentEvents } from "./sse.ts";
import {
  AbortedError,
  ProviderError,
  errorText,
  formatProviderError,
  postJson,
  withRetries,
} from "./http.ts";

export const CHAT_COMPLETIONS_API = "openai-completions";

/** Compatibility switches; unset ones are detected from the provider name and URL. */
export type ChatCompat = {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsFinishReason?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresNonNullAssistantContent?: boolean;
  requiresToolsWithToolHistory?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: string;
  cacheControlFormat?: "anthropic";
  sendSessionAffinityHeaders?: boolean;
  sessionAffinityFormat?: "openai" | "openrouter";
  promptCacheKeyMode?: "auto" | "enabled" | "disabled";
};

export type ChatModel = {
  id: string;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  /** Per level: the value to send, or null when the level is unsupported. */
  thinkingLevelMap?: Partial<Record<"off" | ThinkingLevel, string | null>>;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  headers?: Record<string, string>;
  compat?: ChatCompat;
};

export type ChatRequest = {
  model: ChatModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  /** Sent as a Bearer token; without one no Authorization header is sent. */
  apiKey?: string;
  /** Effort to send, already resolved against the model (see `simpleOptions`). */
  reasoningEffort?: string;
  maxTokens?: number;
  sessionId?: string;
  signal?: AbortSignal;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
};

// ---------------------------------------------------------------------------
// Compatibility

type ResolvedCompat = Required<
  Omit<ChatCompat, "cacheControlFormat" | "promptCacheKeyMode">
> &
  Pick<ChatCompat, "cacheControlFormat" | "promptCacheKeyMode">;

export function resolveCompat(model: ChatModel): ResolvedCompat {
  const { provider, baseUrl } = model;
  const isZai =
    provider === "zai" ||
    provider === "zai-coding-cn" ||
    baseUrl.includes("api.z.ai") ||
    baseUrl.includes("open.bigmodel.cn");
  const isTogether =
    provider === "together" ||
    baseUrl.includes("api.together.ai") ||
    baseUrl.includes("api.together.xyz");
  const isMoonshot =
    provider === "moonshotai" ||
    provider === "moonshotai-cn" ||
    baseUrl.includes("api.moonshot.");
  const isOpenRouter =
    provider === "openrouter" || baseUrl.includes("openrouter.ai");
  const isCloudflareWorkersAI =
    provider === "cloudflare-workers-ai" ||
    baseUrl.includes("api.cloudflare.com");
  const isCloudflareAiGateway =
    provider === "cloudflare-ai-gateway" ||
    baseUrl.includes("gateway.ai.cloudflare.com");
  const isNvidia =
    provider === "nvidia" || baseUrl.includes("integrate.api.nvidia.com");
  const isAntLing =
    provider === "ant-ling" || baseUrl.includes("api.ant-ling.com");
  const isCerebras = provider === "cerebras" || baseUrl.includes("cerebras.ai");
  const isDeepSeek =
    provider === "deepseek" || baseUrl.toLowerCase().includes("deepseek.com");
  const isGrok = provider === "xai" || baseUrl.includes("api.x.ai");
  const isNonStandard =
    isNvidia ||
    isCerebras ||
    isGrok ||
    isTogether ||
    baseUrl.includes("chutes.ai") ||
    isDeepSeek ||
    isZai ||
    isMoonshot ||
    provider === "opencode" ||
    baseUrl.includes("opencode.ai") ||
    isCloudflareWorkersAI ||
    isCloudflareAiGateway ||
    isAntLing;
  const useMaxTokens =
    baseUrl.includes("chutes.ai") ||
    isDeepSeek ||
    isMoonshot ||
    isCloudflareAiGateway ||
    isTogether ||
    isNvidia ||
    isAntLing ||
    isZai;
  const detected: ResolvedCompat = {
    supportsStore: !isNonStandard,
    supportsDeveloperRole:
      (isOpenRouter &&
        (model.id.startsWith("anthropic/") ||
          model.id.startsWith("openai/"))) ||
      (!isNonStandard && !isOpenRouter),
    supportsReasoningEffort:
      !isGrok &&
      !isZai &&
      !isMoonshot &&
      !isTogether &&
      !isCloudflareAiGateway &&
      !isNvidia &&
      !isAntLing,
    supportsUsageInStreaming: true,
    supportsFinishReason: true,
    maxTokensField: useMaxTokens ? "max_tokens" : "max_completion_tokens",
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresNonNullAssistantContent: false,
    requiresToolsWithToolHistory: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: isDeepSeek,
    thinkingFormat: isDeepSeek
      ? "deepseek"
      : isZai
        ? "zai"
        : isTogether
          ? "together"
          : isAntLing
            ? "ant-ling"
            : isOpenRouter
              ? "openrouter"
              : "openai",
    cacheControlFormat:
      provider === "openrouter" && model.id.startsWith("anthropic/")
        ? "anthropic"
        : undefined,
    sendSessionAffinityHeaders: isOpenRouter,
    sessionAffinityFormat: isOpenRouter ? "openrouter" : "openai",
  };
  const set = model.compat ?? {};
  const merged = { ...detected };
  for (const key of Object.keys(set) as (keyof ChatCompat)[])
    if (set[key] !== undefined)
      (merged as Record<string, unknown>)[key] = set[key];
  if (merged.thinkingFormat !== "openai")
    throw Error(
      `Thinking format "${merged.thinkingFormat}" is not supported for ${model.provider}.`,
    );
  return merged;
}

// ---------------------------------------------------------------------------
// Reasoning and output budget (the "simple" request options)

const LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function supportedThinkingLevels(model: ChatModel): string[] {
  if (!model.reasoning) return ["off"];
  return LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** The supported level nearest to `level`, preferring higher ones. */
export function clampThinkingLevel(model: ChatModel, level: string): string {
  const available = supportedThinkingLevels(model);
  if (available.includes(level)) return level;
  const index = LEVELS.indexOf(level as (typeof LEVELS)[number]);
  if (index === -1) return available[0] ?? "off";
  for (let i = index; i < LEVELS.length; i++)
    if (available.includes(LEVELS[i]!)) return LEVELS[i]!;
  for (let i = index - 1; i >= 0; i--)
    if (available.includes(LEVELS[i]!)) return LEVELS[i]!;
  return available[0] ?? "off";
}

const CHARS_PER_TOKEN = 3.5;
const IMAGE_CHARS = 4800;
const textTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
const json = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
};
function contentTokens(
  content: string | (TextContent | ImageContent)[],
): number {
  if (typeof content === "string") return textTokens(content);
  let chars = 0;
  for (const block of content)
    chars += block.type === "text" ? block.text.length : IMAGE_CHARS;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
const usageTotal = (usage: Usage) =>
  usage.totalTokens ||
  usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

/**
 * Estimated input tokens: the last successful reply's reported usage plus an
 * estimate (3.5 characters a token) for everything after it.
 */
export function estimateInputTokens(
  systemPrompt: string | undefined,
  tools: ToolDefinition[] | undefined,
  messages: TranscriptMessage[],
): number {
  const systemTokens =
    (systemPrompt?.length || tools?.length
      ? textTokens(systemPrompt ?? "")
      : 0) + (tools?.length ? textTokens(json(tools)) : 0);
  const hasSystem = !!systemPrompt?.length || !!tools?.length;
  const estimate = (message: TranscriptMessage) => {
    if (message.role !== "assistant") return contentTokens(message.content);
    let chars = 0;
    for (const block of message.content)
      chars +=
        block.type === "text"
          ? block.text.length
          : block.type === "thinking"
            ? block.thinking.length
            : block.name.length + json(block.arguments).length;
    return Math.ceil(chars / CHARS_PER_TOKEN);
  };
  // The system message has timestamp 0 and counts as the first prefix message.
  let latestPrefix = hasSystem ? 0 : Number.NEGATIVE_INFINITY;
  let last = -1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (
      message.role === "assistant" &&
      message.timestamp >= latestPrefix &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error" &&
      usageTotal(message.usage) > 0
    )
      last = i;
    latestPrefix = Math.max(latestPrefix, message.timestamp);
  }
  if (last >= 0) {
    let tokens = usageTotal((messages[last] as AssistantMessage).usage);
    for (let i = last + 1; i < messages.length; i++)
      tokens += estimate(messages[i]!);
    return tokens;
  }
  let tokens = hasSystem ? systemTokens : 0;
  for (const message of messages) tokens += estimate(message);
  return tokens;
}

/** Fits the output budget into the context window with a safety margin for miscounted input. */
export function clampMaxTokensToContext(
  model: ChatModel,
  inputTokens: number,
  maxTokens: number,
): number {
  if (model.contextWindow <= 0) return Math.max(1, maxTokens);
  const margin = Math.max(4096, Math.ceil(inputTokens * 0.15));
  let room = model.contextWindow - inputTokens - margin;
  if (room < 32768)
    room = Math.min(32768, model.contextWindow - inputTokens - 4096);
  return Math.min(maxTokens, Math.max(1, room));
}

/** Request options for a reasoning level and output cap, resolved like pi-ai's streamSimple. */
export function simpleOptions(
  request: Pick<ChatRequest, "model" | "systemPrompt" | "tools" | "messages">,
  options: { reasoning?: ThinkingLevel; maxTokens?: number },
): { reasoningEffort?: string; maxTokens: number } {
  const clamped = options.reasoning
    ? clampThinkingLevel(request.model, options.reasoning)
    : undefined;
  const input = estimateInputTokens(
    request.systemPrompt,
    request.tools,
    request.messages,
  );
  return {
    reasoningEffort: clamped === "off" ? undefined : clamped,
    maxTokens: clampMaxTokensToContext(
      request.model,
      input,
      options.maxTokens ?? request.model.maxTokens,
    ),
  };
}

// ---------------------------------------------------------------------------
// Messages

/** Removes unpaired UTF-16 surrogates, which many providers reject in JSON. */
export function sanitizeSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}

function shortHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

/** Tool call ids from the Responses API ("call|item") shortened to what Chat Completions accepts. */
function normalizeToolCallId(model: ChatModel, id: string): string {
  if (id.includes("|")) {
    const separator = id.indexOf("|");
    const callId = id.slice(0, separator).replace(/[^a-zA-Z0-9_-]/g, "_");
    const itemId = id.slice(separator + 1).replace(/[^a-zA-Z0-9_-]/g, "_");
    const combined = itemId.length > 0 ? `${callId}_${itemId}` : callId;
    if (combined.length <= 40) return combined;
    const hash = shortHash(id).slice(0, 8);
    return `${callId.slice(0, Math.max(1, 40 - hash.length - 1))}_${hash}`;
  }
  if (model.provider === "openai") return id.length > 40 ? id.slice(0, 40) : id;
  return id;
}

function replaceImages<T extends TextContent | ImageContent>(
  content: T[],
  placeholder: string,
): (T | TextContent)[] {
  const result: (T | TextContent)[] = [];
  let previousWasPlaceholder = false;
  for (const block of content) {
    if (block.type === "image") {
      if (!previousWasPlaceholder)
        result.push({ type: "text", text: placeholder });
      previousWasPlaceholder = true;
      continue;
    }
    result.push(block);
    previousWasPlaceholder = (block as TextContent).text === placeholder;
  }
  return result;
}

/**
 * Prepares stored messages for this model: images become placeholders when it
 * cannot see them, thinking from other models is dropped, foreign tool call
 * ids are shortened, failed turns are skipped, and tool calls left without a
 * result get an error result.
 */
export function transformMessages(
  messages: TranscriptMessage[],
  model: ChatModel,
): TranscriptMessage[] {
  const idMap = new Map<string, string>();
  const vision = model.input.includes("image");
  const transformed = messages.map((original): TranscriptMessage => {
    let message =
      original.content == null
        ? ({ ...original, content: [] } as TranscriptMessage)
        : original;
    if (!vision) {
      if (message.role === "user" && Array.isArray(message.content))
        message = {
          ...message,
          content: replaceImages(
            message.content,
            "(image omitted: model does not support images)",
          ),
        };
      else if (message.role === "toolResult")
        message = {
          ...message,
          content: replaceImages(
            message.content,
            "(tool image omitted: model does not support images)",
          ),
        };
    }
    if (message.role === "user") return message;
    if (message.role === "toolResult") {
      const id = idMap.get(message.toolCallId);
      return id && id !== message.toolCallId
        ? { ...message, toolCallId: id }
        : message;
    }
    const same =
      message.provider === model.provider &&
      message.api === CHAT_COMPLETIONS_API &&
      message.model === model.id;
    const content = message.content.flatMap(
      (block): AssistantMessage["content"] => {
        if (block.type === "thinking") {
          if (!same) return [];
          if (block.redacted || block.thinkingSignature) return [block];
          if (!block.thinking || block.thinking.trim() === "") return [];
          return [block];
        }
        if (block.type === "text")
          return [same ? block : { type: "text", text: block.text }];
        let call: ToolCall = block;
        if (!same && call.thoughtSignature) {
          call = { ...call };
          delete call.thoughtSignature;
        }
        if (!same) {
          const id = normalizeToolCallId(model, call.id);
          if (id !== call.id) {
            idMap.set(call.id, id);
            call = { ...call, id };
          }
        }
        return [call];
      },
    );
    return { ...message, content };
  });

  const result: TranscriptMessage[] = [];
  let pending: ToolCall[] = [];
  let answered = new Set<string>();
  const closePending = () => {
    for (const call of pending)
      if (!answered.has(call.id))
        result.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "No result provided" }],
          isError: true,
          timestamp: Date.now(),
        });
    pending = [];
    answered = new Set();
  };
  for (const message of transformed) {
    if (message.role === "assistant") {
      closePending();
      if (message.stopReason === "error" || message.stopReason === "aborted")
        continue;
      const calls = message.content.filter(
        (block): block is ToolCall => block.type === "toolCall",
      );
      if (calls.length > 0) {
        pending = calls;
        answered = new Set();
      }
      result.push(message);
    } else if (message.role === "toolResult") {
      answered.add(message.toolCallId);
      result.push(message);
    } else {
      closePending();
      result.push(message);
    }
  }
  closePending();
  return result;
}

type ReasoningDetail = {
  type: "reasoning.summary" | "reasoning.encrypted" | "reasoning.text";
  id?: string | null;
  format?: string;
  index?: number;
  summary?: string;
  data?: string;
  text?: string;
  signature?: string | null;
};

function isReasoningDetail(detail: unknown): detail is ReasoningDetail {
  if (typeof detail !== "object" || detail === null || Array.isArray(detail))
    return false;
  const d = detail as Record<string, unknown>;
  if (!(d.id === undefined || d.id === null || typeof d.id === "string"))
    return false;
  if (!(d.format === undefined || typeof d.format === "string")) return false;
  if (!(d.index === undefined || typeof d.index === "number")) return false;
  switch (d.type) {
    case "reasoning.summary":
      return typeof d.summary === "string";
    case "reasoning.encrypted":
      return typeof d.data === "string";
    case "reasoning.text":
      return (
        typeof d.text === "string" &&
        (d.signature === undefined ||
          d.signature === null ||
          typeof d.signature === "string")
      );
    default:
      return false;
  }
}

function parseReasoningDetails(
  signature: string | undefined,
): ReasoningDetail[] | undefined {
  if (!signature) return undefined;
  try {
    const parsed = JSON.parse(signature);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(isReasoningDetail)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parseLegacyEncryptedDetail(
  signature: string | undefined,
): ReasoningDetail | undefined {
  if (!signature) return undefined;
  try {
    const parsed = JSON.parse(signature);
    return isReasoningDetail(parsed) &&
      parsed.type === "reasoning.encrypted" &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0 &&
      parsed.data!.length > 0
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

const REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"];

/** Converts the transcript to Chat Completions messages. */
export function convertMessages(
  model: ChatModel,
  compat: ResolvedCompat,
  systemPrompt: string | undefined,
  messages: TranscriptMessage[],
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (systemPrompt)
    out.push({
      role:
        model.reasoning && compat.supportsDeveloperRole
          ? "developer"
          : "system",
      content: sanitizeSurrogates(systemPrompt),
    });
  const transformed = transformMessages(messages, model);
  let lastRole: string | null = null;
  for (let i = 0; i < transformed.length; i++) {
    const message = transformed[i]!;
    if (
      compat.requiresAssistantAfterToolResult &&
      lastRole === "toolResult" &&
      message.role === "user"
    )
      out.push({
        role: "assistant",
        content: "I have processed the tool results.",
      });
    if (message.role === "user") {
      if (typeof message.content === "string")
        out.push({
          role: "user",
          content: sanitizeSurrogates(message.content),
        });
      else {
        const content = message.content
          .filter((item) => item.type !== "text" || item.text.length > 0)
          .map((item) =>
            item.type === "text"
              ? { type: "text", text: sanitizeSurrogates(item.text) }
              : {
                  type: "image_url",
                  image_url: {
                    url: `data:${item.mimeType};base64,${item.data}`,
                  },
                },
          );
        if (content.length === 0) continue;
        out.push({ role: "user", content });
      }
    } else if (message.role === "assistant") {
      const assistant: Record<string, unknown> = {
        role: "assistant",
        content:
          compat.requiresAssistantAfterToolResult ||
          compat.requiresNonNullAssistantContent
            ? ""
            : null,
      };
      const textParts = message.content
        .filter((block): block is TextContent => block.type === "text")
        .filter((block) => block.text.trim().length > 0)
        .map((block) => ({
          type: "text",
          text: sanitizeSurrogates(block.text),
        }));
      const text = textParts.map((part) => part.text).join("");
      const thinking = message.content.filter(
        (block): block is ThinkingContent => block.type === "thinking",
      );
      const calls = message.content.filter(
        (block): block is ToolCall => block.type === "toolCall",
      );
      const signed = thinking
        .map((block) => parseReasoningDetails(block.thinkingSignature))
        .find((details) => details !== undefined);
      const legacy = calls
        .map((call) => parseLegacyEncryptedDetail(call.thoughtSignature))
        .filter((detail) => detail !== undefined);
      const details = signed ?? (legacy.length > 0 ? legacy : undefined);
      const nonEmpty = thinking.filter(
        (block) => block.thinking.trim().length > 0,
      );
      if (nonEmpty.length > 0) {
        if (compat.requiresThinkingAsText) {
          assistant.content = [
            {
              type: "text",
              text: nonEmpty
                .map((block) => sanitizeSurrogates(block.thinking))
                .join("\n\n"),
            },
            ...textParts,
          ];
        } else {
          if (text.length > 0) assistant.content = text;
          if (!details) {
            let signature = nonEmpty[0]!.thinkingSignature;
            if (model.provider === "opencode-go" && signature === "reasoning")
              signature = "reasoning_content";
            if (signature && REASONING_FIELDS.includes(signature))
              assistant[signature] = nonEmpty
                .map((block) => block.thinking)
                .join("\n");
          }
        }
      } else if (text.length > 0) assistant.content = text;
      if (calls.length > 0)
        assistant.tool_calls = calls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }));
      if (details) assistant.reasoning_details = details;
      if (
        compat.requiresReasoningContentOnAssistantMessages &&
        model.reasoning &&
        assistant.reasoning_content === undefined
      )
        assistant.reasoning_content = "";
      const content = assistant.content as string | unknown[] | null;
      if (!(content !== null && content.length > 0) && !assistant.tool_calls)
        continue;
      out.push(assistant);
    } else {
      const images: Record<string, unknown>[] = [];
      let j = i;
      for (
        ;
        j < transformed.length && transformed[j]!.role === "toolResult";
        j++
      ) {
        const result = transformed[j] as ToolResultMessage;
        const text = result.content
          .filter((block): block is TextContent => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        const hasImages = result.content.some(
          (block) => block.type === "image",
        );
        const toolMessage: Record<string, unknown> = {
          role: "tool",
          content: sanitizeSurrogates(
            text.trim().length > 0
              ? text
              : hasImages
                ? "(see attached image)"
                : "(no tool output)",
          ),
          tool_call_id: result.toolCallId,
        };
        if (compat.requiresToolResultName && result.toolName)
          toolMessage.name = result.toolName;
        out.push(toolMessage);
        if (hasImages && model.input.includes("image"))
          for (const block of result.content)
            if (block.type === "image")
              images.push({
                type: "image_url",
                image_url: {
                  url: `data:${block.mimeType};base64,${block.data}`,
                },
              });
      }
      i = j - 1;
      if (images.length > 0) {
        if (compat.requiresAssistantAfterToolResult)
          out.push({
            role: "assistant",
            content: "I have processed the tool results.",
          });
        out.push({
          role: "user",
          content: [
            { type: "text", text: "Attached image(s) from tool result:" },
            ...images,
          ],
        });
        lastRole = "user";
      } else lastRole = "toolResult";
      continue;
    }
    lastRole = message.role;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request

function runtimeUserAgent(): string {
  return `ogma (${process.platform}; node/${process.version}; ${process.arch})`;
}

/** URL, headers and JSON body of a streaming Chat Completions request. */
export function buildChatRequest(request: ChatRequest): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const { model } = request;
  const compat = resolveCompat(model);
  const messages = convertMessages(
    model,
    compat,
    request.systemPrompt,
    request.messages,
  );
  const body: Record<string, unknown> = {
    model: model.id,
    messages,
    stream: true,
  };
  const cacheKeyMode = compat.promptCacheKeyMode ?? "auto";
  if (
    request.sessionId &&
    (cacheKeyMode === "enabled" ||
      (cacheKeyMode === "auto" && model.baseUrl.includes("api.openai.com")))
  )
    body.prompt_cache_key = Array.from(request.sessionId).slice(0, 64).join("");
  if (compat.supportsUsageInStreaming !== false)
    body.stream_options = { include_usage: true };
  if (compat.supportsStore) body.store = false;
  if (request.maxTokens)
    body[
      compat.maxTokensField === "max_tokens"
        ? "max_tokens"
        : "max_completion_tokens"
    ] = request.maxTokens;
  const tools = request.tools ?? [];
  if (tools.length > 0)
    body.tools = tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  else if (
    compat.requiresToolsWithToolHistory &&
    request.messages.some(
      (m) =>
        m.role === "toolResult" ||
        (m.role === "assistant" &&
          m.content.some((b) => b.type === "toolCall")),
    )
  )
    body.tools = [];
  if (compat.cacheControlFormat === "anthropic")
    applyAnthropicCacheControl(
      messages,
      body.tools as Record<string, unknown>[] | undefined,
    );
  const effort = request.reasoningEffort;
  if (model.reasoning && compat.supportsReasoningEffort) {
    if (effort)
      body.reasoning_effort =
        model.thinkingLevelMap?.[effort as ThinkingLevel] ?? effort;
    else if (typeof model.thinkingLevelMap?.off === "string")
      body.reasoning_effort = model.thinkingLevelMap.off;
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": request.userAgent ?? runtimeUserAgent(),
    ...model.headers,
  };
  if (request.sessionId && isOpenCode(model))
    headers["x-opencode-session"] = request.sessionId;
  if (request.sessionId && compat.sendSessionAffinityHeaders) {
    if (compat.sessionAffinityFormat === "openrouter")
      headers["x-session-id"] = request.sessionId;
    else {
      headers.session_id = request.sessionId;
      headers["x-client-request-id"] = request.sessionId;
      headers["x-session-affinity"] = request.sessionId;
    }
  }
  if (request.apiKey) headers.Authorization = `Bearer ${request.apiKey}`;
  return {
    url: `${model.baseUrl.replace(/\/+$/, "")}/chat/completions`,
    headers,
    body,
  };
}

function isOpenCode(model: ChatModel): boolean {
  if (model.provider === "opencode" || model.provider === "opencode-go")
    return true;
  try {
    return new URL(model.baseUrl).hostname === "opencode.ai";
  } catch {
    return false;
  }
}

function applyAnthropicCacheControl(
  messages: Record<string, unknown>[],
  tools: Record<string, unknown>[] | undefined,
) {
  const control = { type: "ephemeral" };
  const mark = (message: Record<string, unknown>) => {
    const content = message.content;
    if (typeof content === "string") {
      if (content.length === 0) return false;
      message.content = [
        { type: "text", text: content, cache_control: control },
      ];
      return true;
    }
    if (!Array.isArray(content)) return false;
    for (let i = content.length - 1; i >= 0; i--)
      if (content[i]?.type === "text") {
        content[i].cache_control = control;
        return true;
      }
    return false;
  };
  const system = messages.find(
    (m) => m.role === "system" || m.role === "developer",
  );
  if (system) mark(system);
  if (tools && tools.length > 0)
    tools[tools.length - 1]!.cache_control = control;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]!.role;
    if (
      (role === "user" || role === "assistant" || role === "tool") &&
      mark(messages[i]!)
    )
      return;
  }
}

// ---------------------------------------------------------------------------
// Tool call arguments

const VALID_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/** Escapes raw control characters and stray backslashes inside JSON strings. */
function repairJson(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) {
        out += "\\\\";
        continue;
      }
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += `\\u${text.slice(i + 2, i + 6)}`;
        i += 5;
        continue;
      }
      if (VALID_ESCAPES.has(next)) {
        out += `\\${next}`;
        i += 1;
        continue;
      }
      out += "\\\\";
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code <= 0x1f) {
      out +=
        ch === "\b"
          ? "\\b"
          : ch === "\f"
            ? "\\f"
            : ch === "\n"
              ? "\\n"
              : ch === "\r"
                ? "\\r"
                : ch === "\t"
                  ? "\\t"
                  : `\\u${code.toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return out;
}

/** Parses a finished call's arguments; malformed text gives `{}` and an explanation. */
export function parseToolArguments(
  text: string,
): Pick<ToolCall, "arguments" | "argumentsError"> {
  if (!text?.trim()) return { arguments: {} };
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const repaired = repairJson(text);
      if (repaired === text) throw error;
      parsed = JSON.parse(repaired);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("Tool arguments must be a JSON object");
    return { arguments: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      arguments: {},
      argumentsError: `${error instanceof Error ? error.message : String(error)}\n\nReceived arguments:\n${text}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Response stream

function parseUsage(raw: Record<string, any>, model: ChatModel): Usage {
  const prompt = raw.prompt_tokens || 0;
  const cacheRead =
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cached_tokens ??
    0;
  const cacheWrite = raw.prompt_tokens_details?.cache_write_tokens || 0;
  const input = Math.max(0, prompt - cacheRead - cacheWrite);
  const output = raw.completion_tokens || 0;
  const rates = model.cost;
  const cost = {
    input: (rates.input / 1_000_000) * input,
    output: (rates.output / 1_000_000) * output,
    cacheRead: (rates.cacheRead / 1_000_000) * cacheRead,
    cacheWrite: (rates.cacheWrite * cacheWrite) / 1_000_000,
    total: 0,
    totalFromProvider: false,
  };
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning: raw.completion_tokens_details?.reasoning_tokens || 0,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost,
  };
}

function stopReasonOf(reason: string | null): {
  stopReason: AssistantMessage["stopReason"];
  errorMessage?: string;
} {
  switch (reason) {
    case null:
    case "stop":
    case "end":
      return { stopReason: "stop" };
    case "length":
      return { stopReason: "length" };
    case "function_call":
    case "tool_calls":
      return { stopReason: "toolUse" };
    default:
      return {
        stopReason: "error",
        errorMessage: `Provider finish_reason: ${reason}`,
      };
  }
}

/** Parsed JSON chunks of a Chat Completions stream, ending at `[DONE]`. */
async function* chunks(
  response: Response,
): AsyncGenerator<Record<string, any>> {
  if (!response.body) return;
  for await (const sse of readServerSentEvents(response.body)) {
    if (sse.data === "[DONE]") return;
    if (sse.event !== null && sse.event.startsWith("thread.")) continue;
    let data: any;
    try {
      data = JSON.parse(sse.data);
    } catch {
      throw new SyntaxError(
        "Error reading response: malformed server-sent event JSON.",
      );
    }
    if (sse.event === "error") {
      const error = data?.error ?? data;
      throw new ProviderError(
        errorText(error) ?? "(no status code or body)",
        undefined,
        response.headers,
        error,
      );
    }
    if (data && data.error)
      throw new ProviderError(
        errorText(data.error)!,
        undefined,
        response.headers,
        data.error,
      );
    yield data;
  }
}

/** Streams one assistant turn from a Chat Completions endpoint. Never throws: failures end in an `error` event. */
export async function* streamChatCompletions(
  request: ChatRequest,
): AsyncGenerator<TransportEvent> {
  const { model } = request;
  const startedAt = performance.now();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: CHAT_COMPLETIONS_API,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
  let reasoningDetails: ReasoningDetail[] | undefined;
  const applyReasoningDetails = (block: ThinkingContent) => {
    if (reasoningDetails !== undefined)
      block.thinkingSignature = JSON.stringify(reasoningDetails);
  };
  try {
    const compat = resolveCompat(model);
    const { url, headers, body } = buildChatRequest(request);
    const response = await withRetries(
      () =>
        postJson({
          url,
          headers,
          body,
          signal: request.signal,
          timeoutMs: request.timeoutMs,
          fetch: request.fetch,
        }),
      { maxRetries: request.maxRetries, signal: request.signal },
    );
    let text: TextContent | undefined;
    let thinking: ThinkingContent | undefined;
    let finished = false;
    const blocks = output.content;
    const byIndex = new Map<number, ToolCall>();
    const byId = new Map<string, ToolCall>();
    const argumentText = new Map<ToolCall, string>();
    const streamIndexOf = new Map<ToolCall, number | undefined>();
    const toolCallFor = (delta: Record<string, any>): ToolCall => {
      const index = typeof delta.index === "number" ? delta.index : undefined;
      const name: string = delta.function?.name ?? "";
      let call = index !== undefined ? byIndex.get(index) : undefined;
      if (!call && delta.id) call = byId.get(delta.id);
      if (!call) {
        call = { type: "toolCall", id: delta.id || "", name, arguments: {} };
        argumentText.set(call, "");
        streamIndexOf.set(call, index);
        if (index !== undefined) byIndex.set(index, call);
        if (delta.id) byId.set(delta.id, call);
        blocks.push(call);
      }
      if (index !== undefined && streamIndexOf.get(call) === undefined) {
        streamIndexOf.set(call, index);
        byIndex.set(index, call);
      }
      if (delta.id) byId.set(delta.id, call);
      if (!call.name && name) call.name = name;
      return call;
    };

    for await (const chunk of chunks(response)) {
      if (!chunk || typeof chunk !== "object") continue;
      output.responseId ||= chunk.id;
      if (
        typeof chunk.model === "string" &&
        chunk.model.length > 0 &&
        chunk.model !== model.id
      )
        output.responseModel ||= chunk.model;
      if (chunk.usage) output.usage = parseUsage(chunk.usage, model);
      const choice = Array.isArray(chunk.choices)
        ? chunk.choices[0]
        : undefined;
      if (!choice) continue;
      if (!chunk.usage && choice.usage)
        output.usage = parseUsage(choice.usage, model);
      if (choice.finish_reason) {
        output.rawStopReason = choice.finish_reason;
        const mapped = stopReasonOf(choice.finish_reason);
        output.stopReason = mapped.stopReason;
        if (mapped.errorMessage) output.errorMessage = mapped.errorMessage;
        finished = true;
      }
      const delta = choice.delta;
      if (!delta) continue;
      // Reasoning before content: some proxies put both in one delta.
      let field: string | undefined;
      for (const name of ["reasoning_content", "reasoning", "reasoning_text"])
        if (typeof delta[name] === "string" && delta[name].length > 0) {
          field = name;
          break;
        }
      if (field) {
        const piece: string = delta[field];
        if (!thinking) {
          thinking = {
            type: "thinking",
            thinking: "",
            thinkingSignature:
              model.provider === "opencode-go" && field === "reasoning"
                ? "reasoning_content"
                : field,
          };
          blocks.push(thinking);
        }
        thinking.thinking += piece;
        yield { type: "thinking_delta", delta: piece };
      }
      if (Array.isArray(delta.reasoning_details))
        for (const detail of delta.reasoning_details) {
          if (!isReasoningDetail(detail)) continue;
          if (!thinking) {
            thinking = {
              type: "thinking",
              thinking: "",
              thinkingSignature: "",
            };
            blocks.push(thinking);
          }
          reasoningDetails ??= [];
          const last = reasoningDetails[reasoningDetails.length - 1];
          const fill = (target: ReasoningDetail) => {
            target.id ??= detail.id;
            target.format ||= detail.format;
            target.index ??= detail.index;
          };
          if (
            detail.type === "reasoning.text" &&
            last?.type === "reasoning.text"
          ) {
            last.text += detail.text!;
            last.signature ||= detail.signature;
            fill(last);
          } else if (
            detail.type === "reasoning.summary" &&
            last?.type === "reasoning.summary"
          ) {
            last.summary += detail.summary!;
            fill(last);
          } else reasoningDetails.push({ ...detail });
        }
      if (
        delta.content !== null &&
        delta.content !== undefined &&
        delta.content.length > 0
      ) {
        if (!text) {
          text = { type: "text", text: "" };
          blocks.push(text);
        }
        text.text += delta.content;
        yield { type: "text_delta", delta: delta.content };
      }
      if (delta.tool_calls)
        for (const piece of delta.tool_calls) {
          const call = toolCallFor(piece);
          if (!call.id && piece.id) {
            call.id = piece.id;
            byId.set(piece.id, call);
          }
          if (piece.function?.arguments)
            argumentText.set(
              call,
              argumentText.get(call)! + piece.function.arguments,
            );
        }
    }

    for (const block of blocks) {
      if (block.type === "thinking") applyReasoningDetails(block);
      else if (block.type === "toolCall")
        Object.assign(block, parseToolArguments(argumentText.get(block) ?? ""));
    }
    if (request.signal?.aborted) throw new AbortedError("Request was aborted");
    if (output.stopReason === "aborted")
      throw new AbortedError("Request was aborted");
    if (!finished && !compat.supportsFinishReason)
      output.stopReason = blocks.some((b) => b.type === "toolCall")
        ? "toolUse"
        : "stop";
    if (output.stopReason === "error")
      throw new Error(
        output.errorMessage || "Provider returned an error stop reason",
      );
    if (
      (compat.supportsFinishReason && !finished) ||
      output.stopReason === "pending"
    )
      throw new Error("Stream ended without finish_reason");
    output.durationMs = elapsed(startedAt);
    yield {
      type: "done",
      reason: output.stopReason as "stop" | "length" | "toolUse",
      message: output,
    };
  } catch (error) {
    for (const block of output.content)
      if (block.type === "thinking") applyReasoningDetails(block);
    const aborted = !!request.signal?.aborted;
    output.stopReason = aborted ? "aborted" : "error";
    output.errorMessage =
      aborted && !(error instanceof AbortedError)
        ? "Request was aborted."
        : formatProviderError(error);
    const raw = (error as { body?: { metadata?: { raw?: unknown } } })?.body
      ?.metadata?.raw;
    if (raw && !output.errorMessage.includes(String(raw)))
      output.errorMessage += `\n${raw}`;
    output.durationMs = elapsed(startedAt);
    yield {
      type: "error",
      reason: aborted ? "aborted" : "error",
      error: output,
    };
  }
}

/** Whole milliseconds since `startedAt`, on the monotonic clock. */
function elapsed(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}
