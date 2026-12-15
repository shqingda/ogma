// Credentials for built-in providers: which key a request sends, OAuth token
// refresh, and saving the result of a login. Follows pi-ai 1.5.2's rules so a
// provider behaves the same whichever transport serves it:
//
// - An explicit key wins. Otherwise a stored credential owns the provider: an
//   OAuth credential is refreshed when it has less than five minutes left, an
//   API key is used as stored. Environment variables are consulted only when
//   nothing is stored (or a stored API key is empty).
// - Refreshes run under the credential store's per-provider lock and re-check
//   expiry there, so concurrent requests and processes refresh once.
import type {
  ApiKeyCredential,
  AuthInteraction,
  AuthType,
  Credential,
  CredentialStore,
  OAuthCredential,
} from "./types.ts";

export type ApiKeyMethod = {
  /** e.g. "xAI API key". */
  name: string;
  /** Environment variables checked in order when nothing is stored. */
  envVars: readonly string[];
};

export type LoginOptions = {
  /** A stable UUID for this installation, for flows that register the device. */
  deviceId?: string;
};

export type OAuthMethod = {
  name: string;
  loginLabel: string;
  isSubscription: boolean;
  login(
    interaction: AuthInteraction & { signal: AbortSignal },
    options?: LoginOptions,
  ): Promise<OAuthCredential>;
  refresh(
    credential: OAuthCredential,
    signal: AbortSignal,
  ): Promise<OAuthCredential>;
  /** The bearer token a request sends for this credential. */
  apiKey(credential: OAuthCredential): string;
  /** The API base URL this account is served at, when the sign-in names one. */
  baseUrl?(credential: OAuthCredential): string | undefined;
};

export type ProviderAuth = {
  id: string;
  name: string;
  apiKey?: ApiKeyMethod;
  oauth?: OAuthMethod;
};

/** Refresh when a token has less than this left. */
const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60 * 1000;
/** A refresh that has started is bounded by this, not by the caller's signal. */
const OAUTH_REFRESH_TIMEOUT_MS = 15_000;

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function apiKeyFrom(
  method: ApiKeyMethod,
  credential: ApiKeyCredential | undefined,
  env: Env,
): string | undefined {
  if (credential?.key) return credential.key;
  for (const name of method.envVars) {
    const value = envValue(env, name);
    if (value) return value;
  }
  return undefined;
}

/**
 * The key or token to send for `provider`, or undefined when it is not
 * configured. Rejects when the store cannot be read or an OAuth refresh fails.
 */
export async function resolveApiKey(
  provider: ProviderAuth,
  credentials: CredentialStore | undefined,
  options: { apiKey?: string; signal?: AbortSignal; env?: Env } = {},
): Promise<string | undefined> {
  const signal = options.signal ?? new AbortController().signal;
  const env = options.env ?? process.env;
  signal.throwIfAborted();
  if (options.apiKey !== undefined && provider.apiKey)
    return apiKeyFrom(
      provider.apiKey,
      { type: "api_key", key: options.apiKey },
      env,
    );
  let stored: Credential | undefined;
  try {
    stored = await credentials?.read(provider.id, { signal });
  } catch (error) {
    throw authError(`Credential store read failed for ${provider.id}`, error);
  }
  if (stored?.type === "oauth" && provider.oauth)
    return storedOAuthKey(
      credentials!,
      provider.id,
      provider.oauth,
      stored,
      signal,
    );
  if (stored?.type === "api_key" && provider.apiKey)
    return apiKeyFrom(provider.apiKey, stored, env);
  if (stored) return undefined;
  return provider.apiKey
    ? apiKeyFrom(provider.apiKey, undefined, env)
    : undefined;
}

async function storedOAuthKey(
  credentials: CredentialStore,
  providerId: string,
  oauth: OAuthMethod,
  stored: OAuthCredential,
  signal: AbortSignal,
): Promise<string | undefined> {
  const expiresSoon = (credential: OAuthCredential) =>
    Date.now() + OAUTH_MINIMUM_VALIDITY_MS >= credential.expires;
  let credential = stored;
  if (expiresSoon(credential)) {
    const refreshed = await refreshStoredOAuth(
      credentials,
      providerId,
      oauth,
      expiresSoon,
      signal,
    );
    if (!refreshed) return undefined; // logged out meanwhile
    credential = refreshed;
  }
  try {
    return oauth.apiKey(credential);
  } catch (error) {
    throw authError(`OAuth auth derivation failed for ${providerId}`, error);
  }
}

