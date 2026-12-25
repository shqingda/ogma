// The OpenAI Responses API over fetch + SSE, as used by xAI and OpenAI.
//
// Builds the same request body as pi-ai 1.5.2's openai-responses transport and
// parses the event stream into the same assistant message. Ogma never puts
// system messages mid-conversation or declares grammar tools, so the pieces of
// pi-ai that only serve those (tool search items, custom tool calls) are left
// out; tool changes through `additional_tools`, mid-conversation effort
// updates (`configuration_update`) and the ChatGPT sign-in field rules are kept.
//
// 导读：`buildResponsesRequest` 生成请求，`streamResponses` 按事件类型拼成一条助手消息。
import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolDefinition,
  ToolResultMessage,
  TranscriptMessage,
  TransportEvent,
  Usage,
} from "../types.ts";
import { readJsonEvents } from "./sse.ts";
import {
  AbortedError,
  formatProviderError,
  postJson,
  ProviderError,
  withRetries,
  unavailable,
  retryHint,
  unavailableOutputs,
} from "./http.ts";
import {
  calculateCost,
  clampThinkingLevel,
  elapsed,
  emptyUsage,
  parseToolArguments,
  runtimeUserAgent,
  sanitizeSurrogates,
  shortHash,
  transformMessages,
  type TransportModel,
} from "./shared.ts";

export const RESPONSES_API = "openai-responses";

/** Compatibility switches; unset ones take pi-ai's defaults. */
export type ResponsesCompat = {
  supportsDeveloperRole?: boolean;
  supportsMidConvoSystemMessages?: boolean;
  supportsAdditionalTools?: boolean;
  sessionAffinityFormat?: "openai" | "openrouter";
  promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  supportsLongCacheRetention?: boolean;
  supportsStrictMode?: boolean;
  supportsExplicitPromptCacheMode?: boolean;
  supportsMaxOutputTokens?: boolean;
  supportsMidConvoEffort?: boolean;
};

type SamplingParams = Record<string, unknown>;

export type ResponsesModel = TransportModel & {
  compat?: ResponsesCompat;
  samplingParams?: SamplingParams;
  samplingParamsByThinkingLevel?: Partial<Record<string, SamplingParams>>;
};

export type ResponsesRequest = {
  model: ResponsesModel;
  systemPrompt?: string;
  messages: TranscriptMessage[];
  tools?: ToolDefinition[];
  /** Sent as a Bearer token. */
  apiKey: string;
  /** Thinking level, already clamped to the model (see `simpleOptions`). */
  reasoningEffort?: string;
  maxTokens?: number;
  sessionId?: string;
  serviceTier?: string;
  signal?: AbortSignal;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
};

// OpenAI rejects max_output_tokens below 16.
const MIN_OUTPUT_TOKENS = 16;
const PROMPT_CACHE_KEY_MAX_LENGTH = 64;
// Providers whose "call|item" tool call ids are replayed with their item part.
const ITEM_ID_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const CHATGPT_WORKSPACE_LIMIT_HINT =
  "You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.";

type ResolvedCompat = Required<ResponsesCompat>;

function resolveCompat(model: ResponsesModel): ResolvedCompat {
  const compat = model.compat ?? {};
  const resolved: ResolvedCompat = {
    supportsDeveloperRole: compat.supportsDeveloperRole ?? true,
    supportsMidConvoSystemMessages:
      compat.supportsMidConvoSystemMessages ?? false,
    supportsAdditionalTools: compat.supportsAdditionalTools ?? false,
    sessionAffinityFormat:
      compat.sessionAffinityFormat ??
      (model.provider === "openrouter" ||
      model.baseUrl.includes("openrouter.ai")
        ? "openrouter"
        : "openai"),
    promptCacheKeyMode: compat.promptCacheKeyMode ?? "auto",
    supportsLongCacheRetention: compat.supportsLongCacheRetention ?? true,
    supportsStrictMode: compat.supportsStrictMode ?? false,
    supportsExplicitPromptCacheMode:
      compat.supportsExplicitPromptCacheMode ?? false,
    supportsMaxOutputTokens: compat.supportsMaxOutputTokens ?? true,
    supportsMidConvoEffort: compat.supportsMidConvoEffort ?? false,
  };
  return resolved;
}

// Fixed reasoning.effort while configuration_update items carry the level.
const CONFIGURATION_UPDATE_REQUEST_EFFORT = "medium";

