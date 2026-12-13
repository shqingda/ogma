// The Anthropic Messages API over fetch + SSE, with an API key or a bearer
// token (ANTHROPIC_AUTH_TOKEN).
//
// Builds the same request as pi-ai 1.5.2's anthropic-messages transport sends
// through the Anthropic SDK and parses the event stream into the same
// assistant message: prompt-cache markers, adaptive or budgeted thinking,
// mid-conversation effort markers, server-side model fallbacks and message
// threads (a session's next request continues the previous reply on the
// server instead of resending the conversation).
//
// Left out, because Ogma never sends them: mid-conversation system messages
// and tool changes, tools with constrained sampling (strict tools and their
// downgrade), tool choice, metadata and temperature. Ogma does not support
// Claude subscription tokens (they need the Claude Code identity) or workload
// identity federation; see resolveAnthropicAuth.
//
// 导读：`buildAnthropicParams` 生成请求，`readMessageEvents` 逐条读出事件，
// `streamAnthropic` 把事件拼成一条助手消息。
import type {
  AssistantMessage,
  Diagnostic,
  ImageContent,
  TextContent,
  ThinkingLevel,
  ToolCall,
  ToolDefinition,
  ToolResultMessage,
  TranscriptMessage,
  TransportEvent,
} from "../types.ts";
import { readServerSentEvents } from "./sse.ts";
import {
  AbortedError,
  ProviderError,
  postJson,
  withCauseDetail,
  withRetries,
  unavailable,
  unavailableOutputs,
} from "./http.ts";
import {
  calculateCost,
  clampMaxTokensToContext,
  elapsed,
  emptyUsage,
  estimateInputTokens,
  parseJsonWithRepair,
  parseToolArguments,
  runtimeUserAgent,
  sanitizeSurrogates,
  shortHash,
  transformMessages,
  type TokenRates,
  type TransportModel,
} from "./shared.ts";

export const ANTHROPIC_API = "anthropic-messages";
const ANTHROPIC_VERSION = "2023-06-01";

/** Compatibility switches; unset ones take pi-ai's defaults. */
export type AnthropicCompat = {
  supportsEagerToolInputStreaming?: boolean;
  supportsLongCacheRetention?: boolean;
  sendSessionAffinityHeaders?: boolean;
  sessionAffinityFormat?: "openrouter";
  supportsCacheControlOnTools?: boolean;
  supportsTemperature?: boolean;
  allowEmptySignature?: boolean;
  supportsStrictTools?: boolean;
  supportsMidConvoSystemMessages?: boolean;
  supportsMidConvoToolChanges?: boolean;
  supportsMessageThreads?: boolean;
  /** Adaptive thinking with an effort level instead of a token budget. */
  forceAdaptiveThinking?: boolean;
  /** Effort is set per reply by system markers in the conversation. */
  supportsMidConvoEffort?: boolean;
  /** Models the server may answer with instead, and their rates. */
  allowedFallbackModels?: {
    provider: string;
    model: string;
    cost: TokenRates;
  }[];
};

export type AnthropicModel = TransportModel & { compat?: AnthropicCompat };

export type AnthropicRequest = {
  model: AnthropicModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  /** An API key (`x-api-key`) or a bearer token (`Authorization`). */
  auth: { apiKey: string } | { bearer: string };
  /** False sends thinking disabled where the model allows it. */
  thinkingEnabled: boolean;
  /** The adaptive-thinking effort. */
  effort?: string;
  /** The thinking budget of models without adaptive thinking. */
  thinkingBudgetTokens?: number;
  maxTokens?: number;
  sessionId?: string;
  signal?: AbortSignal;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
  /**
   * Run Ogma's codemode as Anthropic programmatic tool calling: code runs in
   * Anthropic's code execution container and calls Ogma's tools. Ignored
   * where the endpoint and model do not support it (see `supportsNativeCodemode`).
   */
  codeExecution?: boolean;
};

type Block = Record<string, any>;
type WireMessage = {
  role: string;
  content: string | Block[];
  [key: string]: unknown;
};
type Params = Record<string, any> & { messages: WireMessage[] };

const FINE_GRAINED_TOOL_STREAMING_BETA =
  "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MID_CONVERSATION_OUTPUT_CONFIG_BETA =
  "mid-conversation-output-config-2026-07-01";
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";
const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";
const MESSAGE_THREADS_BETA = "message-threads-2026-08-12";
const CACHE_CONTROL = { type: "ephemeral" } as const;
/** Programmatic tool calling: the code execution version and its caller tag. */
const CODE_EXECUTION = "code_execution_20260120";
const CODE_EXECUTION_TOOL = { type: CODE_EXECUTION, name: "code_execution" };
// The models Anthropic documents for programmatic tool calling.
const PROGRAMMATIC_MODELS =
  /^claude-(?:fable-5|mythos-5|mythos-preview|opus-5|sonnet-5|haiku-5-5|opus-4-[5-8]|sonnet-4-[56])/;

/** True when this model runs codemode natively: Anthropic's own API and a model with programmatic tool calling. */
export function supportsNativeCodemode(model: {
  api?: string;
  provider: string;
  baseUrl: string;
  id: string;
}) {
  return (
    (model.api ?? ANTHROPIC_API) === ANTHROPIC_API &&
    model.provider === "anthropic" &&
    model.baseUrl.includes("api.anthropic.com") &&
    PROGRAMMATIC_MODELS.test(model.id)
  );
}

