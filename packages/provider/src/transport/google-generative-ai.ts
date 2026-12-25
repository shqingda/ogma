// The Gemini API (generativelanguage.googleapis.com) over fetch + SSE, with an
// API key.
//
// Builds the same request as pi-ai 1.5.2's google-generative-ai transport
// sends through the @google/genai SDK (2.21.0), reads the stream the way that
// SDK splits it, and parses it into the same assistant message: thinking
// levels or budgets, thought signatures kept for replay, function calls with
// generated ids, and Gemini 3's images inside function responses.
//
// Left out, because Ogma never sends them: mid-conversation system messages,
// tools with constrained sampling (and so `toolConfig`), tool choice,
// temperature and custom thinking budgets. As with pi-ai, failed requests are
// not retried.
//
// 导读：`buildGoogleParams` 生成请求，`readGooglePayloads` 读出每段数据，
// `streamGoogle` 拼成一条助手消息。
import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "../types.ts";
import {
  AbortedError,
  formatProviderError,
  postJson,
  ProviderError,
  unavailable,
  retryHint,
  unavailableOutputs,
  watchedReader,
} from "./http.ts";
import {
  calculateCost,
  clampThinkingLevel,
  elapsed,
  emptyUsage,
  runtimeUserAgent,
  sanitizeSurrogates,
  simpleOptions,
  transformMessages,
  type TransportModel,
} from "./shared.ts";

export const GOOGLE_API = "google-generative-ai";

export type GoogleModel = TransportModel;

/** How Gemini thinks for one request: off, a level (Gemini 3+) or a token budget. */
export type GoogleThinking =
  | { enabled: false }
  | { enabled: true; level?: GoogleLevel; budgetTokens?: number };

type GoogleLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
type StandardLevel = "minimal" | "low" | "medium" | "high";

export type GoogleRequest = {
  model: GoogleModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  apiKey: string;
  thinking: GoogleThinking;
  maxTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
};

// ---------------------------------------------------------------------------
// Reasoning

/** The standard level a reasoning level stands for on this model (its `thinkingLevelMap`). */
function resolveLevel(model: GoogleModel, level: string): StandardLevel {
  const mapped = model.thinkingLevelMap?.[level as "low"];
  const resolved = typeof mapped === "string" ? mapped.toLowerCase() : level;
  if (
    resolved === "minimal" ||
    resolved === "low" ||
    resolved === "medium" ||
    resolved === "high"
  )
    return resolved;
  throw new Error(
    `Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${String(mapped)}`,
  );
}

/** Gemini 3 Pro/Flash, Gemini 4 and later, the "latest" aliases and Gemma 4 take `thinkingLevel`, older models a budget. */
function usesThinkingLevel(model: GoogleModel): boolean {
  const id = model.id.toLowerCase();
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === "gemini-flash-latest" ||
    id === "gemini-flash-lite-latest" ||
    /gemma-?4/.test(id)
  );
}

const toGoogleLevel = (level: StandardLevel) =>
  level.toUpperCase() as GoogleLevel;

/** Thinking budgets of the Gemini 2.5 models; -1 lets the model decide. */
function thinkingBudget(model: GoogleModel, level: StandardLevel): number {
  const budgets = model.id.includes("2.5-pro")
    ? { minimal: 128, high: 32768 }
    : model.id.includes("2.5-flash-lite")
      ? { minimal: 512, high: 24576 }
      : model.id.includes("2.5-flash")
        ? { minimal: 128, high: 24576 }
        : undefined;
  if (!budgets) return -1;
  return { ...budgets, low: 2048, medium: 8192 }[level];
}

