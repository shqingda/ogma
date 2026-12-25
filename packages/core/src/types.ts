import type { PlanReference } from "./change-evidence.ts";
import type { z } from "zod";
export type Usage = {
  input: number;
  output: number;
  cost: number;
  cacheRead?: number;
  cacheWrite?: number;
};
export type RunBudget = {
  usage: Usage;
  maxCost: number;
  modelCallsLeft: number;
  /** What each prompt to the root agent may use; without it the budget is for all of them. */
  perRun?: { modelCalls: number; cost: number };
  /** Spend kept across restarts, with daily and monthly caps. */
  ledger?: SpendLedger;
};
/** A persistent record of model spend. */
export interface SpendLedger {
  /** Throws when a configured cap is already reached. */
  check(): Promise<void>;
  record(entry: {
    sessionId: string;
    provider: string;
    model: string;
    usage: Usage;
  }): Promise<void>;
}
type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Why the arguments the model sent could not be read; the call must not run. */
  unreadable?: string;
};
export type ImageInput = { mimeType: string; data: string };
/** Saved with the turn for portable export. No provider file transport is implied. */
export type FileInput = {
  name: string;
  mimeType: "application/octet-stream";
  data: string;
  sha256: string;
};
export type Message = {
  source?: "manual";
  role: "user" | "assistant" | "tool";
  text: string;
  toolCalls?: ToolCall[];
  callId?: string;
  name?: string;
  isError?: boolean;
  images?: ImageInput[];
  files?: FileInput[];
  providerData?: unknown;
  thinking?: string;
  timestamp: number;
};
export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  /** The request failed and is sent again after `delayMs`; see `withRetry`. */
  | { type: "retry"; attempt: number; delayMs: number; error: string }
  | {
      type: "done";
      message: Message;
      /** `prompt`: every input token the provider reports, cached ones included. */
      usage: Usage & { prompt?: number };
      truncated?: boolean;
      /** A subscription covers it: `usage.cost` is the list price, not money spent. */
      subscription?: boolean;
      /** `provider/model` that answered, when a fallback did. */
      answeredBy?: string;
    };
export interface ProviderAdapter {
  id: string;
  model: string;
  /** How fallbacks name this model when it is not `id/model`. */
  label?: string;
  contextWindow: number;
  /** Maximum completion tokens actually requested by this adapter. */
  maxOutputTokens?: number;
  /** Images require true; undefined is unknown and must not imply support. */
  supportsImages?: boolean;
  /**
   * How this adapter runs codemode: "native" through the provider's own code
   * execution (Ogma's `codemode` tool is then left out), "none" when the user
   * asked for native only and this model has none, else Ogma's own.
   */
  codemode?: "native" | "local" | "none";
  stream(input: {
    system: string;
    messages: Message[];
    tools: ToolDefinition[];
    signal: AbortSignal;
    sessionId?: string;
  }): AsyncIterable<ProviderEvent>;
}
export type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
export type ToolResult = {
  images?: ImageInput[];
  text: string;
  data?: unknown;
  isError?: boolean;
};
/** An answer that says more than yes or no. */
export type DetailedAnswer =
  /** Denied, with what the user wants the model to know. */
  | { allow: false; reason: string }
  /**
   * Allowed with another command (see `COMMAND_TOOLS`), never the one asked
   * about. `session` also remembers the new command for the session.
   */
  | { allow: true; command: string; session?: boolean };