/** The effort configuration_update items carry, or undefined to send it as reasoning.effort. */
function configurationUpdateEffort(
  model: ResponsesModel,
  compat: ResolvedCompat,
  request: Pick<ResponsesRequest, "reasoningEffort" | "apiKey">,
): string | undefined {
  // Sign in with ChatGPT rejects configuration_update items.
  if (
    !compat.supportsMidConvoEffort ||
    !request.reasoningEffort ||
    isChatGPTSignIn(model, request.apiKey)
  )
    return undefined;
  return (
    model.thinkingLevelMap?.[
      request.reasoningEffort as keyof NonNullable<
        ResponsesModel["thinkingLevelMap"]
      >
    ] ?? request.reasoningEffort
  );
}

/** A Sign in with ChatGPT token sent straight to OpenAI (API keys start with `sk-`). */
function isChatGPTSignIn(model: ResponsesModel, apiKey: string): boolean {
  return (
    model.provider === "openai" &&
    model.baseUrl === "https://api.openai.com/v1" &&
    !apiKey.startsWith("sk-")
  );
}

// ---------------------------------------------------------------------------
// Request

type Item = Record<string, unknown>;

function parseTextSignature(
  signature: string | undefined,
): { id: string; phase?: string } | undefined {
  if (!signature) return undefined;
  if (signature.startsWith("{")) {
    try {
      const parsed = JSON.parse(signature);
      if (parsed.v === 1 && typeof parsed.id === "string")
        return parsed.phase === "commentary" || parsed.phase === "final_answer"
          ? { id: parsed.id, phase: parsed.phase }
          : { id: parsed.id };
    } catch {
      // A legacy plain id.
    }
  }
  return { id: signature };
}

function toolResultOutput(
  model: ResponsesModel,
  content: ToolResultMessage["content"],
): string | Item[] {
  const text = content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const images = content.filter((c) => c.type === "image");
  const hasText = text.trim().length > 0;
  if (images.length === 0 || !model.input.includes("image"))
    return sanitizeSurrogates(
      hasText
        ? text
        : images.length > 0
          ? "(see attached image)"
          : "(no tool output)",
    );
  const output: Item[] = [];
  if (hasText)
    output.push({ type: "input_text", text: sanitizeSurrogates(text) });
  for (const image of images)
    output.push({
      type: "input_image",
      detail: "auto",
      image_url: `data:${image.mimeType};base64,${image.data}`,
    });
  return output;
}

export function convertTools(
  tools: ToolDefinition[],
  compat: Pick<ResolvedCompat, "supportsStrictMode">,
): Item[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(compat.supportsStrictMode ? { strict: false } : {}),
  }));
}

function normalizeIdPart(part: string): string {
  const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
  return (sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized).replace(
    /_+$/,
    "",
  );
}

