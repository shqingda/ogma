// Ogma's own provider-facing types. Everything outside this package imports
// auth, credential and model types from here, never from pi-ai, so pi-ai can
// be replaced inside this package without touching the TUI, CLI or tests.
//
// The auth and credential shapes match pi-ai 1.5.2 structurally, so stores and
// callbacks written against them can still be handed to pi-ai while it remains
// the transport (until C8).

/** Reasoning effort a model may be asked for. */
export type ThinkingLevel =
  "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Prices in dollars per million tokens. */
export type ModelRates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/**
 * A model as the catalog describes it. Ogma's own table (`models.json`) and
 * pi-ai's models, for the providers still served by pi-ai, share this shape.
 */
export type ProviderModel = {
  id: string;
  name: string;
  /** The wire API, such as "openai-responses" or "anthropic-messages". */
  api: string;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  /** Per level: the value to send, or null when the level is unsupported. */
  thinkingLevelMap?: Partial<Record<"off" | ThinkingLevel, string | null>>;
  input: ("text" | "image")[];
  /** Rates, with higher `tiers` once a request's input passes a threshold. */
  cost: ModelRates & {
    tiers?: readonly (ModelRates & { inputTokensAbove: number })[];
  };
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  /** Provider-specific request options, read by that provider's transport. */
  compat?: object;
};

// ---------------------------------------------------------------------------
// Credentials

export interface ApiKeyCredential {
  type: "api_key";
  key?: string;
  /** Provider-scoped config values, such as account or gateway ids. */
  env?: Record<string, string>;
}

export interface OAuthCredential {
  type: "oauth";
  refresh: string;
  access: string;
  /** Expiry as a Unix time in milliseconds. */
  expires: number;
  [key: string]: unknown;
}

/** One credential per provider id. */
export type Credential = ApiKeyCredential | OAuthCredential;

/** Credential metadata without secrets, for status and account lists. */
export interface CredentialInfo {
  providerId: string;
  type: Credential["type"];
}

export interface AuthOperationOptions {
  signal?: AbortSignal;
}

/**
 * Credential storage keyed by provider id. `modify` is the only write path and
 * is serialized per provider, so a token refresh and a login cannot race.
 * `read` resolves undefined for a missing entry; methods reject only when the
 * storage itself fails.
 */
export interface CredentialStore {
  read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined>;
  list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]>;
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined>;
  delete(providerId: string, options?: AuthOperationOptions): Promise<void>;
}

/** A credential store held in memory, for tests and throwaway catalogs. */
export class InMemoryCredentialStore implements CredentialStore {
  private credentials = new Map<string, Credential>();
  private chains = new Map<string, Promise<unknown>>();

  /** Runs tasks for one provider id one at a time, in order. */
  private enqueue<T>(
    providerId: string,
    task: () => Promise<T>,
    options?: AuthOperationOptions,
  ): Promise<T> {
    const signal = options?.signal;
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => {});
      signal?.throwIfAborted();
      return task();
    })();
    const tail = queued.catch(() => {});
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    if (!signal) return queued;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      queued
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  async read(providerId: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return this.credentials.get(providerId);
  }

  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return [...this.credentials].map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ) {
    return this.enqueue(
      providerId,
      async () => {
        const current = this.credentials.get(providerId);
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next !== undefined) this.credentials.set(providerId, next);
        return next ?? current;
      },
      options,
    );
  }

  delete(providerId: string, options?: AuthOperationOptions) {
    return this.enqueue(
      providerId,
      async () => {
        this.credentials.delete(providerId);
      },
      options,
    );
  }
}

// ---------------------------------------------------------------------------
// Login

export type AuthType = "api_key" | "oauth";

/** A question shown to the user during login; `select` resolves to an option id. */
export type AuthPrompt = { signal?: AbortSignal } & (
  | { type: "text"; message: string; placeholder?: string }
  | { type: "secret"; message: string; placeholder?: string }
  | {
      type: "select";
      message: string;
      options: readonly { id: string; label: string; description?: string }[];
    }
  | { type: "manual_code"; message: string; placeholder?: string }
);

/** How a login flow talks to the user: questions, progress and cancellation. */
export interface AuthInteraction {
  signal?: AbortSignal;
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
}

/** Progress reported by a login flow. */
export type AuthEvent =
  | {
      type: "info";
      message: string;
      links?: readonly { url: string; label?: string }[];
    }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      openBrowserOnConfirm?: boolean;
      copyCodeOnConfirm?: boolean;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

// ---------------------------------------------------------------------------
// Transcript. These are the message shapes Ogma stores as an assistant turn's
// `providerData` and replays to providers. They match pi-ai 1.5.2's messages,
// so sessions saved through either transport replay through the other.

export type TextContent = {
  type: "text";
  text: string;
  textSignature?: string;
};
export type ThinkingContent = {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
};
export type ImageContent = { type: "image"; data: string; mimeType: string };
export type ToolCall = {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
  /** The tool namespace a Responses API model called the tool in. */
  namespace?: string;
  /** Set when the model sent arguments that are not a JSON object. */
  argumentsError?: string;
  /**
   * Who made the call when it was not the model itself: Anthropic code
   * execution (programmatic tool calling) and the run that called it.
   */
  caller?: { type: string; tool_id?: string };
};
/**
 * A provider's own block kept verbatim for replay to the same API, such as
 * Anthropic's `server_tool_use` and `code_execution_tool_result`. Other
 * providers never see it.
 */
export type ProviderBlock = {
  type: "providerBlock";
  api: string;
  block: Record<string, unknown>;
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` cached for one hour (Anthropic), priced higher. */
  cacheWrite1h?: number;
  reasoning?: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    /** `total` is the provider's billed amount (OpenRouter), not a price-table estimate. */
    totalFromProvider?: boolean;
  };
};

export type StopReason =
  "stop" | "length" | "toolUse" | "error" | "aborted" | "pending";

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall | ProviderBlock)[];
  api: string;
  provider: string;
  model: string;
  responseId?: string;
  responseModel?: string;
  usage: Usage;
  stopReason: StopReason;
  rawStopReason?: string;
  errorMessage?: string;
  timestamp: number;
  /** Time from the start of the request to the end of the turn, in milliseconds. */
  durationMs?: number;
  /**
   * The provider's reasoning level for this turn when it is sent as a
   * mid-conversation configuration update (OpenAI Responses), so a later turn
   * can replay it in place.
   */
  providerThinkingLevel?: string;
  /** Recoverable events of the request, such as a resend after a rejection. */
  diagnostics?: Diagnostic[];
  /** The Anthropic code execution container this turn ran in. */
  container?: string;
}

export interface Diagnostic {
  type: string;
  timestamp: number;
  error?: { message: string };
  details?: Record<string, unknown>;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  isError: boolean;
  timestamp: number;
}

export type TranscriptMessage =
  UserMessage | AssistantMessage | ToolResultMessage;

/** A tool as declared to the model: name, description and JSON-schema parameters. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Events a transport yields while streaming one assistant turn. */
export type TransportEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | {
      type: "done";
      reason: "stop" | "length" | "toolUse";
      message: AssistantMessage;
    }
  | { type: "error"; reason: "error" | "aborted"; error: AssistantMessage };
