// The models of the providers Ogma serves itself (see providers.ts), from
// Ogma's own table. Reading it loads nothing from pi-ai.
//
// models.json was exported from pi-ai 1.5.2's catalog with
// scripts/export-model-catalog.mjs; tests/model-catalog-parity.test.ts keeps
// it equal to pi-ai's until pi-ai is removed.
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
