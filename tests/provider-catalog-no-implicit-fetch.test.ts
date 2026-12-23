import {
  readDiscovered,
  saveDiscovered,
} from "../packages/provider/src/discovery.ts";
import { clearLiveModels } from "../packages/provider/src/models.ts";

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
  it("keeps API keys and local providers offline when listing", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("unexpected request");
    });
    const credentials = new InMemoryCredentialStore();
    for (const id of ["mistral", "openai", "github-copilot"]) {
      await credentials.modify(
        id,
        async () => ({ type: "api_key", key: "k" }) as never,
      );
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

afterEach(() => clearLiveModels());

async function subscription(id = "openai") {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(id, async () => ({
    type: "oauth" as const,
    access: "test",
    refresh: "test",
    expires: Date.now() + 3600000,
  }));
  return new ProviderCatalog(home, credentials);
}

it("shares a cold subscription fetch and reuses a fresh catalog", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      models: [
        {
          slug: "gpt-6.3-astra",
          display_name: "GPT-6.3-Astra",
          visibility: "list",
          context_window: 272000,
          input_modalities: ["text", "image"],
        },
        { slug: "internal", visibility: "hide" },
      ],
    }),
  );
  const catalog = await subscription();
  const other = await subscription();
  await Promise.all([catalog.available("openai"), other.available("openai")]);
  expect((await catalog.available("openai")).map((m) => m.id)).toEqual([
    "gpt-6.3-astra",
  ]);
  expect((await readDiscovered(home)).openai?.models[0]).toMatchObject({
    name: "GPT-6.3-Astra",
    contextWindow: 272000,
    input: ["text", "image"],
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps expired results on failure and backs off", async () => {
  const catalog = await subscription();
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-6-old" }] }))
    .mockRejectedValue(new Error("offline"));
  await catalog.available("openai");
  const saved = await readDiscovered(home);
  saved.openai!.fetchedAt -= 6 * 3600000;
  await saveDiscovered(home, saved);
  process.env.OGMA_OFFLINE = "1";
  await catalog.available("openai");
  expect(fetch).toHaveBeenCalledTimes(1);
  delete process.env.OGMA_OFFLINE;
  expect((await catalog.available("openai"))[0]?.id).toBe("gpt-6-old");
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await catalog.available("openai");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await readDiscovered(home)).toEqual(saved);
});

it.each(["kimi-coding", "github-copilot", "xai"])(
  "loads %s subscription model IDs",
  async (id) => {
    const catalog = await subscription(id);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ data: [{ id: "model-test" }] }),
    );
    expect((await catalog.available(id)).map((m) => m.id)).toEqual([
      "model-test",
    ]);
  },
);