/** The Responses `input` items for a system prompt, tools and transcript. */
export function convertMessages(
  model: ResponsesModel,
  compat: ResolvedCompat,
  systemPrompt: string | undefined,
  tools: ToolDefinition[],
  messages: TranscriptMessage[],
  configurationEffort?: string,
): Item[] {
  const configurationUpdate = (effort: string) =>
    input.push({ type: "configuration_update", reasoning: { effort } });
  const normalizeId = (id: string, source: AssistantMessage) => {
    if (!ITEM_ID_PROVIDERS.has(model.provider) || !id.includes("|"))
      return normalizeIdPart(id);
    const [callId, itemId = ""] = id.split("|");
    const foreign =
      source.provider !== model.provider || source.api !== RESPONSES_API;
    let item = foreign
      ? `fc_${shortHash(itemId)}`.slice(0, 64)
      : normalizeIdPart(itemId);
    // Responses item ids of function calls start with "fc".
    if (!item.startsWith("fc_")) item = normalizeIdPart(`fc_${item}`);
    return `${normalizeIdPart(callId!)}|${item}`;
  };
  const input: Item[] = [];
  const instructionRole =
    model.reasoning && model.compat?.supportsDeveloperRole !== false
      ? "developer"
      : "system";
  // Tools go in an additional_tools item when the model takes tool changes
  // there, which in turn needs mid-conversation system messages.
  if (
    compat.supportsMidConvoSystemMessages &&
    compat.supportsAdditionalTools &&
    tools.length > 0
  )
    input.push({
      type: "additional_tools",
      role: "developer",
      tools: convertTools(tools, compat),
    });
  if (systemPrompt)
    input.push({
      role: instructionRole,
      content: sanitizeSurrogates(systemPrompt),
    });

  let index = 0;
  for (const message of transformMessages(
    messages,
    model,
    RESPONSES_API,
    normalizeId,
  )) {
    if (message.role === "user") {
      if (typeof message.content === "string")
        input.push({
          role: "user",
          content: [
            { type: "input_text", text: sanitizeSurrogates(message.content) },
          ],
        });
      else {
        if (message.content.length === 0) continue;
        input.push({
          role: "user",
          content: message.content.map((item) =>
            item.type === "text"
              ? { type: "input_text", text: sanitizeSurrogates(item.text) }
              : {
                  type: "input_image",
                  detail: "auto",
                  image_url: `data:${item.mimeType};base64,${item.data}`,
                },
          ),
        });
      }
    } else if (message.role === "assistant") {
      const output: Item[] = [];
      const sameApi =
        message.provider === model.provider && message.api === RESPONSES_API;
      const sameModel = sameApi && message.model === model.id;
      let textIndex = 0;
      for (const block of message.content) {
        if (block.type === "thinking") {
          if (block.thinkingSignature)
            output.push(JSON.parse(block.thinkingSignature));
        } else if (block.type === "text") {
          const signature = parseTextSignature(block.textSignature);
          const fallback =
            textIndex === 0
              ? `msg_pi_${index}`
              : `msg_pi_${index}_${textIndex}`;
          textIndex++;
          let id = signature?.id;
          if (!id) id = fallback;
          else if (id.length > 64) id = `msg_${shortHash(id)}`;
          output.push({
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: sanitizeSurrogates(block.text),
                annotations: [],
              },
            ],
            status: "completed",
            id,
            phase: signature?.phase,
          });
        } else if (block.type === "toolCall") {
          const [callId, rawItemId] = block.id.split("|");
          // A different model's item ids were paired with its own reasoning
          // items; omitting them avoids that validation, as for other providers.
          const differentModel = sameApi && !sameModel;
          const itemId =
            !differentModel && rawItemId?.startsWith("fc_")
              ? rawItemId
              : undefined;
          output.push({
            type: "function_call",
            id: itemId,
            call_id: callId,
            name: block.name,
            arguments: JSON.stringify(block.arguments),
            ...(sameModel && block.namespace !== undefined
              ? { namespace: block.namespace }
              : {}),
          });
        }
      }
      if (output.length === 0) continue;
      // Replays the level each earlier turn of this model ran at.
      if (
        configurationEffort !== undefined &&
        sameModel &&
        message.providerThinkingLevel !== undefined
      )
        configurationUpdate(message.providerThinkingLevel);
      input.push(...output);
    } else {
      const [callId] = message.toolCallId.split("|");
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: toolResultOutput(model, message.content),
      });
    }
    index++;
  }
  if (configurationEffort !== undefined)
    configurationUpdate(configurationEffort);
  return input;
}

function samplingParams(
  model: ResponsesModel,
  level: string,
): SamplingParams | undefined {
  const byLevel =
    model.samplingParamsByThinkingLevel?.[clampThinkingLevel(model, level)];
  return model.samplingParams || byLevel
    ? { ...model.samplingParams, ...byLevel }
    : undefined;
}