/** Request options for a reasoning level and output cap, resolved like pi-ai's streamSimple. */
export function googleSimpleOptions(
  request: {
    model: GoogleModel;
    systemPrompt?: string;
    tools?: ToolDefinition[];
    messages: TranscriptMessage[];
  },
  options: { reasoning?: string; maxTokens?: number },
): { thinking: GoogleThinking; maxTokens: number } {
  const { maxTokens } = simpleOptions(request, {
    maxTokens: options.maxTokens,
  });
  const clamped = options.reasoning
    ? clampThinkingLevel(request.model, options.reasoning)
    : "off";
  if (clamped === "off") return { thinking: { enabled: false }, maxTokens };
  const level = resolveLevel(request.model, clamped);
  return {
    thinking: usesThinkingLevel(request.model)
      ? { enabled: true, level: toGoogleLevel(level) }
      : { enabled: true, budgetTokens: thinkingBudget(request.model, level) },
    maxTokens,
  };
}

/** What a reasoning model gets when thinking is off: no budget, or its lowest level when it cannot turn thinking off. */
function disabledThinking(model: GoogleModel): Record<string, unknown> {
  if (!usesThinkingLevel(model)) return { thinkingBudget: 0 };
  const fallback = clampThinkingLevel(model, "off");
  if (fallback === "off") return { thinkingBudget: 0 };
  return { thinkingLevel: toGoogleLevel(resolveLevel(model, fallback)) };
}

// ---------------------------------------------------------------------------
// Request

type Part = Record<string, unknown>;
type Content = { role: "user" | "model"; parts: Part[] };

function geminiMajorVersion(id: string): number | undefined {
  const match = id.toLowerCase().match(/^gemini(?:-live)?-(\d+)/);
  return match ? Number.parseInt(match[1]!, 10) : undefined;
}

/** Gemini 3+ (and Claude or gpt-oss behind Google) needs ids on function calls and responses. */
function requiresToolCallId(id: string): boolean {
  const major = geminiMajorVersion(id);
  return (
    id.startsWith("claude-") ||
    id.startsWith("gpt-oss-") ||
    (major !== undefined && major >= 3)
  );
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Signatures are replayed only to the model that made them, and only when they are base64. */
function replaySignature(
  sameModel: boolean,
  signature: string | undefined,
): string | undefined {
  return sameModel &&
    signature &&
    signature.length % 4 === 0 &&
    BASE64.test(signature)
    ? signature
    : undefined;
}

export function convertMessages(
  model: GoogleModel,
  messages: TranscriptMessage[],
): Content[] {
  const contents: Content[] = [];
  const withIds = requiresToolCallId(model.id);
  // Gemini 3+ takes images inside a function response; older Gemini needs a user turn.
  const major = geminiMajorVersion(model.id);
  const imagesInResponse = major === undefined || major >= 3;
  const vision = model.input.includes("image");
  const transformed = transformMessages(
    messages,
    model,
    GOOGLE_API,
    withIds
      ? (id) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
      : undefined,
  );
  for (const message of transformed) {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        contents.push({
          role: "user",
          parts: [{ text: sanitizeSurrogates(message.content) }],
        });
        continue;
      }
      const parts = message.content.map((item) =>
        item.type === "text"
          ? { text: sanitizeSurrogates(item.text) }
          : { inlineData: { mimeType: item.mimeType, data: item.data } },
      );
      if (parts.length > 0) contents.push({ role: "user", parts });
    } else if (message.role === "assistant") {
      const parts: Part[] = [];
      const sameModel =
        message.provider === model.provider && message.model === model.id;
      for (const block of message.content) {
        if (block.type === "text") {
          const signature = replaySignature(sameModel, block.textSignature);
          // An empty part is kept when it carries the signature Gemini needs back.
          if ((!block.text || block.text.trim() === "") && !signature) continue;
          parts.push({
            text: sanitizeSurrogates(block.text),
            ...(signature && { thoughtSignature: signature }),
          });
        } else if (block.type === "thinking") {
          if (sameModel) {
            const signature = replaySignature(
              sameModel,
              block.thinkingSignature,
            );
            if ((!block.thinking || block.thinking.trim() === "") && !signature)
              continue;
            parts.push({
              thought: true,
              text: sanitizeSurrogates(block.thinking),
              ...(signature && { thoughtSignature: signature }),
            });
          } else if (block.thinking && block.thinking.trim() !== "")
            parts.push({ text: sanitizeSurrogates(block.thinking) });
        } else if (block.type === "toolCall") {
          const signature = replaySignature(sameModel, block.thoughtSignature);
          parts.push({
            functionCall: {
              name: block.name,
              args: block.arguments ?? {},
              ...(withIds ? { id: block.id } : {}),
            },
            ...(signature && { thoughtSignature: signature }),
          });
        }
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else {
      const text = message.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const images = vision
        ? message.content.filter((c) => c.type === "image")
        : [];
      const hasText = text.trim().length > 0;
      const value = hasText
        ? sanitizeSurrogates(text)
        : images.length > 0
          ? "(see attached image)"
          : "";
      const imageParts = images.map((image) => ({
        inlineData: { mimeType: image.mimeType, data: image.data },
      }));
      const response: Part = {
        functionResponse: {
          name: message.toolName,
          response: message.isError ? { error: value } : { output: value },
          ...(images.length > 0 && imagesInResponse && { parts: imageParts }),
          ...(withIds ? { id: message.toolCallId } : {}),
        },
      };
      // Consecutive function responses share one user turn.
      const last = contents.at(-1);
      if (last?.role === "user" && last.parts.some((p) => p.functionResponse))
        last.parts.push(response);
      else contents.push({ role: "user", parts: [response] });
      if (images.length > 0 && !imagesInResponse)
        contents.push({
          role: "user",
          parts: [{ text: "Tool result image:" }, ...imageParts],
        });
    }
  }
  return contents;
}

/** Keywords whose values map names to subschemas, so their keys are not keywords. */
const NAME_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);
/** Keywords holding a subschema or a list of them. */
const SUBSCHEMAS = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "items",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

