import {
  accountCredentials,
  accountKey,
  parseAccountKey,
} from "./credentials.ts";
import {
  link,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  isBuiltinDemo,
  modelCapabilities,
  modelSettingsSchema,
  endpointCapabilitiesSchema,
} from "./settings.ts";
import { endpointModel } from "./endpoint.ts";
import { login as ownLogin } from "./auth.ts";
import {
  builtinModel,
  builtinModels,
  setDiscoveredModels,
  setLiveModels,
} from "./models.ts";
import { discoverModels, readDiscovered, saveDiscovered } from "./discovery.ts";
import {
  anthropicEnvSource,
  builtinProviders,
  CLAUDE_SUBSCRIPTION_UNSUPPORTED,
  type BuiltinProvider,
} from "./providers.ts";
import type { ModelSelection } from "@ogma/core/types";
import * as z from "zod";
import {
  ModelPreferenceStore,
  type ModelReference,
} from "./model-preferences.ts";
const selectionSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    settings: modelSettingsSchema.default({}),
    baseUrl: z.url().optional(),
    endpointCapabilities: endpointCapabilitiesSchema.optional(),
  })
  .refine(
    (selection) => !selection.endpointCapabilities || !!selection.baseUrl,
    "Endpoint capabilities require a base URL",
  );
