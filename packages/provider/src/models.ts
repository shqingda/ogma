// The models of the providers Ogma serves (see providers.ts), from Ogma's own
// table. models.json began as an export of pi-ai 1.5.2's catalog (2026-11-13),
// plus endpoints pi-ai lacked that serve the same vendors' models at another
// base URL (Kimi For Coding Global, Z.AI and Zhipu pay as you go, from each
// vendor's docs); it is now maintained by hand.
import table from "./models.json" with { type: "json" };
import type { ProviderModel } from "./types.ts";

const models = table as unknown as readonly ProviderModel[];

/** The built-in models, of one provider or of all, in the table's order. */
export function builtinModels(provider?: string): ProviderModel[] {
  return models.filter(
    (model) => provider === undefined || model.provider === provider,
  );
}

export function builtinModel(
  provider: string,
  id: string,
): ProviderModel | undefined {
  return models.find((model) => model.provider === provider && model.id === id);
}