/** Gemini ignores `const` in a JSON schema but honors `enum`, so string and number constants become one-value enums. */
function constAsEnum(schema: unknown, nameMap = false): unknown {
  if (Array.isArray(schema)) return schema.map((item) => constAsEnum(item));
  if (typeof schema !== "object" || schema === null) return schema;
  const result: Record<string, unknown> = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      nameMap || SUBSCHEMAS.has(key)
        ? constAsEnum(value)
        : NAME_MAPS.has(key)
          ? constAsEnum(value, true)
          : value,
    ]),
  );
  if (!nameMap && "const" in result && result.enum === undefined) {
    const value = result.const;
    if (typeof value === "string" || typeof value === "number") {
      delete result.const;
      result.enum = [value];
    }
  }
  return result;
}

/** The request body, as the SDK sends pi-ai's parameters. */
export function buildGoogleParams(
  request: GoogleRequest,
): Record<string, unknown> {
  const { model } = request;
  const contents = convertMessages(model, request.messages);
  if (contents.length === 0) throw new Error("contents are required");
  const generationConfig: Record<string, unknown> = {};
  if (request.maxTokens !== undefined)
    generationConfig.maxOutputTokens = request.maxTokens;
  if (request.thinking.enabled && model.reasoning) {
    const config: Record<string, unknown> = { includeThoughts: true };
    if (request.thinking.level !== undefined)
      config.thinkingLevel = request.thinking.level;
    else if (request.thinking.budgetTokens !== undefined)
      config.thinkingBudget = request.thinking.budgetTokens;
    generationConfig.thinkingConfig = config;
  } else if (model.reasoning && !request.thinking.enabled)
    generationConfig.thinkingConfig = disabledThinking(model);
  const params: Record<string, unknown> = { contents, generationConfig };
  if (request.systemPrompt)
    params.systemInstruction = {
      parts: [{ text: sanitizeSurrogates(request.systemPrompt) }],
      role: "user",
    };
  if (request.tools && request.tools.length > 0)
    params.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parametersJsonSchema: constAsEnum(tool.parameters),
        })),
      },
    ];
  return params;
}

