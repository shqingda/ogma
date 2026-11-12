import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("startup dependency budget", () => {
  it("reads the saved model selection", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-model-startup-"));
    directories.push(home);
    const selected = {
      provider: "local",
      model: "offline-fixture",
      settings: { contextWindow: 32000 },
      baseUrl: "http://127.0.0.1:1234/v1",
    };
    await writeFile(
      join(home, "model-selection.json"),
      JSON.stringify(selected),
    );
    const { readModelDefault } =
      await import("../packages/provider/src/catalog.ts");
    expect(await readModelDefault(home)).toEqual(selected);
  });

  it("serves its own providers offline", async () => {
    const home = await mkdtemp(join(tmpdir(), "ogma-own-providers-"));
    directories.push(home);
    const { ProviderCatalog } =
      await import("../packages/provider/src/catalog.ts");
    const { createProvider } =
      await import("../packages/provider/src/index.ts");
    const { InMemoryCredentialStore } =
      await import("../packages/provider/src/types.ts");
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("google", async () => ({
      type: "api_key",
      key: "offline",
    }));
    const catalog = new ProviderCatalog(home, credentials);
    expect((await catalog.available("anthropic")).length).toBeGreaterThan(0);
    expect(
      await catalog.capabilities({ provider: "xai", model: "grok-4.3" }),
    ).toMatchObject({ source: "catalog" });
    for (const [provider, model] of [
      ["openai", "gpt-6-luna"],
      ["anthropic", "claude-sonnet-4-6"],
      ["xai", "grok-4.3"],
      ["deepseek", "deepseek-flash"],
      ["groq", "llama-3.3-70b-versatile"],
    ] as const)
      await createProvider({ provider, model, credentials });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "Hi" }] }, finishReason: "STOP" },
          ],
        })}\n\n`,
      )) as typeof fetch;
    try {
      const gemini = await createProvider({
        provider: "google",
        model: "gemini-3-flash-preview",
        credentials,
      });
      const events = [];
      for await (const event of gemini.stream({
        system: "test",
        messages: [{ role: "user", text: "Hi", timestamp: 1 }],
        tools: [],
        signal: AbortSignal.timeout(5000),
      }))
        events.push(event);
      expect(events.at(-1)).toMatchObject({ type: "done" });
    } finally {
      globalThis.fetch = realFetch;
    }
    // Providers pi-ai served and Ogma does not are gone.
    await expect(
      createProvider({
        provider: "mistral",
        model: "codestral-latest",
        credentials,
      }),
    ).rejects.toThrow("Unknown model mistral/codestral-latest");
  });
});