const programmatic = (call: ToolCall) =>
  !!call.caller && call.caller.type !== "direct";

/** A code execution result as plain text, for history replayed without native code execution. */
function codeResultText(block: Record<string, any>): string | undefined {
  if (typeof block.type !== "string" || !block.type.endsWith("_tool_result"))
    return undefined;
  const result = block.content ?? {};
  const parts = [
    typeof result.stdout === "string" && result.stdout
      ? result.stdout
      : undefined,
    typeof result.stderr === "string" && result.stderr
      ? `stderr: ${result.stderr}`
      : undefined,
    typeof result.error_code === "string"
      ? `error: ${result.error_code}`
      : undefined,
  ].filter(Boolean);
  return `[Code execution output]\n${parts.join("\n") || "(no output)"}`;
}
const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";

/**
 * Declared after the tools when the model takes tool changes inline: Anthropic
 * adds hidden scaffolding for them, and declaring this never-active tool from
 * the first request keeps that scaffolding in the cached prefix.
 */
const DEFERRED_TOOL_PLACEHOLDER = {
  name: "__pi_deferred_placeholder__",
  description: "Reserved placeholder. Never available. Never call this.",
  input_schema: { type: "object", properties: {}, required: [] },
  defer_loading: true,
};

type ResolvedCompat = {
  supportsEagerToolInputStreaming: boolean;
  sendSessionAffinityHeaders: boolean;
  sessionAffinityFormat?: "openrouter";
  supportsCacheControlOnTools: boolean;
  allowEmptySignature: boolean;
  supportsMidConvoSystemMessages: boolean;
  supportsMidConvoToolChanges: boolean;
  supportsMessageThreads: boolean;
};

function resolveCompat(model: AnthropicModel): ResolvedCompat {
  const compat = model.compat ?? {};
  const openRouter =
    model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai");
  return {
    supportsEagerToolInputStreaming:
      compat.supportsEagerToolInputStreaming ?? true,
    sendSessionAffinityHeaders: compat.sendSessionAffinityHeaders ?? openRouter,
    sessionAffinityFormat:
      compat.sessionAffinityFormat ?? (openRouter ? "openrouter" : undefined),
    supportsCacheControlOnTools: compat.supportsCacheControlOnTools ?? true,
    allowEmptySignature: compat.allowEmptySignature ?? false,
    supportsMidConvoSystemMessages:
      compat.supportsMidConvoSystemMessages ?? false,
    supportsMidConvoToolChanges: compat.supportsMidConvoToolChanges ?? false,
    // Gateways that drop unknown fields would turn a `continue` into a request
    // without the earlier conversation, so only Anthropic's own endpoint.
    supportsMessageThreads:
      compat.supportsMessageThreads ??
      (model.provider === "anthropic" &&
        model.baseUrl.includes("api.anthropic.com")),
  };
}

// ---------------------------------------------------------------------------
// Request options

const THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};
const MIN_ANSWER_TOKENS = 1024;

/** The adaptive-thinking effort for a level: the model's own mapping, else the nearest effort. */
function effortForLevel(model: AnthropicModel, level: ThinkingLevel): string {
  const mapped = model.thinkingLevelMap?.[level];
  if (typeof mapped === "string") return mapped;
  if (level === "minimal" || level === "low") return "low";
  if (level === "medium") return "medium";
  return "high";
}

/** Thinking and output options for a reasoning level, resolved like pi-ai's streamSimple. */
export function anthropicSimpleOptions(
  request: {
    model: AnthropicModel;
    systemPrompt?: string;
    tools?: ToolDefinition[];
    messages: TranscriptMessage[];
  },
  options: { reasoning?: ThinkingLevel; maxTokens?: number },
): Pick<
  AnthropicRequest,
  "thinkingEnabled" | "effort" | "thinkingBudgetTokens" | "maxTokens"
> {
  const { model } = request;
  const input = estimateInputTokens(
    request.systemPrompt,
    request.tools,
    request.messages,
  );
  const maxTokens = clampMaxTokensToContext(
    model,
    input,
    options.maxTokens ?? model.maxTokens,
  );
  const level = options.reasoning;
  if (!level) return { thinkingEnabled: false, maxTokens };
  if (model.compat?.forceAdaptiveThinking === true)
    return {
      thinkingEnabled: true,
      effort: effortForLevel(model, level),
      maxTokens,
    };
  // Older models: a token budget that shares max_tokens with the answer.
  let budget =
    THINKING_BUDGETS[level === "xhigh" || level === "max" ? "high" : level]!;
  const ceiling = Math.min(maxTokens + budget, model.maxTokens);
  if (ceiling <= budget)
    budget = Math.min(budget, Math.max(0, ceiling - MIN_ANSWER_TOKENS));
  const fitted = clampMaxTokensToContext(model, input, ceiling);
  return {
    thinkingEnabled: true,
    maxTokens: fitted,
    thinkingBudgetTokens: Math.min(
      budget,
      Math.max(0, fitted - MIN_ANSWER_TOKENS),
    ),
  };
}

// ---------------------------------------------------------------------------
// Messages

function imageBlock(image: ImageContent): Block {
  return {
    type: "image",
    source: { type: "base64", media_type: image.mimeType, data: image.data },
  };
}