function requestTarget(request: GoogleRequest) {
  const base = request.model.baseUrl.replace(/\/$/, "");
  const id = request.model.id;
  if (!id || id.includes("..") || id.includes("?") || id.includes("&"))
    throw new Error("invalid model parameter");
  const path =
    id.startsWith("models/") || id.startsWith("tunedModels/")
      ? id
      : `models/${id}`;
  return {
    url: `${base}/${path}:streamGenerateContent?alt=sse`,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": request.userAgent ?? runtimeUserAgent(),
      ...request.model.headers,
      "x-goog-api-key": request.apiKey,
    },
  };
}

// ---------------------------------------------------------------------------
// Stream

/** Event separators, as the SDK splits the stream. */
const DELIMITERS = ["\n\n", "\r\r", "\r\n\r\n"] as const;

/**
 * The JSON payloads of a Gemini stream, split as @google/genai 2.21 does: an
 * event ends at a blank line, only a `data:` event counts (its text after the
 * prefix, trimmed), text left over at the end is an error, and a read that is
 * itself a JSON error object fails the stream.
 */
export async function* readGooglePayloads(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = watchedReader(body);
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (buffer.trim().length > 0)
          throw new Error("Incomplete JSON segment at the end");
        return;
      }
      const text = decoder.decode(value, { stream: true });
      // An error body sent in place of events arrives as plain JSON.
      if (startsWithBrace(text)) streamErrorCheck(text);
      buffer += text;
      // The next index of each separator at or after `start`, found once and
      // searched again only after `start` passes it, so a read holding many
      // events is split in linear time instead of rescanning the rest.
      const next = DELIMITERS.map((delimiter) => buffer.indexOf(delimiter));
      let start = 0;
      for (;;) {
        let end = -1;
        let length = 0;
        for (let d = 0; d < DELIMITERS.length; d++) {
          if (next[d] !== -1 && next[d]! < start)
            next[d] = buffer.indexOf(DELIMITERS[d]!, start);
          const index = next[d]!;
          if (index !== -1 && (end === -1 || index < end)) {
            end = index;
            length = DELIMITERS[d]!.length;
          }
        }
        if (end === -1) break;
        const event = buffer.slice(start, end).trim();
        start = end + length;
        if (event.startsWith("data:")) yield event.slice(5).trim();
      }
      buffer = start === 0 ? buffer : buffer.slice(start);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function startsWithBrace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // JSON whitespace: space, tab, line feed, carriage return.
    if (code === 32 || code === 9 || code === 10 || code === 13) continue;
    return code === 123;
  }
  return false;
}

/** Fails the stream, as the SDK does, when a read is a JSON object with an HTTP error code. */
function streamErrorCheck(text: string) {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    return;
  }
  if (!json || typeof json !== "object" || !("error" in json)) return;
  const code = json.error?.code;
  if (code >= 400 && code < 600)
    throw new ProviderError(
      `got status: ${json.error?.status}. ${JSON.stringify(json)}`,
      code,
    );
}

const ERROR_FINISH_REASONS = new Set([
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "SAFETY",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "IMAGE_OTHER",
  "RECITATION",
  "FINISH_REASON_UNSPECIFIED",
  "OTHER",
  "LANGUAGE",
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS",
  "NO_IMAGE",
]);

function mapStopReason(reason: string): AssistantMessage["stopReason"] {
  if (reason === "STOP") return "stop";
  if (reason === "MAX_TOKENS") return "length";
  if (ERROR_FINISH_REASONS.has(reason)) return "error";
  throw new Error(`Unhandled stop reason: ${reason}`);
}

/** Generated function call ids are unique within the process, as in pi-ai. */
let toolCallCounter = 0;