/** URL, headers and JSON body of a streaming Responses request. */
export function buildResponsesRequest(request: ResponsesRequest): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const { model } = request;
  const compat = resolveCompat(model);
  const tools = request.tools ?? [];
  const toolsAsItems =
    compat.supportsMidConvoSystemMessages && compat.supportsAdditionalTools;
  // Sign in with ChatGPT rejects these request fields.
  const omitUnsupported = isChatGPTSignIn(model, request.apiKey);
  const configurationEffort = configurationUpdateEffort(model, compat, request);
  const body: Record<string, unknown> = {
    model: model.id,
    input: convertMessages(
      model,
      compat,
      request.systemPrompt,
      tools,
      request.messages,
      configurationEffort,
    ),
    stream: true,
  };
  if (compat.promptCacheKeyMode !== "disabled" && request.sessionId)
    body.prompt_cache_key = Array.from(request.sessionId)
      .slice(0, PROMPT_CACHE_KEY_MAX_LENGTH)
      .join("");
  body.store = false;
  if (request.maxTokens && compat.supportsMaxOutputTokens && !omitUnsupported)
    body.max_output_tokens = Math.max(request.maxTokens, MIN_OUTPUT_TOKENS);
  if (request.serviceTier !== undefined)
    body.service_tier = request.serviceTier;
  if (tools.length > 0 && !toolsAsItems)
    body.tools = convertTools(tools, compat);
  const effort = request.reasoningEffort;
  if (model.reasoning) {
    if (effort) {
      body.reasoning = {
        effort:
          configurationEffort === undefined
            ? (model.thinkingLevelMap?.[
                effort as keyof NonNullable<ResponsesModel["thinkingLevelMap"]>
              ] ?? effort)
            : CONFIGURATION_UPDATE_REQUEST_EFFORT,
        summary: "auto",
      };
      body.include = ["reasoning.encrypted_content"];
    } else if (model.thinkingLevelMap?.off !== null)
      body.reasoning = { effort: model.thinkingLevelMap?.off ?? "none" };
    if (model.provider === "xai")
      body.include = ["reasoning.encrypted_content"];
  }
  // Last, so model sampling parameters override the named fields.
  const sampling = samplingParams(model, effort ?? "off");
  if (sampling) Object.assign(body, sampling);

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": request.userAgent ?? runtimeUserAgent(),
    ...model.headers,
  };
  if (request.sessionId) {
    if (compat.sessionAffinityFormat === "openrouter")
      headers["x-session-id"] = request.sessionId;
    else {
      headers["session-id"] = request.sessionId;
      headers["x-client-request-id"] = request.sessionId;
    }
  }
  headers.Authorization = `Bearer ${request.apiKey}`;
  return {
    url: `${model.baseUrl.replace(/\/+$/, "")}/responses`,
    headers,
    body,
  };
}

// ---------------------------------------------------------------------------
// Response stream

type Slot =
  | { type: "thinking"; block: ThinkingContent }
  | { type: "text"; block: TextContent }
  | { type: "toolCall"; block: ToolCall; text: string };

function mapStatus(
  status: string | undefined,
  incompleteReason: string | undefined,
): { stopReason: AssistantMessage["stopReason"]; errorMessage?: string } {
  if (!status) return { stopReason: "stop" };
  switch (status) {
    case "completed":
    case "in_progress":
    case "queued":
      return { stopReason: "stop" };
    case "incomplete":
      if (incompleteReason === "max_output_tokens")
        return { stopReason: "length" };
      return {
        stopReason: "error",
        errorMessage: incompleteReason
          ? `Response incomplete: ${incompleteReason}`
          : "Response incomplete without a provider reason",
      };
    case "failed":
    case "cancelled":
      return { stopReason: "error" };
    default:
      throw new Error(`Unhandled stop reason: ${status}`);
  }
}

function serviceTierMultiplier(model: ResponsesModel, tier: unknown): number {
  switch (tier) {
    case "flex":
      return 0.5;
    case "priority":
    case "fast":
      return model.id === "gpt-5.5" ? 2.5 : 2;
    default:
      return 1;
  }
}

