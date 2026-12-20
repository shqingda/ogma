import { mkdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Credential,
  CredentialStore,
  CredentialInfo,
  AuthOperationOptions,
} from "./types.ts";
import { sleep } from "@ogma/core/util";
/**
 * Sign-ins and API keys, in `credentials.json` of the data directory, which
 * only its owner can read. Not the system keychain: that knows a program by its
 * signature, so each update of Ogma would ask for the keychain's password.
 * Sandboxed commands cannot read the data directory, and the file tools treat
 * the name as sensitive.
 */
export class FileCredentials implements CredentialStore {
  private path: string;
  constructor(private home: string) {
    this.path = join(home, "credentials.json");
  }
  private async load(): Promise<Record<string, Credential>> {
    let text;
    try {
      text = await readFile(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
    try {
      const saved: unknown = JSON.parse(text);
      if (saved && typeof saved === "object" && !Array.isArray(saved))
        return saved as Record<string, Credential>;
    } catch {
      // The parser's message can quote the file.
    }
    throw Error(`${this.path} is damaged; remove it and sign in again`);
  }
  private async save(all: Record<string, Credential>) {
    const temp = join(this.home, `.credentials-${randomUUID()}.json`);
    try {
      await writeFile(temp, JSON.stringify(all), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await rename(temp, this.path);
    } catch (e) {
      await rm(temp, { force: true });
      throw e;
    }
  }
  async read(id: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    const all = await this.load();
    return Object.hasOwn(all, id) ? all[id] : undefined;
  }
  async list(options?: AuthOperationOptions): Promise<CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    return Object.entries(await this.load()).map(([providerId, { type }]) => ({
      providerId,
      type,
    }));
  }
  private async locked<T>(fn: () => Promise<T>, signal?: AbortSignal) {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const lock = join(this.home, ".auth.lock");
    const until = Date.now() + 15000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        await mkdir(lock, { mode: 0o700 });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let stale = false;
        try {
          const pid = Number(await readFile(join(lock, "pid"), "utf8"));
          if (Number.isSafeInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
            } catch (error) {
              stale = (error as NodeJS.ErrnoException).code === "ESRCH";
            }
          }
        } catch {
          const info = await stat(lock).catch(() => undefined);
          stale = !!info && Date.now() - info.mtimeMs > 30000;
        }
        if (stale) {
          const abandoned = lock + "." + randomUUID();
          try {
            await rename(lock, abandoned);
            await rm(abandoned, { recursive: true, force: true });
          } catch {}
          continue;
        }
        if (Date.now() > until)
          throw Error("Credential store is busy; retry sign-in.");
        await sleep(25);
      }
    }
    try {
      await writeFile(join(lock, "pid"), String(process.pid), {
        mode: 0o600,
        flag: "wx",
      });
      return await fn();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
  async modify(
    id: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ) {
    if (!/^[a-z0-9-]+$/.test(id)) throw Error("Invalid provider");
    return this.locked(async () => {
      const current = await this.read(id, options);
      const next = await fn(current);
      options?.signal?.throwIfAborted();
      if (next) await this.save({ ...(await this.load()), [id]: next });
      return next ?? current;
    }, options?.signal);
  }
  async delete(id: string, options?: AuthOperationOptions) {
    await this.locked(async () => {
      const { [id]: removed, ...rest } = await this.load();
      if (removed) await this.save(rest);
    }, options?.signal);
  }
}

/** A label naming one of several accounts of a provider: `work`, `team-2`. */
export const ACCOUNT_LABEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The credential store id of a provider's account: the provider id for its
 * default account, `provider--label` for another one.
 */
export function accountKey(provider: string, account?: string) {
  if (account === undefined) return provider;
  if (
    !ACCOUNT_LABEL.test(account) ||
    account.length > 32 ||
    account === "default"
  )
    throw Error(
      "Account labels use 1–32 lowercase letters, digits and single hyphens",
    );
  return `${provider}--${account}`;
}

/** Splits a credential store id into its provider and account label. */
export function parseAccountKey(id: string) {
  const at = id.indexOf("--");
  return at < 0
    ? { provider: id }
    : { provider: id.slice(0, at), account: id.slice(at + 2) };
}

/**
 * The store as one account of `provider` sees it: reads and writes for the
 * provider go to the account's own entry, so logins and token refreshes of
 * different accounts never touch each other.
 */
export function accountCredentials(
  store: CredentialStore,
  provider: string,
  account: string | undefined,
): CredentialStore {
  if (account === undefined) return store;
  const key = accountKey(provider, account);
  const map = (id: string) => (id === provider ? key : id);
  return {
    read: (id, options) => store.read(map(id), options),
    list: (options) => store.list(options),
    modify: (id, fn, options) => store.modify(map(id), fn, options),
    delete: (id, options) => store.delete(map(id), options),
  };
}
