// Ogma's own model table. It began as an export of pi-ai 1.5.2's catalog
// (scripts/export-model-catalog.mjs, before pi-ai was removed in C8b) and is
// now maintained by hand. Reasoning levels are still read as pi-ai read them,
// checked against levels recorded from pi-ai for every model it knew.
import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import { builtinModels } from "../packages/provider/src/models.ts";
import { builtinProviders } from "../packages/provider/src/providers.ts";
import { supportedThinkingLevels } from "../packages/provider/src/transport/shared.ts";
import {
  InMemoryCredentialStore,
  type ProviderModel,
} from "../packages/provider/src/types.ts";
import { asPi, piAi } from "./helpers/pi-recording.ts";

describe("Ogma's model table", () => {
  it("serves exactly the providers Ogma lists", () => {
    expect(new Set(builtinModels().map((m) => m.provider))).toEqual(
      // Providers with a template list their models live only.
      new Set(
        Object.values(builtinProviders)
          .filter((p) => !p.template)
          .map((p) => p.id),
      ),
    );
  });

  it("reads every model's reasoning levels as pi-ai does", async () => {
    const recorded: {
      model: Pick<ProviderModel, "id" | "reasoning" | "thinkingLevelMap">;
      levels: string[];
    }[] = await asPi(async () => {
      const { getSupportedThinkingLevels } = await piAi("models");
      const { builtinModels: piCatalog } = await piAi("providers/all");
      return piCatalog()
        .getModels()
        .map((model: ProviderModel) => ({
          model: {
            id: model.id,
            reasoning: model.reasoning,
            thinkingLevelMap: model.thinkingLevelMap,
          },
          levels: getSupportedThinkingLevels(model),
        }));
    });
    expect(recorded.length).toBeGreaterThan(1000);
    for (const { model, levels } of recorded)
      expect([
        model.id,
        supportedThinkingLevels(model as ProviderModel),
      ]).toEqual([model.id, levels]);
  });

  it("lists every model of the table, in its order", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-catalog-"));
    try {
      const catalog = new ProviderCatalog(home, new InMemoryCredentialStore());
      const listed = (await catalog.available()).map(
        (m) => `${m.provider}/${m.id}`,
      );
      expect(listed).toEqual(
        builtinModels().map((m) => `${m.provider}/${m.id}`),
      );
      expect(await catalog.available("mistral")).toEqual([]);
      expect((await catalog.available("google")).map((m) => m.id)).toEqual(
        builtinModels("google").map((m) => m.id),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