function parseUsage(
  raw: Record<string, any> | undefined,
  previous: Usage,
): Usage {
  if (!raw) return previous;
  const cached = raw.input_tokens_details?.cached_tokens || 0;
  const cacheWrite = raw.input_tokens_details?.cache_write_tokens || 0;
  return {
    // Responses counts cached and cache-write tokens in input_tokens.
    input: Math.max(0, (raw.input_tokens || 0) - cached - cacheWrite),
    output: raw.output_tokens || 0,
    cacheRead: cached,
    cacheWrite,
    reasoning: raw.output_tokens_details?.reasoning_tokens || 0,
    totalTokens: raw.total_tokens || 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Streams one assistant turn from a Responses endpoint. Never throws: failures end in an `error` event. */
export async function* streamResponses(
  request: ResponsesRequest,
): AsyncGenerator<TransportEvent> {
  const { model } = request;
  const startedAt = performance.now();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api ?? RESPONSES_API,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  try {
    const providerThinkingLevel = configurationUpdateEffort(
      model,
      resolveCompat(model),
      request,
    );
    if (providerThinkingLevel !== undefined)
      output.providerThinkingLevel = providerThinkingLevel;
    const { url, headers, body } = buildResponsesRequest(request);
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

    const slots = new Map<number, Slot>();
    const unfinished = new Set<ToolCall>();
    const reasoningById = new Map<string, ThinkingContent>();
    let terminal = false;
    const finalAnswerPhase = (item: Record<string, any>) => {
      if (item.type === "message" && item.phase === "final_answer")
        output.stopReason = "stop";
    };
    const slotOf = <T extends Slot["type"]>(index: number, type: T) => {
      const slot = slots.get(index);
      return slot?.type === type
        ? (slot as Extract<Slot, { type: T }>)
        : undefined;
    };
    const createSlot = (
      index: number,
      item: Record<string, any>,
    ): Slot | undefined => {
      let slot: Slot | undefined;
      if (item.type === "reasoning")
        slot = { type: "thinking", block: { type: "thinking", thinking: "" } };
      else if (item.type === "message") {
        finalAnswerPhase(item);
        slot = { type: "text", block: { type: "text", text: "" } };
      } else if (item.type === "function_call") {
        const block: ToolCall = {
          type: "toolCall",
          id: `${item.call_id}|${item.id}`,
          name: item.name,
          arguments: {},
          ...(item.namespace !== undefined
            ? { namespace: item.namespace }
            : {}),
        };
        unfinished.add(block);
        slot = { type: "toolCall", block, text: item.arguments || "" };
      }
      if (!slot) return undefined;
      output.content.push(slot.block);
      slots.set(index, slot);
      return slot;
    };
    const finalize = (result: Record<string, any> | undefined) => {
      terminal = true;
      for (const item of result?.output ?? []) {
        // Some servers send encrypted reasoning only in the final response.
        if (item.type !== "reasoning" || !item.encrypted_content) continue;
        const block = reasoningById.get(item.id);
        if (!block?.thinkingSignature) continue;
        const stored = JSON.parse(block.thinkingSignature);
        if (stored.encrypted_content) continue;
        block.thinkingSignature = JSON.stringify({
          ...stored,
          encrypted_content: item.encrypted_content,
        });
      }
      if (result?.id) output.responseId = result.id;
      output.usage = parseUsage(result?.usage, output.usage);
      calculateCost(model, output.usage);
      const multiplier = serviceTierMultiplier(
        model,
        result?.service_tier ?? request.serviceTier,
      );
      if (multiplier !== 1) {
        const cost = output.usage.cost;
        cost.input *= multiplier;
        cost.output *= multiplier;
        cost.cacheRead *= multiplier;
        cost.cacheWrite *= multiplier;
        cost.total =
          cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
      }
      const status: string | undefined = result?.status;
      const reason =
        typeof result?.incomplete_details?.reason === "string"
          ? (result.incomplete_details.reason as string)
          : undefined;
      output.rawStopReason = reason ? `${status}.${reason}` : status;
      const mapped = mapStatus(status, reason);
      output.stopReason = mapped.stopReason;
      if (mapped.errorMessage === undefined) delete output.errorMessage;
      else output.errorMessage = mapped.errorMessage;
      if (
        output.stopReason === "stop" &&
        output.content.some((b) => b.type === "toolCall")
      )
        output.stopReason = "toolUse";
    };

    for await (const event of readJsonEvents(response)) {
      switch (event?.type) {
        case "response.created":
          output.responseId = event.response.id;
          break;
        case "response.output_item.added":
          createSlot(event.output_index, event.item);
          break;
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta": {
          const slot = slotOf(event.output_index, "thinking");
          if (!slot) break;
          slot.block.thinking += event.delta;
          yield { type: "thinking_delta", delta: event.delta };
          break;
        }
        case "response.reasoning_summary_part.done": {
          const slot = slotOf(event.output_index, "thinking");
          if (!slot) break;
          slot.block.thinking += "\n\n";
          yield { type: "thinking_delta", delta: "\n\n" };
          break;
        }
        case "response.output_text.delta":
        case "response.refusal.delta": {
          const slot = slotOf(event.output_index, "text");
          if (!slot) break;
          slot.block.text += event.delta;
          yield { type: "text_delta", delta: event.delta };
          break;
        }
        case "response.function_call_arguments.delta": {
          const slot = slotOf(event.output_index, "toolCall");
          if (slot) slot.text += event.delta;
          break;
        }
        case "response.function_call_arguments.done": {
          const slot = slotOf(event.output_index, "toolCall");
          if (slot) slot.text = event.arguments;
          break;
        }
        case "response.output_item.done": {
          const item = event.item;
          finalAnswerPhase(item);
          const slot =
            slots.get(event.output_index) ??
            createSlot(event.output_index, item);
          if (item.type === "reasoning" && slot?.type === "thinking") {
            const summary =
              item.summary?.map((s: { text: string }) => s.text).join("\n\n") ||
              "";
            const content =
              item.content?.map((c: { text: string }) => c.text).join("\n\n") ||
              "";
            slot.block.thinking = summary || content || slot.block.thinking;
            slot.block.thinkingSignature = JSON.stringify(item);
            reasoningById.set(item.id, slot.block);
            slots.delete(event.output_index);
          } else if (item.type === "message" && slot?.type === "text") {
            slot.block.text =
              item.content
                ?.map((c: { type: string; text?: string; refusal?: string }) =>
                  c.type === "output_text" ? c.text : c.refusal,
                )
                .join("") || "";
            slot.block.textSignature = JSON.stringify({
              v: 1,
              id: item.id,
              ...(item.phase ? { phase: item.phase } : {}),
            });
            slots.delete(event.output_index);
          } else if (
            item.type === "function_call" &&
            slot?.type === "toolCall"
          ) {
            if (item.arguments) slot.text = item.arguments;
            Object.assign(slot.block, parseToolArguments(slot.text));
            if (item.namespace !== undefined)
              slot.block.namespace = item.namespace;
            unfinished.delete(slot.block);
            slots.delete(event.output_index);
          }
          break;
        }
        case "response.completed":
        case "response.incomplete":
          finalize(event.response);
          break;
        case "error":
          throw new Error(`Error Code ${event.code}: ${event.message}`);
        case "response.failed": {
          terminal = true;
          output.rawStopReason = event.response?.status;
          const error = event.response?.error;
          const details = event.response?.incomplete_details;
          throw new Error(
            error
              ? `${error.code || "unknown"}: ${error.message || "no message"}`
              : details?.reason
                ? `incomplete: ${details.reason}`
                : "Unknown error (no error details in response)",
          );
        }
      }
    }
    // Calls that never finished show what their arguments parse to so far.
    for (const call of unfinished) {
      const slot = [...slots.values()].find((s) => s.block === call) as
        Extract<Slot, { type: "toolCall" }> | undefined;
      const parsed = parseToolArguments(slot?.text ?? "");
      call.arguments = parsed.argumentsError ? {} : parsed.arguments;
    }
    if (!terminal)
      throw new Error(
        "OpenAI Responses stream ended before a terminal response event",
      );
    // The agent runs every tool call of the final message, so refuse calls
    // whose arguments may be cut off.
    if (output.stopReason === "toolUse")
      for (const call of unfinished)
        throw new Error(
          `OpenAI Responses stream completed with an unfinished tool call: ${call.name} (${call.id})`,
        );
    if (request.signal?.aborted) throw new AbortedError("Request was aborted");
    if (output.stopReason === "pending")
      throw new ProviderError(
        "OpenAI Responses stream ended without a stop reason",
      );
    if (output.stopReason === "aborted" || output.stopReason === "error")
      throw new Error(output.errorMessage || "An unknown error occurred");
    output.durationMs = elapsed(startedAt);
    yield {
      type: "done",
      reason: output.stopReason as "stop" | "length" | "toolUse",
      message: output,
    };
  } catch (error) {
    const aborted = !!request.signal?.aborted;
    output.stopReason = aborted ? "aborted" : "error";
    if (!aborted && unavailable(error))
      unavailableOutputs.set(output, retryHint(error));
    const message =
      aborted && !(error instanceof AbortedError)
        ? "Request was aborted."
        : formatProviderError(
            error,
            `${model.provider === "openai" ? "OpenAI" : model.provider} API error`,
          );
    // Sign in with ChatGPT shares the subscription's usage limit with other apps.
    output.errorMessage = message.includes(
      "subscription_sharing_usage_limit_exceeded",
    )
      ? `${message}\nCheck your ChatGPT usage: ${CHATGPT_USAGE_URL}`
      : message.includes(
            "subscription_sharing_workplace_individual_usage_limit_exceeded",
          )
        ? `${message}\n${CHATGPT_WORKSPACE_LIMIT_HINT}`
        : message;
    output.durationMs = elapsed(startedAt);
    yield {
      type: "error",
      reason: aborted ? "aborted" : "error",
      error: output,
    };
  }
}