/** `"session"` allows and remembers the same operation for the session. */
export type ApprovalAnswer = boolean | "session" | DetailedAnswer;
/** Tools whose `command` argument the user may change while approving. */
export const COMMAND_TOOLS: readonly string[] = ["shell", "terminal_start"];
export type PermissionRequest = {
  capability?: { kind: "file"; path: string; write: boolean };
  /** Set by the runtime when "Allow for this session" may be offered. */
  grantable?: boolean;
  scope?: string;
  id: string;
  sessionId: string;
  /** Host-assigned authority for a live delegated task; never supplied by responders. */
  authoritySessionId?: string;
  tool: string;
  reason: string;
  arguments: Record<string, unknown>;
};
export interface ToolContext {
  /** Recheck cancellation and execution ownership after an asynchronous wait. */
  checkpoint?(): Promise<void>;
  readonlyResources?: readonly string[];
  /** Extra workspace roots for this session (absolute, real paths): file
   * tools and the command sandbox treat them like `cwd`. */
  roots?: readonly string[];
  outputDirectory?: string;
  /** Whether the current model accepts images; undefined when unknown. */
  supportsImages?: boolean;
  cwd: string;
  sessionId: string;
  signal: AbortSignal;
  callId: string;
  parentCallId?: string;
  /** Current model run, when the call belongs to one. */
  runId?: string;
  plan?: PlanReference;
  depth: number;
  budget: RunBudget;
  scope?: string;
  approve(
    reason: string,
    capability?: PermissionRequest["capability"],
  ): Promise<boolean>;
  invoke(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
  emit(type: string, data: Record<string, unknown>): Promise<void>;
}
export interface Tool {
  deferred?: boolean;
  /**
   * May run beside its neighbours of the same reply that say so too: it
   * changes nothing itself, or, as a subagent, was told not to overlap.
   */
  parallel?: boolean;
  name: string;
  description: string;
  schema: z.ZodType;
  parameters?: Record<string, unknown>;
  /** Description for one model request, given the other tools it carries. */
  describe?(tools: readonly ToolDefinition[]): string;
  execute(args: any, context: ToolContext): Promise<ToolResult>;
}
export type ModelSettings = {
  contextWindow?: number;
  reasoning?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  speed?: "default" | "priority" | "flex";
};
/** Optional host declaration for this exact compatible endpoint and model. */
export type EndpointCapabilities = {
  contextWindow?: number;
  maxOutputTokens?: number;
  images?: boolean;
  reasoning?: Array<NonNullable<ModelSettings["reasoning"]>>;
};
export type ModelSelection = {
  provider: string;
  model: string;
  /** One of the provider's other accounts; its default account when absent. */
  account?: string;
  settings: ModelSettings;
  baseUrl?: string;
  endpointCapabilities?: EndpointCapabilities;
};
export type Session = {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  parentId?: string;
  modelSelection?: ModelSelection;
};
export type AgentEvent = {
  sessionId: string;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  timestamp: number;
};
export type MessagePage = {
  items: Array<{
    seq: number;
    message: Message & {
      imageCount?: number;
      fileCount?: number;
      /** Errors of runs that failed after this message, before the next. */
      runError?: string;
    };
  }>;
  hasOlder: boolean;
  hasNewer: boolean;
};
export type SessionLease = { owner: string; epoch: number };
export type ContextCheckpoint = {
  seq: number;
  throughSeq: number;
  summary: string;
  timestamp: number;
};
export type ContextCheckpointInput = {
  shrinkOnly?: boolean;
  pinnedFrom?: number;
  throughSeq: number;
  summary: string;
  expectedCheckpointSeq: number;
  expectedLastMessageSeq: number;
};
export type ContextHistory = {
  pinnedFrom?: number;
  rollingThrough?: number;
  messages: Message[];
  omitted: number;
  lastMessageSeq: number;
  checkpoint?: ContextCheckpoint;
};
export interface EventStore {
  createSession(
    cwd: string,
    title?: string,
    parentId?: string,
    modelSelection?: ModelSelection,
  ): Promise<Session>;
  sessions(
    offset?: number,
    limit?: number,
    cwd?: string,
    query?: string,
  ): Promise<Session[]>;
  session(id: string): Promise<Session | undefined>;
  messagePage(
    sessionId: string,
    options?: { before?: number; after?: number; limit?: number },
  ): Promise<MessagePage>;
  latestSeq(sessionId: string): Promise<number>;
  append(
    sessionId: string,
    type: string,
    data: Record<string, unknown>,
    lease?: SessionLease,
  ): Promise<AgentEvent>;
  events(
    sessionId: string,
    after?: number,
    limit?: number,
  ): Promise<AgentEvent[]>;
  messages(sessionId: string, limit?: number): Promise<Message[]>;
  /** Bounded model history, starting at a user turn when older messages are omitted. */
  contextHistory(
    sessionId: string,
    options?: {
      after?: number;
      /** Plan a cut at a completed batch, pinning users from this cursor. */
      rollingFrom?: number;
      includeLatest?: boolean;
      /** Allow an empty, explicitly omitted tail for paged recovery. */
      active?: boolean;
    },
  ): Promise<ContextHistory>;
  contextSourcePage(
    sessionId: string,
    options: { after: number; through: number; limit?: number },
  ): Promise<Array<{ seq: number; message: Message }>>;
  commitContextCheckpoint(
    sessionId: string,
    checkpoint: ContextCheckpointInput,
    lease: SessionLease,
    signal?: AbortSignal,
  ): Promise<ContextCheckpoint>;
  acquireLease(
    sessionId: string,
    owner: string,
  ): Promise<SessionLease | undefined>;
  renewLease(sessionId: string, lease: SessionLease): Promise<boolean>;
  assertLease(sessionId: string, lease?: SessionLease): Promise<void>;
  releaseLease(sessionId: string, lease: SessionLease): Promise<void>;
  close(): Promise<void>;
}
export interface AgentBackend {
  prompt(
    text: string,
    images?: ImageInput[],
    origin?: { scope?: string; commandId?: string },
    files?: FileInput[],
  ): Promise<void>;
  cancel(): void;
  steer(text: string): void | Promise<void | string>;
  subscribe(fn: (event: AgentEvent) => void): () => void;
}
export interface Plugin {
  id: string;
  apiVersion: 1;
  setup(
    host: PluginHost,
  ): Promise<void | (() => Promise<void>)> | void | (() => Promise<void>);
}
export interface PluginExecutionContext {
  invocationId: string;
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  checkpoint(): Promise<void>;
}
export type PluginCommand = (
  args: string,
  context: PluginExecutionContext,
) => Promise<string>;
export type PluginView = (context: PluginExecutionContext) => Promise<string>;
export interface PluginHost {
  registerProvider(id: string, factory: () => Promise<ProviderAdapter>): void;
  onEvent(listener: (event: AgentEvent) => void): void;
  registerView(id: string, render: PluginView): void;
  registerTool(tool: Tool): void;
  registerTools(tools: Tool[]): void;
  unregisterTools(names: string[]): void;
  registerCommand(name: string, run: PluginCommand): void;
}
