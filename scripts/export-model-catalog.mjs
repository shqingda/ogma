// Run with: node scripts/export-model-catalog.mjs
//
// Writes the model table of the providers Ogma serves itself (OpenAI, xAI,
// Anthropic, Google) from pi-ai's bundled catalog to
// packages/provider-pi/src/models.json. pi-ai 1.5.2 never fetches these lists
// at run time, so this copy is exactly what pi-ai offers. Run again only to
// take a newer pi-ai's catalog before pi-ai is removed (C8); after that the
// file is edited by hand. tests/model-catalog-parity.test.ts fails while the
// file and pi-ai differ.
import { writeFile } from "node:fs/promises";
import { format } from "prettier";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";

export const OWN_PROVIDERS = [
  anthropicProvider,
  googleProvider,
  openaiProvider,
  xaiProvider,
];

/** Every chat model of the providers Ogma serves, in pi-ai's order. */
export function piModels() {
  return OWN_PROVIDERS.flatMap((factory) => factory().getModels());
}

const target = new URL(
  "../packages/provider-pi/src/models.json",
  import.meta.url,
);
if (import.meta.url === `file://${process.argv[1]}`) {
  const models = piModels();
  await writeFile(
    target,
    await format(JSON.stringify(models), { parser: "json" }),
  );
  console.log(`Wrote ${models.length} models to ${target.pathname}`);
}