/** Tool result content: a string when it is only text, else blocks with a text first. */
function resultContent(
  content: (TextContent | ImageContent)[],
): string | Block[] {
  if (!content.some((c) => c.type === "image"))
    return sanitizeSurrogates(
      content.map((c) => (c as TextContent).text).join("\n"),
    );
  const blocks = content.map((c) =>
    c.type === "text"
      ? { type: "text", text: sanitizeSurrogates(c.text) }
      : imageBlock(c),
  );
  if (!blocks.some((b) => b.type === "text"))
    blocks.unshift({ type: "text", text: "(see attached image)" });
  return blocks;
}

/** Images of an error result move after the turn's results: Anthropic accepts only text in error results. */
function splitErrorImages(message: ToolResultMessage) {
  if (!message.isError) return undefined;
  const images = message.content.filter(
    (c): c is ImageContent => c.type === "image",
  );
  if (images.length === 0) return undefined;
  const content: (TextContent | ImageContent)[] = [];
  let previousWasPlaceholder = false;
  for (const block of message.content) {
    if (block.type === "image") {
      if (!previousWasPlaceholder)
        content.push({ type: "text", text: ERROR_TOOL_IMAGE_PLACEHOLDER });
      previousWasPlaceholder = true;
      continue;
    }
    content.push(block);
    previousWasPlaceholder = block.text === ERROR_TOOL_IMAGE_PLACEHOLDER;
  }
  return {
    content,
    caption: `Images from the error result of tool call ${message.toolCallId} (${message.toolName}):`,
    images,
  };
}

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * The wire messages for a transformed transcript. With `managedProvider`,
 * also returns the effort each of that provider's earlier replies ran at.
 */
function convertMessages(
  messages: TranscriptMessage[],
  cacheControl: typeof CACHE_CONTROL | undefined,
  allowEmptySignature: boolean,
  managedProvider?: string,
  native = false,
): {
  messages: WireMessage[];
  levels: Map<number, string>;
  /** The container of a code execution run waiting for these tool results. */
  container?: string;
} {
  const out: WireMessage[] = [];
  const levels = new Map<number, string>();
  // A reply whose code called tools replays natively only when the code could
  // go on: its results are the end of the conversation (being sent now) or the
  // next reply continued it. A message between them (the user steering, a
  // stopped turn) ended the run, and the API accepts nothing but results there,
  // so those calls replay as direct calls instead.
  const nativeReplies = new Set<number>();
  const programmaticCalls = new Set<string>();
  let container: string | undefined;
  if (native)
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      if (message.role !== "assistant") continue;
      const calls = message.content.filter(
        (block): block is ToolCall =>
          block.type === "toolCall" && programmatic(block),
      );
      if (calls.length === 0) {
        nativeReplies.add(i);
        continue;
      }
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === "toolResult") j++;
      if (j < messages.length && messages[j]!.role !== "assistant") continue;
      nativeReplies.add(i);
      for (const call of calls) programmaticCalls.add(call.id);
      if (j === messages.length) container = message.container;
    }
  // Server tool runs replayed natively; another run's result becomes text.
  const nativeRuns = new Set<unknown>();
  for (const i of nativeReplies) {
    const message = messages[i] as AssistantMessage;
    for (const block of message.content)
      if (
        block.type === "providerBlock" &&
        block.block.type === "server_tool_use"
      )
        nativeRuns.add(block.block.id);
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (message.content.trim().length > 0)
          out.push({
            role: "user",
            content: sanitizeSurrogates(message.content),
          });
        continue;
      }
      const blocks = message.content
        .map((item) =>
          item.type === "text"
            ? { type: "text", text: sanitizeSurrogates(item.text) }
            : imageBlock(item),
        )
        .filter((b) => b.type !== "text" || b.text.trim().length > 0);
      if (blocks.length > 0) out.push({ role: "user", content: blocks });
    } else if (message.role === "assistant") {
      const blocks: Block[] = [];
      const nativeReply = nativeReplies.has(i);
      for (const block of message.content) {
        if (block.type === "providerBlock") {
          const result = codeResultText(block.block);
          if (
            nativeReply &&
            (result === undefined || nativeRuns.has(block.block.tool_use_id))
          )
            blocks.push(block.block);
          else {
            // Without the run, its output stays readable; its call does not.
            if (result) blocks.push({ type: "text", text: result });
          }
          continue;
        }
        if (block.type === "text") {
          if (block.text.trim().length === 0) continue;
          blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
        } else if (block.type === "thinking") {
          if (block.redacted) {
            blocks.push({
              type: "redacted_thinking",
              data: block.thinkingSignature,
            });
            continue;
          }
          const signature = block.thinkingSignature;
          const signed = !!signature && signature.trim().length > 0;
          if (block.thinking.trim().length === 0 && !signed) continue;
          // Unsigned thinking (an aborted stream) is replayed as text, unless
          // the endpoint accepts an empty signature.
          blocks.push(
            signed
              ? {
                  type: "thinking",
                  thinking: sanitizeSurrogates(block.thinking),
                  signature,
                }
              : allowEmptySignature
                ? {
                    type: "thinking",
                    thinking: sanitizeSurrogates(block.thinking),
                    signature: "",
                  }
                : { type: "text", text: sanitizeSurrogates(block.thinking) },
          );
        } else
          blocks.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.arguments ?? {},
            ...(nativeReply && programmatic(block)
              ? { caller: block.caller }
              : {}),
          });
      }
      if (blocks.length === 0) continue;
      if (
        managedProvider !== undefined &&
        message.api === ANTHROPIC_API &&
        message.provider === managedProvider &&
        message.providerThinkingLevel !== undefined &&
        EFFORTS.has(message.providerThinkingLevel)
      )
        levels.set(out.length, message.providerThinkingLevel);
      out.push({ role: "assistant", content: blocks });
    } else {
      // Consecutive results go in one user message, error-result images last.
      const results: Block[] = [];
      const errorImages: Block[] = [];
      let j = i;
      for (; j < messages.length && messages[j]!.role === "toolResult"; j++) {
        const result = messages[j] as ToolResultMessage;
        if (programmaticCalls.has(result.toolCallId)) {
          // Code reads text only, and the message may hold nothing but results.
          const text = result.content
            .map((c) =>
              c.type === "text"
                ? c.text
                : "(image omitted: code reads text only)",
            )
            .join("\n");
          results.push({
            type: "tool_result",
            tool_use_id: result.toolCallId,
            content: sanitizeSurrogates(text),
            is_error: result.isError,
          });
          continue;
        }
        const split = splitErrorImages(result);
        results.push({
          type: "tool_result",
          tool_use_id: result.toolCallId,
          content: resultContent(split?.content ?? result.content),
          is_error: result.isError,
        });
        if (split)
          errorImages.push(
            { type: "text", text: split.caption },
            ...split.images.map(imageBlock),
          );
      }
      i = j - 1;
      out.push({ role: "user", content: [...results, ...errorImages] });
    }
  }
  // Cache the conversation up to its newest user message.
  const last = out.at(-1);
  if (
    cacheControl &&
    last &&
    (last.role === "user" || last.role === "system")
  ) {
    if (Array.isArray(last.content)) {
      const block = last.content.at(-1);
      if (
        block &&
        [
          "text",
          "image",
          "tool_result",
          "tool_addition",
          "tool_removal",
        ].includes(block.type)
      )
        block.cache_control = cacheControl;
    } else
      last.content = [
        { type: "text", text: last.content, cache_control: cacheControl },
      ];
  }
  return { messages: out, levels, container };
}

