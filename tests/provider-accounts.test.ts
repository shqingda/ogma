// Several accounts of one provider: each keeps its own credential, and a
// session's model selection names the account it uses.
import { afterEach, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApiKey } from "../packages/provider/src/auth.ts";
import { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import {
  accountCredentials,
  accountKey,
  parseAccountKey,
} from "../packages/provider/src/credentials.ts";
import { builtinModels } from "../packages/provider/src/models.ts";
import { builtinProviders } from "../packages/provider/src/providers.ts";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";
import {
  FallbackConfig,
  modelName,
  namedModel,
  Runtime,
} from "../packages/runtime/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function home() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-accounts-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "work"));
  return root;
}

const typed = (key: string) => ({
  async prompt() {
    return key;
  },
  notify() {},
});

it("keeps each account's credential apart", async () => {
  const root = await home();
  const store = new InMemoryCredentialStore();
  const catalog = new ProviderCatalog(root, store);
  await catalog.login("openai", "api_key", typed("sk-default"));
  await catalog.login("openai", "api_key", typed("sk-work"), "work");
  expect(await store.read("openai")).toEqual({
    type: "api_key",
    key: "sk-default",
  });
  expect(await store.read("openai--work")).toEqual({
    type: "api_key",
    key: "sk-work",
  });
  expect(await catalog.accounts()).toEqual([
    { providerId: "openai", account: "work", credentialType: "api_key" },
  ]);
  // The default account is still the provider's own entry.
  const openai = (await catalog.providers()).find((p) => p.id === "openai");
  expect(openai?.stored).toBe(true);

  const env = {};
  expect(
    await resolveApiKey(
      builtinProviders.openai!,
      accountCredentials(store, "openai", "work"),
      { env },
    ),
  ).toBe("sk-work");
  expect(await resolveApiKey(builtinProviders.openai!, store, { env })).toBe(
    "sk-default",
  );

  await catalog.logout("openai", undefined, "work");
  expect(await catalog.accounts()).toEqual([]);
  expect(await store.read("openai")).toBeDefined();
});

it("rejects malformed account labels", async () => {
  expect(accountKey("openai")).toBe("openai");
  expect(accountKey("openai", "team-2")).toBe("openai--team-2");
  expect(parseAccountKey("openai--team-2")).toEqual({
    provider: "openai",
    account: "team-2",
  });
  for (const bad of ["Work", "a--b", "-a", "default", "x".repeat(33), ""])
    expect(() => accountKey("openai", bad)).toThrow(/Account labels/);
  const catalog = new ProviderCatalog(
    await home(),
    new InMemoryCredentialStore(),
  );
  await expect(
    catalog.login("openai", "api_key", typed("k"), "Bad"),
  ).rejects.toThrow(/Account labels/);
});

it("reads and writes provider@account/model names", () => {
  expect(namedModel("openai@work/gpt-5")).toEqual({
    provider: "openai",
    account: "work",
    model: "gpt-5",
    settings: {},
  });
  expect(namedModel("openai/gpt-5")).toEqual({
    provider: "openai",
    model: "gpt-5",
    settings: {},
  });
  expect(modelName({ provider: "openai", account: "work", model: "a/b" })).toBe(
    "openai@work/a/b",
  );
  expect(FallbackConfig.parse(["openai@work/gpt-5"])).toEqual([
    "openai@work/gpt-5",
  ]);
  expect(() => FallbackConfig.parse(["openai@Work/gpt-5"])).toThrow();
});

it("runs a session on another account, which must be signed in", async () => {
  const root = await home();
  const store = new InMemoryCredentialStore();
  const runtime = await Runtime.open({
    home: join(root, "home"),
    cwd: join(root, "work"),
    demo: true,
    approve: async () => false,
  });
  cleanup.push(() => runtime.close());
  // Stands in for the saved credentials.
  (runtime as unknown as { credentials: unknown }).credentials = store;
  const model = builtinModels("openai")[0]!.id;
  await expect(
    runtime.provider({
      provider: "openai",
      account: "work",
      model,
      settings: {},
    }),
  ).rejects.toThrow(`openai@work/${model} is not signed in`);

  await store.modify("openai--work", async () => ({
    type: "api_key",
    key: "sk-work",
  }));
  const session = await runtime.session();
  let updated = await runtime.setModel(
    session,
    "openai",
    model,
    undefined,
    undefined,
    undefined,
    "work",
  );
  expect(updated.modelSelection).toMatchObject({
    provider: "openai",
    model,
    account: "work",
  });
  // Another model of the same provider keeps the account.
  updated = await runtime.setModel(updated, "openai", model);
  expect(updated.modelSelection?.account).toBe("work");
  // null goes back to the default account.
  updated = await runtime.setModel(
    updated,
    "openai",
    model,
    undefined,
    undefined,
    undefined,
    null,
  );
  expect(updated.modelSelection?.account).toBeUndefined();
});
