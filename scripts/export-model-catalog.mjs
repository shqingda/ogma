// Run with: node scripts/export-model-catalog.mjs
//
// Writes the model table of the providers Ogma serves itself (see
// builtinProviders in packages/provider-pi/src/providers.ts) from pi-ai's
// bundled catalog to packages/provider-pi/src/models.json, in pi-ai's order.
// pi-ai 1.5.2 never fetches these lists at run time, so this copy is exactly
// what pi-ai offers. Run again only to take a newer pi-ai's catalog before
// pi-ai is removed (C8); after that the file is edited by hand. Endpoints pi-ai
// lacks (DERIVED) follow, each a copy of models pi-ai serves elsewhere at
// another base URL.
// tests/model-catalog-parity.test.ts fails while the file and pi-ai differ.
import { writeFile } from "node:fs/promises";
import { format } from "prettier";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

/** Providers Ogma serves itself; must match builtinProviders. */
export const OWN_PROVIDERS = [
  "anthropic",
  "google",
  "openai",
  "xai",
  // Chat Completions with an API key.
  "ant-ling",
  "baseten",
  "cerebras",
  "deepseek",
  "groq",
  "huggingface",
  "kimi-coding",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn",
  "together",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
  // Anthropic Messages with an API key.
  "minimax",
  "minimax-cn",
  // Gateways with several wire APIs.
  "fireworks",
  "opencode",
  "opencode-go",
  "openrouter",
  "vercel-ai-gateway",
];

/**
 * Endpoints of the same vendors that pi-ai does not list, from each vendor's
 * docs (checked 2026-11-12): the same wire API and models as the pi-ai
 * provider named in `models`, at another base URL.
 */
export const DERIVED = [
  // Kimi Code outside China. pi-ai's kimi-coding is api.kimi.com, which
  // Kimi documents as the China endpoint; accounts do not cross over.
  {
    provider: "kimi-coding-global",
    baseUrl: "https://api.kimi.ai/coding/v1",
    models: [["kimi-coding", "*"]],
  },
  // Pay as you go. pi-ai's zai and zai-coding-cn are the GLM Coding Plan
  // endpoints, which bill the plan; models.dev lists these models for both.
  {
    provider: "zai-api",
    baseUrl: "https://api.z.ai/api/paas/v4",
    models: [
      ["zai", "glm-4.7"],
      ["zai", "glm-5-turbo"],
      ["zai", "glm-5.2"],
      ["zai", "glm-5.3"],
      ["zai", "glm-5.3-flash"],
    ],
  },
  {
    provider: "zhipuai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: [
      ["zai-coding-cn", "glm-4.6v"],
      ["zai", "glm-4.7"],
      ["zai", "glm-5.2"],
      ["zai-coding-cn", "glm-5.3"],
      ["zai-coding-cn", "glm-5.3-flash"],
    ],
  },
];

/** Every chat model of the providers Ogma serves: pi-ai's, in its order, then DERIVED. */
export function piModels() {
  const own = new Set(OWN_PROVIDERS);
  const catalog = builtinModels();
  return [
    ...catalog.getModels().filter((model) => own.has(model.provider)),
    ...DERIVED.flatMap(({ provider, baseUrl, models }) =>
      models.flatMap(([from, id]) =>
        (id === "*"
          ? catalog.getModels(from)
          : [catalog.getModel(from, id) ?? missing(from, id)]
        ).map((model) => ({ ...model, provider, baseUrl })),
      ),
    ),
  ];
}

function missing(provider, id) {
  throw Error(`pi-ai has no ${provider}/${id}`);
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
