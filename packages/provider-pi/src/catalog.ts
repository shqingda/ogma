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
import { builtinModel, builtinModels } from "./models.ts";
import {
  anthropicEnvSource,
  builtinProviders,
  CLAUDE_SUBSCRIPTION_UNSUPPORTED,
  type BuiltinProvider,
} from "./providers.ts";
import type { ModelSelection } from "../../core/src/types.ts";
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
  MutableModels,
  ModelsStore,
  ModelsStoreEntry,
} from "@earendil-works/pi-ai";
import {
  InMemoryCredentialStore,
  type AuthInteraction,
  type AuthType,
  type CredentialStore,
  type ProviderModel,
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
class CatalogCache implements ModelsStore {
  constructor(private home: string) {}
  async read(id: string) {
    try {
      return JSON.parse(
        await readFile(join(this.home, "models", id + ".json"), "utf8"),
      ) as ModelsStoreEntry;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return undefined;
    }
  }
  async write(id: string, entry: ModelsStoreEntry) {
    const dir = join(this.home, "models");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, id + "." + randomUUID() + ".tmp");
    await writeFile(temp, JSON.stringify(entry), { mode: 0o600 });
    await rename(temp, join(dir, id + ".json"));
  }
  async delete(id: string) {
    const { rm } = await import("node:fs/promises");
    await rm(join(this.home, "models", id + ".json"), { force: true });
  }
}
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
export class ProviderCatalog {
  private models?: MutableModels;
  private browsing?: MutableModels;
  private preferences: ModelPreferenceStore;
  constructor(
    private home: string,
    readonly credentials: CredentialStore,
  ) {
    this.preferences = new ModelPreferenceStore(home);
  }
  async collection() {
    if (!this.models) {
      const { createModels } = await import("@earendil-works/pi-ai");
      const { builtinModels } =
        await import("@earendil-works/pi-ai/providers/all");
      const browsing = builtinModels({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new CatalogCache(this.home),
      });
      // Pi's offline refresh still reads credentials. Restore cached models with
      // an empty store, then share the providers with the authenticated runtime.
      await browsing.refresh({ allowNetwork: false });
      const models = createModels({
        credentials: this.credentials,
        modelsStore: new CatalogCache(this.home),
      });
      for (const provider of browsing.getProviders())
        models.setProvider(provider);
      this.browsing = browsing;
      this.models = models;
    }
    return this.models;
  }
  async providers(): Promise<ProviderChoice[]> {
    const models = await this.collection();
    const stored = new Map(
      (await this.credentials.list()).map((v) => [v.providerId, v.type]),
    );
    // pi-ai's providers, then endpoints only Ogma serves.
    const listed = models.getProviders();
    const entries = [
      ...listed.map((p) => ({ id: p.id, name: p.name, pi: p })),
      ...Object.values(builtinProviders)
        .filter((own) => !listed.some((p) => p.id === own.id))
        .map((own) => ({ id: own.id, name: own.name, pi: undefined })),
    ];
    const choices = await Promise.all(
      entries.map(async (p) => {
        // Providers Ogma serves itself sign in only the ways Ogma offers.
        const own = Object.hasOwn(builtinProviders, p.id)
          ? builtinProviders[p.id]
          : undefined;
        const oauth = own ? own.oauth : p.pi!.auth.oauth;
        const apiKeyLogin = own ? !!own.apiKey : !!p.pi!.auth.apiKey?.login;
        let ambientSource: string | undefined;
        let ambient = false;
        let statusReason: string | undefined;
        try {
          // pi-ai would also count a Claude subscription token or federation.
          const check = own
            ? ownCheck(own)
            : await this.browsing!.checkAuth(p.id);
          ambient = !!check;
          ambientSource = check?.source;
        } catch {
          statusReason = "Environment availability could not be checked";
        }
        return {
          id: p.id,
          name: p.name,
          configured: stored.has(p.id) || ambient,
          stored: stored.has(p.id),
          source: stored.has(p.id)
            ? ("stored" as const)
            : ambient
              ? ("environment" as const)
              : statusReason
                ? ("unknown" as const)
                : ("none" as const),
          credentialType: stored.get(p.id),
          ambientSource,
          statusReason,
          methods: [
            ...(oauth
              ? [
                  {
                    id: "oauth" as const,
                    label: oauth.loginLabel ?? "Sign in with an account",
                  },
                ]
              : []),
            ...(apiKeyLogin
              ? [{ id: "api_key" as const, label: "Sign in with an API key" }]
              : []),
          ],
        };
      }),
    );
    return choices.sort(
      (a, b) =>
        Number(b.configured) - Number(a.configured) ||
        a.name.localeCompare(b.name),
    );
  }
  async available(provider?: string): Promise<ModelChoice[]> {
    const choice = (m: ProviderModel) => ({
      provider: m.provider,
      id: m.id,
      name: m.name,
      capabilities: modelCapabilities(m),
    });
    // Providers Ogma serves itself list Ogma's own table without loading pi-ai.
    if (provider !== undefined && isOwn(provider))
      return builtinModels(provider).map(choice);
    // Every model: pi-ai's provider order, with Ogma's table for its own,
    // then the endpoints only Ogma serves.
    const models: ProviderModel[] = [];
    const listed = new Set<string>();
    for (const m of (await this.collection()).getModels(provider)) {
      if (!isOwn(m.provider)) models.push(m);
      else if (!listed.has(m.provider)) {
        listed.add(m.provider);
        models.push(...builtinModels(m.provider));
      }
    }
    if (provider === undefined)
      models.push(...builtinModels().filter((m) => !listed.has(m.provider)));
    return models.map(choice);
  }
  async refresh(provider: string, signal: AbortSignal) {
    const result = await (
      await this.collection()
    ).refresh({ providers: [provider], force: true, signal });
    return result.errors.get(provider)?.message;
  }
  async login(provider: string, type: AuthType, interaction: AuthInteraction) {
    // Providers Ogma serves itself also log in through Ogma's own flows,
    // where Ogma has one for this kind of login.
    const own = Object.hasOwn(builtinProviders, provider)
      ? builtinProviders[provider]
      : undefined;
    if (own) {
      if (provider === "anthropic" && type === "oauth")
        throw new Error(CLAUDE_SUBSCRIPTION_UNSUPPORTED);
      await ownLogin(own, type, interaction, this.credentials, {
        deviceId: await installationId(this.home),
      });
      return;
    }
    await (
      await this.collection()
    ).login(provider, type, interaction, { agentName: "Ogma" });
  }
  async logout(provider: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await (await this.collection()).logout(provider, { signal });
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
    const selected = isOwn(provider)
      ? builtinModel(provider, model)
      : (await this.collection()).getModel(provider, model);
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
