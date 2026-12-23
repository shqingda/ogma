// Provider model lists for sign-in, subscription renewal and manual refresh.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveApiKey, resolveOAuthBaseUrl } from "./auth.ts";
import { builtinModels, seedModel } from "./models.ts";
import {
  builtinProviders,
  COMMAND_CODE_MESSAGES_BASE,
  resolveAnthropicAuth,
} from "./providers.ts";
import { ANTHROPIC_API } from "./transport/anthropic-messages.ts";
import { GOOGLE_API } from "./transport/google-generative-ai.ts";
import { CHAT_COMPLETIONS_API } from "./transport/openai-chat.ts";
import type { CredentialStore, ProviderModel } from "./types.ts";

export const DISCOVERED_FILE = "discovered-models.json";
const DEFAULT_CONTEXT = 128_000;
const DEFAULT_OUTPUT = 16_384;

type Listed = {
  id: string;
  name?: string;
  created?: number;
  contextWindow?: number;
  maxTokens?: number;
  /** USD per million tokens. */
  input?: number;
  output?: number;
  images?: boolean;
  /** Command Code: the routes that serve the model. */
  endpoints?: string[];
};

const NON_CHAT_MODEL_RE =
  /(?:^|\/)(?:whisper|tts-|dall-e|sora|text-embedding|text-moderation|omni-moderation|babbage|davinci|curie|ada|gpt-image|chatgpt-image|grok-2-image|grok-imagine)|(?:-(?:transcribe|tts|audio|realtime)(?:-|$))/i;

const REASONING_MODEL_RE =
  /(?:^|\/)(?:gpt-[56]|o[134](?:$|[-.])|claude-(?:3-7|4|opus-4|sonnet-4|haiku-4)|gemini-(?:2\.5|3)|grok-[34]|deepseek-(?:r|v[34])|kimi-k[23]|glm-[45]|qwen3(?![.\d]*-coder))/i;

const VISION_MODEL_RE =
  /(?:^|\/)(?:gpt-[456]|o[34](?:$|[-.])|claude-(?:3|4|opus|sonnet|haiku)|gemini-|grok-[234]|kimi-k)/i;

