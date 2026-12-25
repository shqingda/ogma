// HTTP for provider requests: one POST with a header timeout and caller
// cancellation, provider errors that keep their status and body, and the retry
// policy the official OpenAI and Anthropic SDKs use.

/** Time allowed until response headers arrive, as in the OpenAI SDK. */
export const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const MAX_ERROR_BODY_CHARS = 4000;

/** A non-2xx response, an error event inside a stream, or a failed connection. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly headers?: Headers,
    /** The parsed error object or raw body text, when there was one. */
    readonly body?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

export class AbortedError extends Error {
  constructor(message = "Request was aborted.") {
    super(message);
    this.name = "AbortError";
  }
}

export type PostOptions = {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  /**
   * How a JSON error body is worded: "openai" (default) uses its `error`
   * field; "anthropic", as the Anthropic SDK does, keeps the whole body;
   * "google", as @google/genai does, is the body as JSON, without the status
   * in front, and a failed connection keeps fetch's own message.
   */
  errorStyle?: "openai" | "anthropic" | "google";
};

/**
 * Sends a JSON POST and resolves with the response once its headers arrive.
 * Rejects with ProviderError for a non-2xx status (the body is read and kept)
 * or a failed connection, and with AbortedError when the caller aborts.
 */
export async function postJson(options: PostOptions): Promise<Response> {
  const controller = new AbortController();
  const signal = options.signal;
  if (signal?.aborted) throw new AbortedError();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(options.url, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch (error) {
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) throw new AbortedError();
    if (timedOut) throw new ProviderError("Request timed out.");
    const google = options.errorStyle === "google" && error instanceof Error;
    throw new ProviderError(
      google
        ? withCauseDetail(error.message, error.cause)
        : withCauseDetail("Connection error.", error),
      undefined,
      undefined,
      undefined,
      {
        cause: error,
      },
    );
  } finally {
    clearTimeout(timer);
  }
  // On success the listener stays: aborting the caller's signal while the body
  // streams aborts `controller`, which ends the body read.
  if (response.ok) return response;
  signal?.removeEventListener("abort", onAbort);
  throw await responseError(response, options.errorStyle);
}

/** Builds the error for a non-2xx response the way the provider's SDK words it. */
async function responseError(
  response: Response,
  style: PostOptions["errorStyle"] = "openai",
): Promise<Error> {
  if (style === "google") return googleResponseError(response);
  const text = await response.text().catch(() => "");
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const status = response.status;
  if (json !== undefined) {
    // As the SDK does: a JSON object without an `error` field is itself the error.
    const object =
      json && typeof json === "object"
        ? (json as { error?: unknown })
        : undefined;
    const error =
      style === "anthropic"
        ? json
        : object
          ? (object.error ?? object)
          : undefined;
    return new ProviderError(
      `${status} ${errorText(error) ?? "status code (no body)"}`,
      status,
      response.headers,
      error,
    );
  }
  return new ProviderError(
    text ? `${status} ${text}` : `${status} status code (no body)`,
    status,
    response.headers,
  );
}

/**
 * As @google/genai words a non-2xx response: a JSON body as it came (a JSON
 * content type with a malformed body fails with the parse error), any other
 * body wrapped as `{error: {message, code, status}}`.
 */
async function googleResponseError(response: Response): Promise<Error> {
  const status = response.status;
  const text = await response.text().catch(() => "");
  const body = response.headers
    .get("content-type")
    ?.includes("application/json")
    ? JSON.parse(text)
    : { error: { message: text, code: status, status: response.statusText } };
  const message = JSON.stringify(body);
  return status >= 400 && status < 600
    ? new ProviderError(message, status, response.headers)
    : new Error(message);
}

/** The message of an error object: its `message`, or the object as JSON. */
export function errorText(error: unknown): string | undefined {
  if (!error) return undefined;
  const message = (error as { message?: unknown }).message;
  if (message)
    return typeof message === "string" ? message : JSON.stringify(message);
  return JSON.stringify(error);
}

/**
 * The text Ogma shows for a failed request. With a status and an error body
 * that the message does not already contain, shows "<status>: <body>";
 * otherwise the message. A `prefix` (such as "xai API error") turns the
 * former into "<prefix> (<status>): <body>" and is also put before a message
 * that has a status.
 */
export function formatProviderError(error: unknown, prefix?: string): string {
  if (!(error instanceof Error)) return safeJson(error);
  if (!(error instanceof ProviderError))
    return withCauseDetail(error.message, error.cause);
  const body = bodyText(error.body);
  const status = error.status;
  if (
    status === undefined ||
    body === undefined ||
    error.message.includes(body)
  )
    return prefix !== undefined && status !== undefined
      ? `${prefix} (${status}): ${error.message}`
      : error.message;
  return prefix !== undefined
    ? `${prefix} (${status}): ${body}`
    : `${status}: ${body}`;
}

function bodyText(body: unknown): string | undefined {
  let text: string | undefined;
  if (typeof body === "string") text = body;
  else if (isPlainNonEmptyObject(body)) text = safeJson(body);
  text = text?.trim();
  if (!text) return undefined;
  return text.length <= MAX_ERROR_BODY_CHARS
    ? text
    : `${text.slice(0, MAX_ERROR_BODY_CHARS)}... [truncated ${text.length - MAX_ERROR_BODY_CHARS} chars]`;
}

function isPlainNonEmptyObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Object.keys(value).length > 0
  );
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Appends the deepest cause of a connection failure, e.g. "connect ECONNREFUSED ...". */
export function withCauseDetail(message: string, cause: unknown): string {
  let deepest: Error | undefined;
  let current = cause;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    deepest = current;
    current = current.cause;
  }
  if (!deepest) return message;
  let detail = (deepest.message || deepest.name).trim();
  const code = (deepest as { code?: unknown }).code;
  if (
    (typeof code === "string" || typeof code === "number") &&
    !detail.includes(String(code))
  )
    detail = detail ? `${detail} (${code})` : String(code);
  if (!detail || message.includes(detail)) return message;
  return message ? `${message}: ${detail}` : detail;
}

// ---------------------------------------------------------------------------
// Retries

export type RetryOptions = {
  /** Retries after the first attempt; 0 (the default) disables retrying. */
  maxRetries?: number;
  /** A server-requested delay above this fails at once; 0 removes the limit. */
  maxRetryDelayMs?: number;
  signal?: AbortSignal;
};

/**
 * Runs `request`, retrying connection failures, 408, 409, 429 and 5xx (or
 * whatever `x-should-retry` says) with the SDKs' backoff: `retry-after-ms`,
 * then `retry-after`, else 0.5 s doubling to 8 s with up to 25% jitter. The
 * wait between attempts stops at once when the caller aborts.
 */
export async function withRetries<T>(
  request: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (options.signal?.aborted) throw new AbortedError();
      if (
        attempt >= maxRetries ||
        !(error instanceof ProviderError) ||
        !retryable(error)
      )
        throw error;
      await sleep(
        retryDelay(error, attempt, options.maxRetryDelayMs),
        options.signal,
      );
    }
  }
}

/**
 * Failed outputs another model might answer, kept apart from the pi-ai
 * shaped message itself, with what is known about asking the same one again.
 */
export const unavailableOutputs = new WeakMap<
  object,
  { retryable: boolean; retryAfterMs?: number }
>();

const PASSING =
  /overloaded|rate.?limit|server_error|internal|unavailable|timeout|temporar/i;

/**
 * Whether the same model may answer a moment later, and when the server says.
 * A used-up quota is not waited for unless the server names a short wait.
 */
export function retryHint(error: unknown) {
  if (!(error instanceof ProviderError))
    return { retryable: error instanceof TypeError };
  const retryAfterMs = serverDelay(error);
  // An error inside the stream has no status; most of those are about the
  // request, so only the ones that say otherwise are tried again.
  if (error.status === undefined && error.body !== undefined)
    return { retryable: PASSING.test(`${safeJson(error.body)}`) };
  return {
    retryable:
      retryable(error) && (!exhausted(error) || retryAfterMs !== undefined),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/** How long a reply may be silent before it counts as lost. */
export const STREAM_LIMITS = {
  /** Before the first byte: a local model may still be reading the prompt. */
  firstByteMs: DEFAULT_TIMEOUT_MS,
  /** Between any two bytes, keepalives included. */
  silenceMs: 5 * 60_000,
  /** Keepalives but no content; long hidden thinking looks like this too. */
  contentMs: 20 * 60_000,
};

/** A body reader whose reads fail when the server stops sending. */
export function watchedReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let limit = STREAM_LIMITS.firstByteMs;
  return {
    cancel: () => reader.cancel(),
    async read() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(stalled("sent nothing", limit)),
              limit,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
        limit = STREAM_LIMITS.silenceMs;
      }
    },
  };
}

export function stalled(what: string, ms: number) {
  return new ProviderError(
    `The model stopped responding: it ${what} for ${Math.round(ms / 1000)} s.`,
  );
}

/**
 * Whether another model might answer where this request failed: rate limits,
 * an exhausted quota or credit, overload, server errors and network failures,
 * never bad requests or auth.
 */
export function unavailable(error: unknown): boolean {
  if (error instanceof AbortedError) return false;
  if (error instanceof ProviderError)
    return retryable(error) || exhausted(error);
  // fetch reports network failures as TypeError.
  return error instanceof TypeError;
}

/** A used-up quota or balance: another account or provider may still answer. */
function exhausted(error: ProviderError): boolean {
  return (
    error.status === 402 ||
    /\b(?:quota|usage limit|insufficient|credits?)\b/i.test(error.message)
  );
}

function retryable(error: ProviderError): boolean {
  const should = error.headers?.get("x-should-retry");
  if (should === "true") return true;
  if (should === "false") return false;
  if (error.status === undefined) return true;
  return (
    error.status === 408 ||
    error.status === 409 ||
    error.status === 429 ||
    error.status >= 500
  );
}

function retryDelay(
  error: ProviderError,
  attempt: number,
  maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number {
  const check = (ms: number) => {
    if (maxRetryDelayMs > 0 && ms > maxRetryDelayMs)
      throw new Error(
        `Server requested ${Math.ceil(ms / 1000)}s retry delay (max: ${Math.ceil(maxRetryDelayMs / 1000)}s). ${error.message}`,
      );
    return ms;
  };
  const asked = serverDelay(error);
  if (asked !== undefined) return check(asked);
  return Math.min(0.5 * 2 ** attempt, 8) * 1000 * (1 - Math.random() * 0.25);
}

/** The wait the server asked for: `retry-after-ms`, else `retry-after`. */
function serverDelay(error: ProviderError): number | undefined {
  const ms = Number.parseFloat(error.headers?.get("retry-after-ms") ?? "");
  if (Number.isFinite(ms)) return ms;
  const after = error.headers?.get("retry-after");
  if (!after) return undefined;
  const seconds = Number.parseFloat(after);
  const delay = Number.isNaN(seconds)
    ? Date.parse(after) - Date.now()
    : seconds * 1000;
  return Number.isFinite(delay) ? delay : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