const normalizeToolCallId = (id: string) =>
  id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

function convertTools(
  tools: ToolDefinition[],
  eagerInputStreaming: boolean,
  cacheControl: typeof CACHE_CONTROL | undefined,
  codeExecution = false,
): Block[] {
  const converted = tools.map((tool, index) => {
    const schema = tool.parameters as Record<string, unknown>;
    // Shared definitions stay so $refs resolve; Anthropic rejects other root keywords.
    return {
      name: tool.name,
      description: tool.description,
      ...(eagerInputStreaming ? { eager_input_streaming: true } : {}),
      input_schema: {
        type: "object",
        properties: schema.properties ?? {},
        required: schema.required ?? [],
        ...(schema.$defs === undefined ? {} : { $defs: schema.$defs }),
        ...(schema.definitions === undefined
          ? {}
          : { definitions: schema.definitions }),
      },
      // Callable by the model and by its code.
      ...(codeExecution ? { allowed_callers: ["direct", CODE_EXECUTION] } : {}),
      ...(cacheControl && index === tools.length - 1
        ? { cache_control: cacheControl }
        : {}),
    };
  });
  // First, so the cache marker stays on the last tool.
  return codeExecution ? [CODE_EXECUTION_TOOL, ...converted] : converted;
}

function betaFeatures(
  model: AnthropicModel,
  compat: ResolvedCompat,
  request: AnthropicRequest,
  flags: { nativeToolChanges: boolean; messageThreads: boolean },
): string[] {
  // A configured anthropic-beta header replaces the computed list.
  let configured: string | undefined;
  for (const [name, value] of Object.entries(model.headers ?? {}))
    if (name.toLowerCase() === "anthropic-beta") configured = value;
  if (configured !== undefined)
    return [
      ...new Set(
        configured
          .split(",")
          .map((feature) => feature.trim())
          .filter((feature) => feature.length > 0),
      ),
    ];
  const features: string[] = [];
  if (
    (request.tools?.length ?? 0) > 0 &&
    !compat.supportsEagerToolInputStreaming
  )
    features.push(FINE_GRAINED_TOOL_STREAMING_BETA);
  if (
    model.reasoning &&
    request.thinkingEnabled &&
    model.compat?.forceAdaptiveThinking !== true
  )
    features.push(INTERLEAVED_THINKING_BETA);
  if ((model.compat?.allowedFallbackModels?.length ?? 0) > 0)
    features.push(SERVER_SIDE_FALLBACK_BETA);
  if (model.compat?.supportsMidConvoEffort === true)
    features.push(
      MID_CONVERSATION_OUTPUT_CONFIG_BETA,
      THINKING_BINDING_CONTROLS_BETA,
    );
  if (flags.nativeToolChanges) features.push(INLINE_TOOLS_BETA);
  if (flags.messageThreads) features.push(MESSAGE_THREADS_BETA);
  return [...new Set(features)];
}

