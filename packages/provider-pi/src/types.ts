// Ogma's own provider-facing types. Everything outside this package imports
// auth, credential and model types from here, never from pi-ai, so pi-ai can
// be replaced inside this package without touching the TUI, CLI or tests.
//
// The auth and credential shapes match pi-ai 1.5.2 structurally, so stores and
// callbacks written against them can still be handed to pi-ai while it remains
// the transport (until C8).
import type { Api, Model } from "@earendil-works/pi-ai";

/** Reasoning effort a model may be asked for. */
export type ThinkingLevel =
  "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * A model description as the catalog reports it. Still pi-ai's shape; C6
 * replaces it with Ogma's own model table.
 */
export type ProviderModel = Model<Api>;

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
