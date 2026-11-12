// Ogma's own model table against pi-ai 1.5.2's catalog: the providers Ogma
// serves itself must offer exactly pi-ai's models, the catalog must list them
// in pi-ai's order, and reasoning levels must be read the same way. Removed
// with pi-ai in C8, after which models.json is maintained by hand.
import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { builtinModels as piCatalog } from "@earendil-works/pi-ai/providers/all";
import { ProviderCatalog } from "../packages/provider-pi/src/catalog.ts";
import { builtinModels } from "../packages/provider-pi/src/models.ts";
import { builtinProviders } from "../packages/provider-pi/src/providers.ts";
import { supportedThinkingLevels } from "../packages/provider-pi/src/transport/shared.ts";
import { InMemoryCredentialStore } from "../packages/provider-pi/src/types.ts";

/** The models scripts/export-model-catalog.mjs exports: pi-ai's, in its order. */
const piModels = () =>
  piCatalog()
    .getModels()
    .filter((model) => Object.hasOwn(builtinProviders, model.provider));

/** As stored in JSON: without undefined fields. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/** Providers pi-ai has; the others are endpoints only Ogma serves. */
const inPi = (provider: string) =>
  piCatalog()
    .getProviders()
    .some((p) => p.id === provider);

describe("Ogma's model table", () => {
  it("holds exactly pi-ai's models for the providers Ogma serves", () => {
    // Endpoints pi-ai lacks are checked in api-key-providers-parity.test.ts.
    expect(builtinModels().filter((m) => inPi(m.provider))).toEqual(
      plain(piModels()),
    );
    // The script and the provider list name the same providers.
    expect(new Set(builtinModels().map((m) => m.provider))).toEqual(
      new Set(Object.keys(builtinProviders)),
    );
  });

  it("reads every model's reasoning levels as pi-ai does", () => {
    for (const model of piCatalog().getModels())
      expect([model.id, supportedThinkingLevels(model)]).toEqual([
        model.id,
        getSupportedThinkingLevels(model),
      ]);
  });

  it("lists every model in pi-ai's order", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-catalog-"));
    try {
      const catalog = new ProviderCatalog(home, new InMemoryCredentialStore());
      const listed = (await catalog.available()).map(
        (m) => `${m.provider}/${m.id}`,
      );
      expect(listed).toEqual(
        [
          ...piCatalog().getModels(),
          ...builtinModels().filter((m) => !inPi(m.provider)),
        ].map((m) => `${m.provider}/${m.id}`),
      );
      expect((await catalog.available("google")).map((m) => m.id)).toEqual(
        builtinModels("google").map((m) => m.id),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