/** The request body (with `betas`, which travel as a header) and the effort marked on this reply. */
export function buildAnthropicParams(
  request: AnthropicRequest,
  messageThreads: boolean,
): { params: Params; providerThinkingLevel?: string } {
  const { model } = request;
  const compat = resolveCompat(model);
  const tools = request.tools ?? [];
  const systemText = request.systemPrompt ?? "";
  const nativeToolChanges =
    compat.supportsMidConvoSystemMessages &&
    compat.supportsMidConvoToolChanges &&
    tools.length > 0;
  const thinkingDisabled =
    model.reasoning &&
    !request.thinkingEnabled &&
    model.thinkingLevelMap?.off !== null;
  // Effort cannot change between replies while thinking is disabled.
  const effortMessages =
    model.compat?.supportsMidConvoEffort === true && !thinkingDisabled;
  const native = !!request.codeExecution && supportsNativeCodemode(model);
  const converted = convertMessages(
    transformMessages(request.messages, model, ANTHROPIC_API, (id) =>
      normalizeToolCallId(id),
    ),
    CACHE_CONTROL,
    compat.allowEmptySignature,
    effortMessages ? model.provider : undefined,
    native,
  );
  const activeEffort = request.effort ?? "high";
  const betas = betaFeatures(model, compat, request, {
    nativeToolChanges,
    messageThreads,
  });
  let messages = converted.messages;
  if (effortMessages) {
    // A system marker before each earlier reply replays its effort; the last sets this one's.
    messages = [];
    converted.messages.forEach((message, index) => {
      const level = converted.levels.get(index);
      if (level !== undefined)
        messages.push({
          role: "system",
          content: [],
          output_config: { effort: level },
        });
      messages.push(message);
    });
    messages.push({
      role: "system",
      content: [],
      output_config: { effort: activeEffort },
    });
  }
  const params: Params = {
    model: model.id,
    messages,
    max_tokens: request.maxTokens ?? model.maxTokens,
    stream: true,
    ...(betas.length > 0 ? { betas } : {}),
  };
  if (systemText)
    params.system = [
      {
        type: "text",
        text: sanitizeSurrogates(systemText),
        cache_control: CACHE_CONTROL,
      },
    ];
  const toolCache = compat.supportsCacheControlOnTools
    ? CACHE_CONTROL
    : undefined;
  if (nativeToolChanges)
    params.tools = [
      ...convertTools(
        tools,
        compat.supportsEagerToolInputStreaming,
        toolCache,
        native,
      ),
      DEFERRED_TOOL_PLACEHOLDER,
    ];
  else if (tools.length > 0)
    params.tools = convertTools(
      tools,
      compat.supportsEagerToolInputStreaming,
      toolCache,
      native,
    );
  // A paused run continues only in its own container.
  if (native && converted.container) params.container = converted.container;
  if (thinkingDisabled) params.thinking = { type: "disabled" };
  else if (effortMessages) {
    // Adaptive thinking lets a prefix mismatch drop the block instead of failing.
    params.thinking = {
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    };
    // The top-level effort is cached with the prompt, so it stays fixed; "low"
    // because organizations may reject levels above their cap.
    params.output_config = { effort: "low" };
  } else if (model.reasoning && request.thinkingEnabled) {
    if (model.compat?.forceAdaptiveThinking === true) {
      params.thinking = { type: "adaptive", display: "summarized" };
      if (request.effort) params.output_config = { effort: request.effort };
    } else
      params.thinking = {
        type: "enabled",
        budget_tokens: request.thinkingBudgetTokens || 1024,
        display: "summarized",
      };
  }
  const fallbacks = model.compat?.allowedFallbackModels;
  if (fallbacks && fallbacks.length > 0)
    params.fallbacks = fallbacks.map((fallback) => ({ model: fallback.model }));
  return {
    params,
    providerThinkingLevel: effortMessages ? activeEffort : undefined,
  };
}

// ---------------------------------------------------------------------------
// Message threads

type ThreadState =
  { prefixCount: number; prefixHash: string; replyId: string } | "off";

/** Per session: where the next request can continue, or "off" once the endpoint rejected threads. */
const threadStates = new Map<string, ThreadState>();
const MAX_THREAD_STATES = 10_000;
/** Rejections of a `continue` that a new thread fixes. */
const NEW_THREAD_ERRORS = new Set([
  "thread_not_found",
  "thread_already_continued",
  "thread_continue_in_flight",
  "thread_fingerprint_mismatch",
]);

function setThreadState(sessionId: string, state: ThreadState) {
  // Re-inserted so the oldest session is dropped first past the cap.
  threadStates.delete(sessionId);
  threadStates.set(sessionId, state);
  if (threadStates.size > MAX_THREAD_STATES) {
    const oldest = threadStates.keys().next().value;
    if (oldest !== undefined) threadStates.delete(oldest);
  }
}

/** Forgets a session's thread, or every session's. */
export function clearThreadState(sessionId?: string) {
  if (sessionId === undefined) threadStates.clear();
  else threadStates.delete(sessionId);
}

/**
 * Hash of what a `continue` builds on: the fixed request settings and the
 * messages the server holds, normalized so equivalent messages hash alike
 * (cache markers move between requests; the newest user text is sent as a
 * block to carry one).
 */
function threadPrefixHash(
  model: AnthropicModel,
  params: Params,
  messages: WireMessage[],
): string {
  const settings = JSON.stringify([
    model.provider,
    model.baseUrl,
    params.model,
    params.system,
    params.tools,
    params.thinking,
    params.output_config,
    params.tool_choice,
    params.betas,
    params.fallbacks,
  ]);
  const conversation = JSON.stringify(messages, (key, value) => {
    if (key === "cache_control") return undefined;
    if (key === "content" && typeof value === "string")
      return [{ type: "text", text: value }];
    return value;
  });
  return shortHash(settings + conversation);
}

type ThreadRequest = { sessionId: string; body: Params };