/** Streams one assistant turn from the Gemini API. Never throws: failures end in an `error` event. */
export async function* streamGoogle(
  request: GoogleRequest,
): AsyncGenerator<TransportEvent> {
  const { model, signal } = request;
  const startedAt = performance.now();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: GOOGLE_API,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  try {
    const params = buildGoogleParams(request);
    if (signal?.aborted) throw new Error("Request aborted");
    let response: Response;
    try {
      response = await postJson({
        ...requestTarget(request),
        body: params,
        signal,
        timeoutMs: request.timeoutMs,
        fetch: request.fetch,
        errorStyle: "google",
      });
    } catch (error) {
      if (error instanceof AbortedError) throw new Error("Request aborted");
      throw error;
    }
    if (!response.body) throw new Error("Response body is empty");
    let current: TextContent | ThinkingContent | undefined;
    const callIds = new Set<string>();
    const content = output.content;
    for await (const payload of readGooglePayloads(response.body)) {
      const chunk = JSON.parse(payload) as Record<string, any>;
      output.responseId ||= chunk.responseId;
      const candidate = chunk.candidates?.[0];
      const parts = candidate?.content?.parts;
      if (parts)
        for (const part of parts) {
          if (part.text !== undefined) {
            const thinking = part.thought === true;
            if (
              !current ||
              (thinking ? current.type !== "thinking" : current.type !== "text")
            ) {
              current = thinking
                ? {
                    type: "thinking",
                    thinking: "",
                    thinkingSignature: undefined,
                  }
                : { type: "text", text: "" };
              content.push(current);
            }
            const signature = part.thoughtSignature;
            const hasSignature =
              typeof signature === "string" && signature.length > 0;
            if (current.type === "thinking") {
              current.thinking += part.text;
              if (hasSignature) current.thinkingSignature = signature;
              yield { type: "thinking_delta", delta: part.text };
            } else {
              current.text += part.text;
              if (hasSignature) current.textSignature = signature;
              yield { type: "text_delta", delta: part.text };
            }
          }
          if (part.functionCall) {
            current = undefined;
            const call = part.functionCall;
            const provided = call.id;
            // A call without an id, or reusing one, gets a generated id.
            const id =
              !provided || callIds.has(provided)
                ? `${call.name}_${Date.now()}_${++toolCallCounter}`
                : provided;
            callIds.add(id);
            const toolCall: ToolCall = {
              type: "toolCall",
              id,
              name: call.name || "",
              arguments: call.args ?? {},
              ...(part.thoughtSignature && {
                thoughtSignature: part.thoughtSignature,
              }),
            };
            content.push(toolCall);
          }
        }
      if (candidate?.finishReason) {
        output.rawStopReason = candidate.finishReason;
        output.stopReason = mapStopReason(candidate.finishReason);
        if (
          output.stopReason === "stop" &&
          content.some((block) => block.type === "toolCall")
        )
          output.stopReason = "toolUse";
      }
      const usage = chunk.usageMetadata;
      if (usage) {
        const cached = usage.cachedContentTokenCount || 0;
        const thoughts = usage.thoughtsTokenCount || 0;
        output.usage = {
          input: (usage.promptTokenCount || 0) - cached,
          output: (usage.candidatesTokenCount || 0) + thoughts,
          cacheRead: cached,
          cacheWrite: 0,
          reasoning: thoughts,
          totalTokens: usage.totalTokenCount || 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        calculateCost(model, output.usage);
      }
    }
    if (signal?.aborted) throw new Error("Request was aborted");
    if (output.stopReason === "pending")
      throw new ProviderError("Google stream ended without a finish reason");
    if (output.stopReason === "aborted" || output.stopReason === "error")
      throw new Error(
        output.rawStopReason
          ? `Provider stopped with: ${output.rawStopReason}`
          : "An unknown error occurred",
      );
    output.durationMs = elapsed(startedAt);
    yield {
      type: "done",
      reason: output.stopReason as "stop" | "length" | "toolUse",
      message: output,
    };
  } catch (error) {
    output.stopReason = signal?.aborted ? "aborted" : "error";
    if (!(signal?.aborted ?? false) && unavailable(error))
      unavailableOutputs.set(output, retryHint(error));
    output.errorMessage = formatProviderError(error);
    output.durationMs = elapsed(startedAt);
    yield { type: "error", reason: output.stopReason, error: output };
  }
}