export async function readModelDefault(
  home: string,
): Promise<ModelSelection | undefined> {
  try {
    return selectionSchema.parse(
      JSON.parse(await readFile(join(home, "model-selection.json"), "utf8")),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
import type {
  AuthInteraction,
  AuthType,
  CredentialStore,
  ProviderModel,
} from "./types.ts";
const isOwn = (provider: string) => Object.hasOwn(builtinProviders, provider);

/** Where a provider Ogma serves itself finds a credential in the environment. */
function ownCheck(own: BuiltinProvider) {
  const source =
    own.id === "anthropic"
      ? anthropicEnvSource()
      : own.apiKey?.envVars.find((name) => process.env[name]?.trim());
  return source === undefined ? undefined : { source };
}

export type ProviderChoice = {
  id: string;
  name: string;
  configured: boolean;
  stored: boolean;
  /** Metadata only: saved credentials have not necessarily been verified. */
  source?: "stored" | "environment" | "none" | "unknown";
  credentialType?: AuthType;
  ambientSource?: string;
  statusReason?: string;
  methods: Array<{ id: AuthType; label: string }>;
};
export type ModelChoice = {
  provider: string;
  id: string;
  name: string;
  capabilities?: ReturnType<typeof modelCapabilities>;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A random UUID that identifies this Ogma installation to providers that
 * register devices (Sign in with ChatGPT). Created on first use; concurrent
 * processes agree on the first one written.
 */
export async function installationId(home: string): Promise<string> {
  const path = join(home, "device-id");
  const read = async () => {
    const value = (await readFile(path, "utf8")).trim();
    if (!UUID.test(value)) throw Error(`Invalid installation id in ${path}`);
    return value;
  };
  try {
    return await read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  // Written in full first, then linked into place: a reader never sees a
  // partial file, and the link fails if another process got there first.
  const temp = `${path}.${id}.tmp`;
  await writeFile(temp, id + "\n", { mode: 0o600 });
  try {
    await link(temp, path);
    return id;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return read();
  } finally {
    await unlink(temp).catch(() => {});
  }
}
const subscriptionTTL = 6 * 60 * 60 * 1000;
// ACP sessions share the same cache. Merge concurrent provider writes in order.
let pendingSave = Promise.resolve();
const refreshing = new Map<string, Promise<string | undefined>>();
const retryAfter = new Map<string, number>();

export class ProviderCatalog {
  private preferences: ModelPreferenceStore;
  constructor(
    private home: string,
    readonly credentials: CredentialStore,
  ) {
    this.preferences = new ModelPreferenceStore(home);
  }
  async providers(): Promise<ProviderChoice[]> {
    const stored = new Map(
      (await this.credentials.list()).map((v) => [v.providerId, v.type]),
    );
    const choices = Object.values(builtinProviders).map((own) => {
      const source = ownCheck(own)?.source;
      const isStored = stored.has(own.id);
      return {
        id: own.id,
        name: own.name,
        configured: isStored || source !== undefined,
        stored: isStored,
        source: isStored
          ? ("stored" as const)
          : source !== undefined
            ? ("environment" as const)
            : ("none" as const),
        credentialType: stored.get(own.id),
        ambientSource: source,
        methods: [
          ...(own.oauth
            ? [
                {
                  id: "oauth" as const,
                  label: own.oauth.loginLabel ?? "Sign in with an account",
                },
              ]
            : []),
          ...(own.apiKey
            ? [{ id: "api_key" as const, label: "Sign in with an API key" }]
            : []),
        ],
      };
    });
    return choices.sort(
      (a, b) =>
        Number(b.configured) - Number(a.configured) ||
        a.name.localeCompare(b.name),
    );
  }
  private discoveredLoaded?: Promise<void>;
  /** Loads the models earlier refreshes found; once per catalog. */
  loadDiscovered() {
    return (this.discoveredLoaded ??= readDiscovered(this.home).then(
      (saved) => {
        const legacy: ProviderModel[] = [];
        for (const [provider, entry] of Object.entries(saved)) {
          if (!entry || !Array.isArray(entry.models)) continue;
          if (entry.live && entry.models.length > 0) {
            setLiveModels(provider, entry.models);
          } else {
            legacy.push(...entry.models);
          }
        }
        if (legacy.length > 0) setDiscoveredModels(legacy);
      },
    ));
  }
  private refreshCoalesced(
    provider: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const key = JSON.stringify([this.home, provider]);
    const existing = refreshing.get(key);
    if (existing) return existing;
    const run = this.refresh(provider, signal, true).finally(() => {
      refreshing.delete(key);
    });
    refreshing.set(key, run);
    return run;
  }
  private async refreshSubscriptions(provider?: string) {
    if (process.env.OGMA_OFFLINE === "1") return;
    if (provider && !builtinProviders[provider]?.oauth?.isSubscription) return;
    const accounts = (await this.credentials.list()).filter(
      ({ providerId, type }) =>
        type === "oauth" &&
        (!provider || provider === providerId) &&
        builtinProviders[providerId]?.oauth?.isSubscription,
    );
    if (!accounts.length) return;
    const saved = await readDiscovered(this.home);
    await Promise.all(
      accounts.map(async ({ providerId: id }) => {
        const entry = saved[id];
        const cached = entry?.live && entry.models?.length;
        if (cached && Date.now() - entry.fetchedAt < subscriptionTTL) return;
        const key = JSON.stringify([this.home, id]);
        if (!refreshing.has(key) && (retryAfter.get(key) ?? 0) > Date.now())
          return;
        retryAfter.set(key, Date.now() + 60_000);
        const run = this.refreshCoalesced(id, AbortSignal.timeout(8000)).catch(
          () => undefined,
        );
        if (!cached) await run;
      }),
    );
  }
  async available(provider?: string): Promise<ModelChoice[]> {
    if (provider !== undefined && !isOwn(provider)) return [];
    await this.loadDiscovered();
    await this.refreshSubscriptions(provider).catch(() => undefined);
    return builtinModels(provider).map((m: ProviderModel) => ({
      provider: m.provider,
      id: m.id,
      name: m.name,
      capabilities: modelCapabilities(m),
    }));
  }
  /**
   * Asks the provider for its live model list with the saved credential,
   * replacing stale static entries for that provider. `online` false (after a
   * login) only reloads cached entries. Returns a warning, or undefined.
   */
  async refresh(provider: string, signal: AbortSignal, online = true) {
    signal.throwIfAborted();
    if (!online || !isOwn(provider)) return undefined as string | undefined;
    try {
      const models = await discoverModels(provider, this.credentials, signal);
      if (models.length > 0) {
        const write = pendingSave.then(async () => {
          const saved = await readDiscovered(this.home);
          saved[provider] = { fetchedAt: Date.now(), live: true, models };
          await saveDiscovered(this.home, saved);
          setLiveModels(provider, models);
          retryAfter.delete(JSON.stringify([this.home, provider]));
        });
        pendingSave = write.catch(() => {});
        await write;
      }
      this.discoveredLoaded = Promise.resolve();
      return undefined;
    } catch (error) {
      signal.throwIfAborted();
      return error instanceof Error ? error.message : String(error);
    }
  }
  /**
   * The extra accounts with saved credentials: the ones beside each
   * provider's default account, which `providers()` reports.
   */
  async accounts() {
    return (await this.credentials.list()).flatMap((info) => {
      const { provider, account } = parseAccountKey(info.providerId);
      return account !== undefined && isOwn(provider)
        ? [{ providerId: provider, account, credentialType: info.type }]
        : [];
    });
  }
  /** Signs in to the provider's default account, or to `account`. */
  async login(
    provider: string,
    type: AuthType,
    interaction: AuthInteraction,
    account?: string,
  ) {
    if (!isOwn(provider)) throw new Error(`Unknown provider ${provider}`);
    if (provider === "anthropic" && type === "oauth")
      throw new Error(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
    accountKey(provider, account); // Rejects a malformed label first.
    await ownLogin(
      builtinProviders[provider]!,
      type,
      interaction,
      accountCredentials(this.credentials, provider, account),
      {
        deviceId: await installationId(this.home),
      },
    );
    if (process.env.OGMA_OFFLINE !== "1") {
      void this.refreshCoalesced(provider, AbortSignal.timeout(8000)).catch(
        () => undefined,
      );
    }
  }
  /** Forgets the saved credential; environment keys are left alone. */
  async logout(provider: string, signal?: AbortSignal, account?: string) {
    signal?.throwIfAborted();
    await this.credentials.delete(accountKey(provider, account), { signal });
  }
  readPreferences() {
    return this.preferences.read();
  }
  setFavorite(model: ModelReference, enabled: boolean) {
    return this.preferences.setFavorite(model, enabled);
  }
  recordRecent(model: ModelReference) {
    return this.preferences.recordRecent(model);
  }
  async capabilities(
    selection: Pick<
      ModelSelection,
      "provider" | "model" | "baseUrl" | "endpointCapabilities"
    >,
  ) {
    const { provider, model } = selection;
    if (selection.baseUrl)
      return modelCapabilities(
        endpointModel(selection),
        selection.endpointCapabilities ?? null,
      );
    if (selection.endpointCapabilities)
      throw Error("Endpoint capabilities require a base URL");
    if (isBuiltinDemo(selection))
      return {
        contextWindow: 32000,
        maxOutputTokens: 8192,
        images: true,
        reasoning: ["off"] as const,
        speed: ["default"] as const,
        source: "catalog" as const,
        unknown: [],
      };
    await this.loadDiscovered();
    const selected = isOwn(provider)
      ? builtinModel(provider, model)
      : undefined;
    if (!selected) throw Error("Model not found");
    return modelCapabilities(selected);
  }
  async readDefault() {
    return readModelDefault(this.home);
  }
  async saveDefault(selection: ModelSelection) {
    const temp = join(this.home, ".model-" + randomUUID() + ".tmp");
    await writeFile(temp, JSON.stringify(selectionSchema.parse(selection)), {
      mode: 0o600,
    });
    await rename(temp, join(this.home, "model-selection.json"));
  }
}
