// The models of the providers Ogma serves (see providers.ts), from Ogma's own
// table. models.json began as an export of pi-ai 1.5.2's catalog (2026-11-13),
// plus endpoints pi-ai lacked that serve the same vendors' models at another
// base URL (Kimi For Coding Global, Z.AI and Zhipu pay as you go, from each
// vendor's docs); it is now maintained by hand.
import table from "./models.json" with { type: "json" };
import type { ProviderModel } from "./types.ts";

const models = table as unknown as readonly ProviderModel[];
let modelIndex: Map<string, ProviderModel> | undefined;
let providerIndex: Map<string, ProviderModel[]> | undefined;
/** Models a provider listed that the table lacks (`/model` › Refresh). */
let discovered: readonly ProviderModel[] = [];

function ensureIndexes() {
  if (modelIndex && providerIndex) return;
  modelIndex = new Map();
  providerIndex = new Map();
  for (const model of models) {
    modelIndex.set(`${model.provider}\0${model.id}`, model);
    let list = providerIndex.get(model.provider);
    if (!list) providerIndex.set(model.provider, (list = []));
    list.push(model);
  }
}

/** Replaces the discovered models; table entries always win. */
export function setDiscoveredModels(list: readonly ProviderModel[]) {
  ensureIndexes();
  discovered = list.filter(
    (model) => !modelIndex!.has(`${model.provider}\0${model.id}`),
  );
}

/** The built-in models, of one provider or of all, in the table's order. */
export function builtinModels(provider?: string): ProviderModel[] {
  if (provider === undefined) return [...models, ...discovered];
  ensureIndexes();
  const base = providerIndex!.get(provider) ?? [];
  const extra = discovered.filter((model) => model.provider === provider);
  return extra.length ? [...base, ...extra] : [...base];
}

export function builtinModel(
  provider: string,
  id: string,
): ProviderModel | undefined {
  ensureIndexes();
  return (
    modelIndex!.get(`${provider}\0${id}`) ??
    discovered.find((model) => model.provider === provider && model.id === id)
  );
}