function createThread(sessionId: string, params: Params): ThreadRequest {
  return { sessionId, body: { ...params, thread: { type: "create" } } };
}

function prepareThread(
  model: AnthropicModel,
  sessionId: string,
  params: Params,
): ThreadRequest | undefined {
  const state = threadStates.get(sessionId);
  if (state === "off") return undefined;
  if (
    state !== undefined &&
    params.messages.length > state.prefixCount &&
    threadPrefixHash(
      model,
      params,
      params.messages.slice(0, state.prefixCount),
    ) === state.prefixHash
  ) {
    // A reply can be continued once; deleting also stops a concurrent request.
    threadStates.delete(sessionId);
    const { system: _system, tools: _tools, ...rest } = params;
    return {
      sessionId,
      body: {
        ...rest,
        messages: params.messages.slice(state.prefixCount),
        thread: { type: "continue", previous_message_id: state.replyId },
      },
    };
  }
  return createThread(sessionId, params);
}

function threadErrorCode(error: ProviderError): string | undefined {
  const code = (error.body as any)?.error?.details?.error_code;
  return typeof code === "string" ? code : undefined;
}

function addDiagnostic(output: AssistantMessage, diagnostic: Diagnostic) {
  output.diagnostics = [...(output.diagnostics ?? []), diagnostic];
}

/**
 * Sends a thread request. A rejection about the thread is resent once in
 * full: as a new thread when the old one cannot be continued, or without
 * `thread` when the endpoint cannot use threads, which turns them off for the
 * session. Other errors are passed on.
 */
async function sendThread(
  thread: ThreadRequest,
  params: Params,
  send: (body: Params) => Promise<Response>,
  output: AssistantMessage,
  signal: AbortSignal | undefined,
): Promise<{ response: Response; thread?: ThreadRequest }> {
  try {
    return { response: await send(thread.body), thread };
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof ProviderError) ||
      error.status === undefined
    )
      throw error;
    const code = threadErrorCode(error);
    const startNew = code !== undefined && NEW_THREAD_ERRORS.has(code);
    // An endpoint without threads rejects the field without a code.
    const unsupported =
      code === "thread_unsupported_request" ||
      (code === undefined &&
        error.status === 400 &&
        error.message.includes("thread"));
    if (!startNew && !unsupported) throw error;
    addDiagnostic(output, {
      type: "anthropic_thread_fallback",
      timestamp: Date.now(),
      error: { message: error.message },
      details: { reason: code ?? String(error.status) },
    });
    if (startNew) {
      const created = createThread(thread.sessionId, params);
      return { response: await send(created.body), thread: created };
    }
    const response = await send(params);
    setThreadState(thread.sessionId, "off");
    return { response };
  }
}

/** Records where the session's next request can continue: after this clean reply. */
function recordThreadReply(
  model: AnthropicModel,
  thread: ThreadRequest,
  params: Params,
  output: AssistantMessage,
  allowEmptySignature: boolean,
) {
  // A fallback model's reply is not stored by the server.
  if (output.responseId === undefined || output.responseModel !== undefined)
    return;
  const reply = convertMessages(
    transformMessages([output], model, ANTHROPIC_API, (id) =>
      normalizeToolCallId(id),
    ),
    undefined,
    allowEmptySignature,
  ).messages.filter((message) => message.role === "assistant");
  const prefix = [...params.messages, ...reply];
  setThreadState(thread.sessionId, {
    prefixCount: prefix.length,
    prefixHash: threadPrefixHash(model, params, prefix),
    replyId: output.responseId,
  });
}

// ---------------------------------------------------------------------------
// Response stream

const MESSAGE_EVENTS = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

