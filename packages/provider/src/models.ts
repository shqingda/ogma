// The models of the providers Ogma serves (see providers.ts), from Ogma's own
// table. models.json began as an export of pi-ai 1.5.2's catalog (2026-11-13),
// plus endpoints pi-ai lacked that serve the same vendors' models at another
// base URL (Kimi For Coding Global, Z.AI and Zhipu pay as you go, from each
// vendor's docs); it is now maintained by hand.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderModel } from "./types.ts";

let loadedModels: readonly ProviderModel[] | undefined;
let modelIndex: Map<string, ProviderModel> | undefined;
let providerIndex: Map<string, ProviderModel[]> | undefined;
/** Live models fetched from a provider's API; replaces the static seed list for that provider. */
const liveByProvider = new Map<string, readonly ProviderModel[]>();
/** Legacy extra models a provider listed that the seed table lacks. */
let discovered: readonly ProviderModel[] = [];

function loadModels(): readonly ProviderModel[] {
  if (loadedModels) return loadedModels;
  const candidates = [
    new URL("./models.json", import.meta.url),
    join(dirname(fileURLToPath(import.meta.url)), "models.json"),
    join(dirname(process.execPath), "models.json"),
  ];
  for (const candidate of candidates) {
    try {
      const path = candidate instanceof URL ? fileURLToPath(candidate) : candidate;
      if (existsSync(path)) {
        loadedModels = JSON.parse(readFileSync(path, "utf8")) as ProviderModel[];
        return loadedModels;
      }
    } catch {
      // try next candidate
    }
  }
  loadedModels = [];
  return loadedModels;
}

function ensureIndexes() {
  if (modelIndex && providerIndex) return;
  modelIndex = new Map();
  providerIndex = new Map();
  for (const model of loadModels()) {
    modelIndex.set(`${model.provider}\0${model.id}`, model);
    let list = providerIndex.get(model.provider);
    if (!list) providerIndex.set(model.provider, (list = []));
    list.push(model);
  }
}

/** Static seed metadata for a model (from models.json), ignoring live overrides. */
export function seedModel(
  provider: string,
  id: string,
): ProviderModel | undefined {
  ensureIndexes();
  return modelIndex!.get(`${provider}\0${id}`);
}

/** Replaces the live model list for a single provider (from live API discovery). */
export function setLiveModels(
  provider: string,
  list: readonly ProviderModel[],
) {
  if (list.length === 0) {
    liveByProvider.delete(provider);
  } else {
    liveByProvider.set(provider, list);
  }
}

/** Clears live model overrides (for one provider or all). */
export function clearLiveModels(provider?: string) {
  if (provider === undefined) liveByProvider.clear();
  else liveByProvider.delete(provider);
}

/** Replaces the discovered models; clearing with [] also clears live overrides. */
export function setDiscoveredModels(list: readonly ProviderModel[]) {
  ensureIndexes();
  if (list.length === 0) {
    liveByProvider.clear();
    discovered = [];
    return;
  }
  discovered = list.filter(
    (model) => !modelIndex!.has(`${model.provider}\0${model.id}`),
  );
}

/** The active models of one provider (live-discovered first, static seed fallback) or all. */
export function builtinModels(provider?: string): ProviderModel[] {
  ensureIndexes();
  if (provider === undefined) {
    const out: ProviderModel[] = [];
    const seen = new Set<string>();
    for (const [prov, live] of liveByProvider) {
      seen.add(prov);
      out.push(...live);
    }
    for (const [prov, base] of providerIndex!) {
      if (!seen.has(prov)) out.push(...base);
    }
    for (const model of discovered) {
      if (!seen.has(model.provider)) out.push(model);
    }
    return out;
  }
  const live = liveByProvider.get(provider);
  if (live && live.length > 0) return [...live];
  const base = providerIndex!.get(provider) ?? [];
  const extra = discovered.filter((model) => model.provider === provider);
  return extra.length ? [...base, ...extra] : [...base];
}

export function builtinModel(
  provider: string,
  id: string,
): ProviderModel | undefined {
  ensureIndexes();
  const live = liveByProvider.get(provider);
  if (live) {
    const hit = live.find((model) => model.id === id);
    if (hit) return hit;
  }
  return (
    modelIndex!.get(`${provider}\0${id}`) ??
    discovered.find((model) => model.provider === provider && model.id === id)
  );
}
