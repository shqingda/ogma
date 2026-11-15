// Pieces every transport shares: the model description, reasoning levels and
// the output budget, transcript preparation, tool-argument parsing and cost.
// Each follows pi-ai 1.5.2 so requests and replays match it exactly.
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ThinkingLevel,
  ToolCall,
  ToolDefinition,
  TranscriptMessage,
  Usage,
} from "../types.ts";

/** Prices in dollars per million tokens. */
export type TokenRates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** The model fields transports read. */
export type TransportModel = {
  id: string;
  provider: string;
  /** The wire API, e.g. "openai-completions" or "openai-responses". */
  api?: string;
  baseUrl: string;
  reasoning: boolean;
  /** Per level: the value to send, or null when the level is unsupported. */
  thinkingLevelMap?: Partial<Record<"off" | ThinkingLevel, string | null>>;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  /** Rates, with higher `tiers` once a request's input passes a threshold. */
  cost: TokenRates & {
    tiers?: readonly (TokenRates & { inputTokensAbove: number })[];
  };
  headers?: Record<string, string>;
};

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

export function supportedThinkingLevels(model: TransportModel): string[] {
  if (!model.reasoning) return ["off"];
  return LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** The supported level nearest to `level`, preferring higher ones. */
export function clampThinkingLevel(
  model: TransportModel,
  level: string,
): string {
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
            : block.type === "providerBlock"
              ? json(block.block).length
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
  model: TransportModel,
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
  request: {
    model: TransportModel;
    systemPrompt?: string;
    tools?: ToolDefinition[];
    messages: TranscriptMessage[];
  },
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
// Transcript

/** Removes unpaired UTF-16 surrogates, which many providers reject in JSON. */
export function sanitizeSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}

/** A short, stable hash for shortening ids. */
export function shortHash(text: string): string {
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
 * cannot see them, thinking from other models is dropped, tool call ids from
 * other models go through `normalizeId`, failed turns are skipped, and tool
 * calls left without a result get an error result.
 */
export function transformMessages(
  messages: TranscriptMessage[],
  model: TransportModel,
  api: string,
  normalizeId?: (id: string, source: AssistantMessage) => string,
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
    const source = message;
    const same =
      source.provider === model.provider &&
      source.api === api &&
      source.model === model.id;
    const content = source.content.flatMap(
      (block): AssistantMessage["content"] => {
        if (block.type === "thinking") {
          if (!same) return [];
          if (block.redacted || block.thinkingSignature) return [block];
          if (!block.thinking || block.thinking.trim() === "") return [];
          return [block];
        }
        if (block.type === "text")
          return [same ? block : { type: "text", text: block.text }];
        // A provider's own blocks replay only to the API that made them.
        if (block.type === "providerBlock")
          return block.api === api && source.provider === model.provider
            ? [block]
            : [];
        let call: ToolCall = block;
        if (
          call.caller &&
          (source.api !== api || source.provider !== model.provider)
        ) {
          call = { ...call };
          delete call.caller;
        }
        if (!same && call.thoughtSignature) {
          call = { ...call };
          delete call.thoughtSignature;
        }
        if (!same && normalizeId) {
          const id = normalizeId(call.id, source);
          if (id !== call.id) {
            idMap.set(call.id, id);
            call = { ...call, id };
          }
        }
        return [call];
      },
    );
    return { ...source, content };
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

/** JSON.parse, retried once on the repaired text when that differs. */
export function parseJsonWithRepair(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const repaired = repairJson(text);
    if (repaired === text) throw error;
    return JSON.parse(repaired);
  }
}

/** Parses a finished call's arguments; malformed text gives `{}` and an explanation. */
export function parseToolArguments(
  text: string,
): Pick<ToolCall, "arguments" | "argumentsError"> {
  if (!text?.trim()) return { arguments: {} };
  try {
    const parsed = parseJsonWithRepair(text);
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
// Usage and turn bookkeeping

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Fills `usage.cost` from the model's rates, using the highest tier the input passes. */
export function calculateCost(model: TransportModel, usage: Usage): void {
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  let rates: TokenRates = model.cost;
  let matched = -1;
  for (const tier of model.cost.tiers ?? [])
    if (
      inputTokens > tier.inputTokensAbove &&
      tier.inputTokensAbove > matched
    ) {
      rates = tier;
      matched = tier.inputTokensAbove;
    }
  const cost = usage.cost as Usage["cost"] & { totalFromProvider?: boolean };
  // Anthropic charges twice the base input rate for one-hour cache writes.
  const longWrite = usage.cacheWrite1h ?? 0;
  const shortWrite = usage.cacheWrite - longWrite;
  cost.input = (rates.input / 1_000_000) * usage.input;
  cost.output = (rates.output / 1_000_000) * usage.output;
  cost.cacheRead = (rates.cacheRead / 1_000_000) * usage.cacheRead;
  cost.cacheWrite =
    (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1_000_000;
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  cost.totalFromProvider = false;
}

export function runtimeUserAgent(): string {
  return `ogma (${process.platform}; node/${process.version}; ${process.arch})`;
}

/** Whole milliseconds since `startedAt`, on the monotonic clock. */
export function elapsed(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}