async function* readMessageEvents(
  response: Response,
): AsyncGenerator<Record<string, any>> {
  if (!response.body)
    throw new Error(
      "Attempted to iterate over an Anthropic response with no body",
    );
  let started = false;
  let stopped = false;
  for await (const sse of readServerSentEvents(response.body, {
    flushTrailing: true,
    keepRaw: true,
  })) {
    if (sse.event === "error") throw new Error(sse.data);
    if (!MESSAGE_EVENTS.has(sse.event ?? "")) continue;
    let event: Record<string, any>;
    try {
      event = parseJsonWithRepair(sse.data) as Record<string, any>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not parse Anthropic SSE event ${sse.event}: ${message}; data=${sse.data}; raw=${sse.raw!.join("\\n")}`,
      );
    }
    if (event.type === "message_start") started = true;
    else if (event.type === "message_stop") stopped = true;
    yield event;
  }
  if (started && !stopped)
    throw new Error("Anthropic stream ended before message_stop");
}

function mapStopReason(
  reason: string,
  details: { explanation?: string } | undefined,
): { stopReason: AssistantMessage["stopReason"]; errorMessage?: string } {
  switch (reason) {
    case "end_turn":
    case "pause_turn":
    case "stop_sequence":
      return { stopReason: "stop" };
    case "max_tokens":
      return { stopReason: "length" };
    case "tool_use":
      return { stopReason: "toolUse" };
    case "refusal":
      return {
        stopReason: "error",
        errorMessage:
          details?.explanation || "The model refused to complete the request",
      };
    case "sensitive":
      return {
        stopReason: "error",
        errorMessage: "Provider stopped with: sensitive",
      };
    default:
      throw new Error(`Unhandled stop reason: ${reason}`);
  }
}

/** URL and headers of a Messages request. */
function requestTarget(
  request: AnthropicRequest,
  compat: ResolvedCompat,
  betas: string[] | undefined,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": request.userAgent ?? runtimeUserAgent(),
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-dangerous-direct-browser-access": "true",
  };
  if (request.sessionId && compat.sendSessionAffinityHeaders)
    headers[
      compat.sessionAffinityFormat === "openrouter"
        ? "x-session-id"
        : "x-session-affinity"
    ] = request.sessionId;
  Object.assign(headers, request.model.headers);
  if ("apiKey" in request.auth) headers["x-api-key"] = request.auth.apiKey;
  else headers.Authorization = `Bearer ${request.auth.bearer}`;
  if (betas && betas.length > 0) headers["anthropic-beta"] = betas.join(",");
  return {
    url: `${request.model.baseUrl.replace(/\/+$/, "")}/v1/messages?beta=true`,
    headers,
  };
}

type OpenBlock = {
  block: AssistantMessage["content"][number];
  /** Argument text of a tool call so far. */
  json?: string;
};

/** Streams one assistant turn from the Messages API. Never throws: failures end in an `error` event. */
export async function* streamAnthropic(
  request: AnthropicRequest,
): AsyncGenerator<TransportEvent> {
  const { model, signal } = request;
  const startedAt = performance.now();
  const compat = resolveCompat(model);
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api ?? ANTHROPIC_API,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  try {
    const native = !!request.codeExecution && supportsNativeCodemode(model);
    // Threads are not documented with code execution containers: resend instead.
    const threadSession =
      compat.supportsMessageThreads && !native ? request.sessionId : undefined;
    const built = buildAnthropicParams(request, threadSession !== undefined);
    if (built.providerThinkingLevel)
      output.providerThinkingLevel = built.providerThinkingLevel;
    const params = built.params;
    const send = (body: Params) => {
      const { betas, ...wire } = body;
      const target = requestTarget(request, compat, betas);
      return withRetries(
        () =>
          postJson({
            ...target,
            body: wire,
            signal,
            timeoutMs: request.timeoutMs,
            fetch: request.fetch,
            errorStyle: "anthropic",
          }),
        { maxRetries: request.maxRetries, signal },
      );
    };
    signal?.throwIfAborted();
    const prepared =
      threadSession !== undefined
        ? prepareThread(model, threadSession, params)
        : undefined;
    let sent: { response: Response; thread?: ThreadRequest } = prepared
      ? await sendThread(prepared, params, send, output, signal)
      : { response: await send(params) };
    // Counts of earlier rounds of a paused turn, added to each round's own.
    const carry = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    };

    let usageModel: TransportModel = model;
    let transformations: unknown[] | undefined;
    const open = new Map<number, OpenBlock>();
    const usage = output.usage;
    const total = () =>
      (usage.totalTokens =
        usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
    for (let round = 0; ; round++) {
      for await (const event of readMessageEvents(sent.response)) {
        switch (event.type) {
          case "message_start": {
            const message = event.message;
            output.responseId = message.id;
            if (typeof message.container?.id === "string")
              output.container = message.container.id;
            if (Array.isArray(message.input_transformations))
              transformations = message.input_transformations;
            const responseModel = message.model;
            if (responseModel !== model.id)
              output.responseModel = responseModel;
            const fallbackCost =
              responseModel === model.id
                ? undefined
                : model.compat?.allowedFallbackModels?.find(
                    (fallback) =>
                      fallback.provider === model.provider &&
                      fallback.model === responseModel,
                  )?.cost;
            usageModel = fallbackCost
              ? { ...model, id: responseModel, cost: fallbackCost }
              : model;
            // Kept from the start so an early abort still reports the input.
            usage.input = carry.input + (message.usage.input_tokens || 0);
            usage.output = carry.output + (message.usage.output_tokens || 0);
            usage.cacheRead =
              carry.cacheRead + (message.usage.cache_read_input_tokens || 0);
            usage.cacheWrite =
              carry.cacheWrite +
              (message.usage.cache_creation_input_tokens || 0);
            usage.cacheWrite1h =
              carry.cacheWrite1h +
              (message.usage.cache_creation?.ephemeral_1h_input_tokens || 0);
            total();
            calculateCost(usageModel, usage);
            break;
          }
          case "content_block_start": {
            const start = event.content_block;
            let block: OpenBlock | undefined;
            if (start.type === "fallback") {
              if (output.content.length > 0)
                throw new Error(
                  "Anthropic performed an unsupported mid-output model fallback",
                );
              break;
            }
            if (start.type === "text")
              block = { block: { type: "text", text: start.text ?? "" } };
            else if (start.type === "thinking")
              block = {
                block: {
                  type: "thinking",
                  thinking: start.thinking ?? "",
                  thinkingSignature: start.signature ?? "",
                },
              };
            else if (start.type === "redacted_thinking")
              block = {
                block: {
                  type: "thinking",
                  thinking: "[Reasoning redacted]",
                  thinkingSignature: start.data,
                  redacted: true,
                },
              };
            else if (start.type === "tool_use")
              block = {
                block: {
                  type: "toolCall",
                  id: start.id,
                  name: start.name,
                  arguments: start.input ?? {},
                  ...(start.caller && start.caller.type !== "direct"
                    ? { caller: start.caller }
                    : {}),
                },
                json: "",
              };
            else if (start.type === "server_tool_use")
              // The code arrives as input deltas, like a tool call's arguments.
              block = {
                block: {
                  type: "providerBlock",
                  api: ANTHROPIC_API,
                  block: { ...start, input: start.input ?? {} },
                },
                json: "",
              };
            else if (typeof start.type === "string")
              // Server tool results and other blocks arrive whole; kept for replay.
              block = {
                block: {
                  type: "providerBlock",
                  api: ANTHROPIC_API,
                  block: start,
                },
              };
            if (block) {
              output.content.push(block.block);
              open.set(event.index, block);
            }
            break;
          }
          case "content_block_delta": {
            const current = open.get(event.index);
            const delta = event.delta;
            const block = current?.block;
            if (delta.type === "text_delta") {
              if (block?.type === "text") {
                block.text += delta.text;
                yield { type: "text_delta", delta: delta.text };
              }
            } else if (delta.type === "thinking_delta") {
              if (block?.type === "thinking") {
                block.thinking += delta.thinking;
                yield { type: "thinking_delta", delta: delta.thinking };
              }
            } else if (delta.type === "input_json_delta") {
              if (
                (block?.type === "toolCall" ||
                  block?.type === "providerBlock") &&
                current!.json !== undefined
              )
                current!.json += delta.partial_json;
            } else if (delta.type === "signature_delta") {
              if (block?.type === "thinking")
                block.thinkingSignature =
                  (block.thinkingSignature || "") + delta.signature;
            }
            break;
          }
          case "content_block_stop": {
            const current = open.get(event.index);
            open.delete(event.index);
            if (
              current?.block.type === "toolCall" &&
              current.json !== undefined
            )
              Object.assign(current.block, parseToolArguments(current.json));
            else if (
              current?.block.type === "providerBlock" &&
              current.json !== undefined &&
              current.json.trim()
            )
              current.block.block.input = parseToolArguments(
                current.json,
              ).arguments;
            break;
          }
          case "message_delta": {
            if (typeof event.delta?.container?.id === "string")
              output.container = event.delta.container.id;
            if (Array.isArray(event.input_transformations))
              transformations = event.input_transformations;
            if (event.delta?.stop_reason) {
              output.rawStopReason = event.delta.stop_reason;
              const mapped = mapStopReason(
                event.delta.stop_reason,
                event.delta.stop_details,
              );
              output.stopReason = mapped.stopReason;
              if (mapped.errorMessage)
                output.errorMessage = mapped.errorMessage;
            }
            // Only fields present replace the start's counts (proxies omit some).
            const delta = event.usage;
            if (delta) {
              if (delta.input_tokens != null)
                usage.input = carry.input + delta.input_tokens;
              if (delta.output_tokens != null)
                usage.output = carry.output + delta.output_tokens;
              if (delta.cache_read_input_tokens != null)
                usage.cacheRead =
                  carry.cacheRead + delta.cache_read_input_tokens;
              if (delta.cache_creation_input_tokens != null)
                usage.cacheWrite =
                  carry.cacheWrite + delta.cache_creation_input_tokens;
              if (delta.cache_creation?.ephemeral_1h_input_tokens != null)
                usage.cacheWrite1h =
                  carry.cacheWrite1h +
                  delta.cache_creation.ephemeral_1h_input_tokens;
              // Thinking tokens are part of the output tokens.
              if (delta.output_tokens_details?.thinking_tokens != null)
                usage.reasoning = delta.output_tokens_details.thinking_tokens;
            }
            total();
            calculateCost(usageModel, usage);
            break;
          }
        }
      }
      // A long code execution run pauses the turn; it goes on from what it wrote.
      if (!native || output.rawStopReason !== "pause_turn" || round >= 8) break;
      signal?.throwIfAborted();
      Object.assign(carry, {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        cacheWrite1h: usage.cacheWrite1h ?? 0,
      });
      const reply = convertMessages(
        [output],
        undefined,
        compat.allowEmptySignature,
        undefined,
        true,
      ).messages;
      params.messages = [...params.messages, ...reply];
      if (output.container) params.container = output.container;
      sent = { response: await send(params) };
    }
    if (signal?.aborted) throw new AbortedError("Request was aborted");
    if (output.stopReason === "pending")
      throw new Error("Anthropic stream ended without a stop reason");
    if (output.stopReason === "aborted" || output.stopReason === "error")
      throw new Error(output.errorMessage || "An unknown error occurred");
    if (sent.thread)
      recordThreadReply(
        model,
        sent.thread,
        params,
        output,
        compat.allowEmptySignature,
      );
    if (transformations && transformations.length > 0)
      addDiagnostic(output, {
        type: "anthropic_input_transformations",
        timestamp: Date.now(),
        details: {
          transformations: transformations.map((t: any) => ({
            type: t?.type ?? undefined,
            path: t?.path ?? undefined,
            reason: t?.reason ?? undefined,
          })),
        },
      });
    output.durationMs = elapsed(startedAt);
    yield {
      type: "done",
      reason: output.stopReason as "stop" | "length" | "toolUse",
      message: output,
    };
  } catch (error) {
    const aborted = !!signal?.aborted;
    output.stopReason = aborted ? "aborted" : "error";
    if (!aborted && unavailable(error)) unavailableOutputs.add(output);
    output.errorMessage =
      aborted && !(error instanceof AbortedError)
        ? "Request was aborted."
        : error instanceof Error
          ? withCauseDetail(error.message, error.cause)
          : JSON.stringify(error);
    output.durationMs = elapsed(startedAt);
    yield { type: "error", reason: output.stopReason, error: output };
  }
}