/**
 * Refreshes a stored OAuth credential under the store's lock and saves the
 * result before the lock is released. `signal` cancels only the wait for the
 * lock: once a refresh starts the provider may already have rotated the
 * refresh token, so the refresh and the save run to completion (bounded by a
 * timeout) and are never abandoned halfway.
 */
async function refreshStoredOAuth(
  credentials: CredentialStore,
  providerId: string,
  oauth: OAuthMethod,
  needsRefresh: (credential: OAuthCredential) => boolean,
  signal: AbortSignal,
): Promise<OAuthCredential | undefined> {
  const lockWait = new AbortController();
  const cancelLockWait = () => lockWait.abort(signal.reason);
  signal.addEventListener("abort", cancelLockWait, { once: true });
  if (signal.aborted) cancelLockWait();
  let result: Credential | undefined;
  try {
    result = await credentials.modify(
      providerId,
      async (current) => {
        signal.removeEventListener("abort", cancelLockWait);
        signal.throwIfAborted();
        if (current?.type !== "oauth") return undefined; // logged out meanwhile
        if (!needsRefresh(current)) return undefined; // refreshed elsewhere
        try {
          return await oauth.refresh(
            current,
            AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS),
          );
        } catch (error) {
          throw authError(
            `OAuth refresh failed for ${providerId}`,
            error,
            RefreshError,
          );
        }
      },
      { signal: lockWait.signal },
    );
  } catch (error) {
    if (error instanceof RefreshError) throw error;
    signal.throwIfAborted();
    throw authError(`Credential store modify failed for ${providerId}`, error);
  } finally {
    signal.removeEventListener("abort", cancelLockWait);
  }
  return result?.type === "oauth" ? result : undefined;
}

class RefreshError extends Error {}

/**
 * An error whose message ends with its cause's, as pi-ai words them: callers
 * show only the message, so the underlying reason must be in it.
 */
export function authError(
  message: string,
  cause: unknown,
  Kind: new (message: string, options?: ErrorOptions) => Error = Error,
): Error {
  const detail = (
    cause instanceof Error
      ? cause.message || cause.name
      : typeof cause === "string"
        ? cause
        : String(cause)
  ).trim();
  return new Kind(
    cause === undefined || cause === null || !detail || message.includes(detail)
      ? message
      : `${message}: ${detail}`,
    { cause },
  );
}

/** Rejects with the signal's reason as soon as it aborts; the operation keeps running unobserved. */
function raceWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Runs a login and stores the credential it returns. Cancelling stops the
 * login, and the save as long as it has not started; a save in progress
 * completes.
 */
export async function login(
  provider: ProviderAuth,
  type: AuthType,
  interaction: AuthInteraction,
  credentials: CredentialStore,
  options?: LoginOptions,
): Promise<Credential> {
  const signal = interaction.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  let operation: Promise<Credential>;
  if (type === "oauth" && provider.oauth)
    operation = provider.oauth.login({ ...interaction, signal }, options);
  else if (type === "api_key" && provider.apiKey) {
    const name = provider.apiKey.name;
    operation = (async () => {
      signal.throwIfAborted();
      const key = await interaction.prompt({
        type: "secret",
        message: `Enter ${name}`,
        signal,
      });
      signal.throwIfAborted();
      return { type: "api_key", key } satisfies ApiKeyCredential;
    })();
  } else throw new Error(`${provider.name} does not support ${type} login`);
  const credential = await raceWithAbort(operation, signal);

  let started = false;
  let markStarted!: () => void;
  const startedSignal = new Promise<void>((resolve) => (markStarted = resolve));
  const mutation = credentials.modify(
    provider.id,
    async () => {
      started = true;
      markStarted();
      return credential;
    },
    { signal },
  );
  void mutation.catch(() => {});
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (!started) reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.race([startedSignal, mutation]).then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
      if (signal.aborted) onAbort();
    });
    await mutation;
  } catch (error) {
    signal.throwIfAborted();
    throw authError(`Credential store modify failed for ${provider.id}`, error);
  }
  return credential;
}

/**
 * The API base URL the provider's stored sign-in names, if any. Read after
 * `resolveApiKey`, which has already refreshed an expiring credential.
 */
export async function resolveOAuthBaseUrl(
  provider: ProviderAuth,
  credentials: CredentialStore | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!provider.oauth?.baseUrl || !credentials) return undefined;
  const stored = await credentials
    .read(provider.id, { signal })
    .catch(() => undefined);
  return stored?.type === "oauth" ? provider.oauth.baseUrl(stored) : undefined;
}