function isUsableChatModel(provider: string, id: string): boolean {
  if (provider === "openai" || provider === "xai") {
    return !NON_CHAT_MODEL_RE.test(id);
  }
  return true;
}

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
  // ChatGPT direct OAuth returns a picker catalog instead of API model IDs.
  const models = record(raw)?.models;
  if (Array.isArray(models) && !Array.isArray(record(raw)?.data)) {
    return models.flatMap((value): Listed[] => {
      const item = record(value);
      if (
        typeof item?.slug !== "string" ||
        !item.slug ||
        (item.visibility !== undefined && item.visibility !== "list")
      )
        return [];
      return [
        {
          id: item.slug,
          name:
            typeof item.display_name === "string"
              ? item.display_name
              : undefined,
          contextWindow: positive(item.context_window),
          images: Array.isArray(item.input_modalities)
            ? item.input_modalities.includes("image")
            : undefined,
        },
      ];
    });
  }
  const data = record(raw)?.data;
  if (!Array.isArray(data)) throw new Error("Invalid models response");
  return data.flatMap((value) => {
    const item = record(value);
    if (typeof item?.id !== "string" || !item.id) return [];
    const pricing = record(item.pricing);
    const top = record(item.top_provider);
    const modalities = record(item.architecture)?.input_modalities;
    const created = positive(item.created);
    const endpoints = Array.isArray(item.supported_endpoints)
      ? item.supported_endpoints.filter(
          (e): e is string => typeof e === "string",
        )
      : undefined;
    return [
      {
        ...(endpoints ? { endpoints } : {}),
        id: item.id,
        name: typeof item.name === "string" ? item.name : undefined,
        ...(created !== undefined ? { created } : {}),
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

/**
 * GitHub Copilot's `{ data: [...] }`: the chat models this account may pick,
 * with limits under `capabilities`. Disabled and embedding models are left out.
 */
export function parseCopilotModels(raw: unknown): Listed[] {
  const data = record(raw)?.data;
  if (!Array.isArray(data)) throw new Error("Invalid models response");
  return data.flatMap((value) => {
    const item = record(value);
    if (typeof item?.id !== "string" || !item.id) return [];
    const caps = record(item.capabilities);
    if (caps?.type !== undefined && caps.type !== "chat") return [];
    if (item.model_picker_enabled === false) return [];
    if (record(item.policy)?.state === "disabled") return [];
    const limits = record(caps?.limits);
    const supports = record(caps?.supports);
    return [
      {
        id: item.id,
        name: typeof item.name === "string" ? item.name : undefined,
        contextWindow: positive(
          limits?.max_context_window_tokens ?? limits?.max_prompt_tokens,
        ),
        maxTokens: positive(limits?.max_output_tokens),
        images:
          typeof supports?.vision === "boolean" ? supports.vision : undefined,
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
  const declared = builtinProviders[provider]?.template;
  if (declared)
    return {
      id: "",
      name: "",
      provider,
      api: declared.api,
      baseUrl: declared.baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: declared.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: declared.maxTokens ?? DEFAULT_OUTPUT,
      ...(declared.headers ? { headers: declared.headers } : {}),
      ...(declared.compat ? { compat: declared.compat } : {}),
    } as ProviderModel;
  const own = builtinModels(provider);
  return (
    own.find((model) => model.api === CHAT_COMPLETIONS_API) ??
    own.find((model) => model.api !== GOOGLE_API || provider === "google") ??
    own[0]
  );
}

/** Command Code serves Claude (and a few others) on Anthropic Messages only. */
export function commandCodeModel(
  model: ProviderModel,
  listed: Listed,
): ProviderModel {
  const routes = listed.endpoints ?? [];
  const chat = routes.some((r) =>
    /chat\/completions|chat_completions/i.test(r),
  );
  const messages = routes.some((r) => /messages/i.test(r));
  if (chat || !(messages || /^claude-/i.test(listed.id))) return model;
  const { compat: _compat, ...rest } = model as ProviderModel & {
    compat?: unknown;
  };
  return { ...rest, api: ANTHROPIC_API, baseUrl: COMMAND_CODE_MESSAGES_BASE };
}

/** A table-shaped model for one a provider listed live. */
export function discoveredModel(
  template: ProviderModel,
  listed: Listed,
): ProviderModel {
  const seed = seedModel(template.provider, listed.id);
  if (seed) {
    return {
      ...seed,
      ...(listed.name ? { name: listed.name } : {}),
      ...(listed.contextWindow ? { contextWindow: listed.contextWindow } : {}),
      ...(listed.maxTokens
        ? {
            maxTokens: Math.min(
              listed.maxTokens,
              listed.contextWindow ?? seed.contextWindow,
            ),
          }
        : {}),
    };
  }
  const contextWindow =
    listed.contextWindow ?? template.contextWindow ?? DEFAULT_CONTEXT;
  const maxTokens = Math.min(
    listed.maxTokens ?? template.maxTokens ?? DEFAULT_OUTPUT,
    contextWindow,
  );
  const supportsImages = listed.images ?? VISION_MODEL_RE.test(listed.id);
  return {
    id: listed.id,
    name: listed.name ?? listed.id,
    api: template.api,
    provider: template.provider,
    baseUrl: template.baseUrl,
    reasoning: REASONING_MODEL_RE.test(listed.id),
    input: supportsImages ? ["text", "image"] : ["text"],
    cost: {
      input: listed.input ?? 0,
      output: listed.output ?? 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow,
    maxTokens,
    ...(template.headers ? { headers: template.headers } : {}),
    ...(template.compat ? { compat: template.compat } : {}),
    discovered: true,
  } as ProviderModel;
}

/** Fetches `provider`'s full live model listing, enriched with known metadata hints. */
export async function discoverModels(
  provider: string,
  credentials: CredentialStore,
  signal: AbortSignal,
  env = process.env,
): Promise<ProviderModel[]> {
  const own = builtinProviders[provider];
  const template = templateOf(provider);
  if (!own || !template) throw new Error(`Unknown provider ${provider}`);
  let base = template.baseUrl.replace(/\/+$/, "");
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
    if (!key && !own.local)
      throw new Error(`Provider is not configured: ${provider}`);
    const accountBase = key
      ? await resolveOAuthBaseUrl(own, credentials, signal)
      : undefined;
    if (accountBase) base = accountBase;
    if (template.api === GOOGLE_API) {
      headers["x-goog-api-key"] = key!;
      url = `${base}/models?pageSize=1000`;
      parse = parseGoogleModels;
    } else {
      if (key) headers.Authorization = `Bearer ${key}`;
      url = `${base}/models`;
      parse =
        provider === "github-copilot" ? parseCopilotModels : parseOpenAIModels;
    }
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
  } catch (error) {
    signal.throwIfAborted();
    if (own.local)
      throw new Error(
        `${own.name} is not reachable at ${base}. Start it, then refresh.`,
      );
    throw error;
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(
      `${provider} model list failed (HTTP ${response.status})${text ? `: ${text}` : ""}`,
    );
  }
  const listed = parse(await response.json()).filter((item) =>
    isUsableChatModel(provider, item.id),
  );
  // Deduplicate by ID and put newest models first when timestamps are provided.
  const seen = new Set<string>();
  const unique: Listed[] = [];
  for (const item of listed) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  if (unique.some((item) => item.created !== undefined)) {
    unique.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  }
  return unique.map((item) => {
    const model = discoveredModel(template, item);
    return provider === "command-code" ? commandCodeModel(model, item) : model;
  });
}

export type Saved = Record<
  string,
  {
    fetchedAt: number;
    live?: boolean;
    models: ProviderModel[];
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
