// Versta §0.1: listing models never asks a provider on its own. Only a login
// or a refresh the user asked for may fetch the live model list.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";

let home: string;
const offline = process.env.OGMA_OFFLINE;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ogma-catalog-fetch-"));
  // The guard must hold even with the offline switch off.
  delete process.env.OGMA_OFFLINE;
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (offline === undefined) delete process.env.OGMA_OFFLINE;
  else process.env.OGMA_OFFLINE = offline;
  await rm(home, { recursive: true, force: true });
});

describe("ProviderCatalog.available", () => {
  it("sends no request for a configured provider, however old its list", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("unexpected request");
    });
    const credentials = new InMemoryCredentialStore();
    for (const id of ["mistral", "openai", "github-copilot"]) {
      await credentials.modify(id, async () => ({ type: "api_key", key: "k" }) as never);
    }
    const catalog = new ProviderCatalog(home, credentials);
    for (const id of ["mistral", "openai", "github-copilot", "ollama"]) {
      await catalog.available(id);
    }
    await catalog.available();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetch).not.toHaveBeenCalled();
  });
});
