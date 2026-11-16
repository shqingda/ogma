// `/model` › Refresh: asks a provider which models it serves, with the user's
// own credential, and keeps those Ogma's table lacks. Most listings give no
// prices or limits, so a discovered model gets conservative defaults: no
// reasoning setting, text only, a 32,000-token window unless the listing says
// otherwise, and no price (its cost shows as $0). Runs only when the user asks.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveApiKey } from "./auth.ts";
import { builtinModels } from "./models.ts";
import { builtinProviders, resolveAnthropicAuth } from "./providers.ts";
import { ANTHROPIC_API } from "./transport/anthropic-messages.ts";
import { GOOGLE_API } from "./transport/google-generative-ai.ts";
import { CHAT_COMPLETIONS_API } from "./transport/openai-chat.ts";
import type { CredentialStore, ProviderModel } from "./types.ts";

export const DISCOVERED_FILE = "discovered-models.json";
const DEFAULT_CONTEXT = 32_000;
const DEFAULT_OUTPUT = 8_192;

type Listed = {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** USD per million tokens. */
  input?: number;
  output?: number;
  images?: boolean;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
const positive = (value: unknown) => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0
    ? number
    : undefined;
};
const perMillion = (value: unknown) => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0
    ? number * 1e6
    : undefined;
};

/** OpenAI-style `{ data: [{ id }] }`, with OpenRouter's limits and prices. */
export function parseOpenAIModels(raw: unknown): Listed[] {
  const data = record(raw)?.data;
  if (!Array.isArray(data)) throw new Error("Invalid models response");
  return data.flatMap((value) => {
    const item = record(value);
    if (typeof item?.id !== "string" || !item.id) return [];
    const pricing = record(item.pricing);
    const top = record(item.top_provider);
    const modalities = record(item.architecture)?.input_modalities;
    return [
      {
        id: item.id,
        name: typeof item.name === "string" ? item.name : undefined,
        contextWindow: positive(item.context_length ?? item.context_window),
        maxTokens: positive(top?.max_completion_tokens),
        input: perMillion(pricing?.prompt),
        output: perMillion(pricing?.completion),
        images: Array.isArray(modalities)
          ? modalities.includes("image")
          : undefined,
      },
    ];
  });
}

/** Anthropic's `{ data: [{ id, display_name }] }`. */
export function parseAnthropicModels(raw: unknown): Listed[] {
  const data = record(raw)?.data;
  if (!Array.isArray(data)) throw new Error("Invalid models response");
  return data.flatMap((value) => {
    const item = record(value);
    if (typeof item?.id !== "string" || !item.id) return [];
    return [
      {
        id: item.id,
        name:
          typeof item.display_name === "string" ? item.display_name : undefined,
        contextWindow: positive(item.max_input_tokens),
        maxTokens: positive(item.max_tokens),
      },
    ];
  });
}

/** Gemini's `{ models: [{ name: "models/…" }] }`, chat models only. */
export function parseGoogleModels(raw: unknown): Listed[] {
  const data = record(raw)?.models;
  if (!Array.isArray(data)) throw new Error("Invalid models response");
  return data.flatMap((value) => {
    const item = record(value);
    if (typeof item?.name !== "string") return [];
    const methods = item.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes("generateContent"))
      return [];
    return [
      {
        id: item.name.replace(/^models\//, ""),
        name:
          typeof item.displayName === "string" ? item.displayName : undefined,
        contextWindow: positive(item.inputTokenLimit),
        maxTokens: positive(item.outputTokenLimit),
      },
    ];
  });
}

/** The table model new ones copy their endpoint and dialect from. */
function templateOf(provider: string): ProviderModel | undefined {
  const own = builtinModels(provider);
  return (
    own.find((model) => model.api === CHAT_COMPLETIONS_API) ??
    own.find((model) => model.api !== GOOGLE_API || provider === "google") ??
    own[0]
  );
}

/** A table-shaped model for one a provider listed. */
export function discoveredModel(
  template: ProviderModel,
  listed: Listed,
): ProviderModel {
  const contextWindow = listed.contextWindow ?? DEFAULT_CONTEXT;
  return {
    id: listed.id,
    name: listed.name ?? listed.id,
    api: template.api,
    provider: template.provider,
    baseUrl: template.baseUrl,
    reasoning: false,
    input: listed.images ? ["text", "image"] : ["text"],
    cost: {
      input: listed.input ?? 0,
      output: listed.output ?? 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow,
    maxTokens: Math.min(listed.maxTokens ?? DEFAULT_OUTPUT, contextWindow),
    ...(template.headers ? { headers: template.headers } : {}),
    ...(template.compat ? { compat: template.compat } : {}),
    discovered: true,
  } as ProviderModel;
}

/** Fetches `provider`'s listing; returns the models the table lacks. */
export async function discoverModels(
  provider: string,
  credentials: CredentialStore,
  signal: AbortSignal,
  env = process.env,
): Promise<ProviderModel[]> {
  const own = builtinProviders[provider];
  const template = templateOf(provider);
  if (!own || !template) throw new Error(`Unknown provider ${provider}`);
  const base = template.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...template.headers,
  };
  let url: string;
  let parse: (raw: unknown) => Listed[];
  if (template.api === ANTHROPIC_API) {
    const auth = await resolveAnthropicAuth(credentials, { signal, env });
    if (!auth) throw new Error(`Provider is not configured: ${provider}`);
    if ("apiKey" in auth) headers["x-api-key"] = auth.apiKey;
    else headers.Authorization = `Bearer ${auth.bearer}`;
    headers["anthropic-version"] = "2023-06-01";
    url = `${base}/v1/models?limit=1000`;
    parse = parseAnthropicModels;
  } else {
    const key = await resolveApiKey(own, credentials, { signal, env });
    if (!key) throw new Error(`Provider is not configured: ${provider}`);
    if (template.api === GOOGLE_API) {
      headers["x-goog-api-key"] = key;
      url = `${base}/models?pageSize=1000`;
      parse = parseGoogleModels;
    } else {
      headers.Authorization = `Bearer ${key}`;
      url = `${base}/models`;
      parse = parseOpenAIModels;
    }
  }
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(
      `${provider} model list failed (HTTP ${response.status})${text ? `: ${text}` : ""}`,
    );
  }
  const known = new Set(builtinModels(provider).map((model) => model.id));
  return parse(await response.json())
    .filter((listed) => !known.has(listed.id))
    .map((listed) => discoveredModel(template, listed));
}

type Saved = Record<
  string,
  {
    fetchedAt: number;
    models: ProviderModel[];
    /** GitHub Copilot: the models the signed-in account may use. */
    available?: string[];
  }
>;

export async function readDiscovered(home: string): Promise<Saved> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(home, DISCOVERED_FILE), "utf8"),
    );
    return record(parsed) ? (parsed as Saved) : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // A damaged file only loses the discovered models.
    return {};
  }
}

export async function saveDiscovered(home: string, saved: Saved) {
  const temp = join(home, `.discovered-${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(saved), { mode: 0o600 });
  await rename(temp, join(home, DISCOVERED_FILE));
}
