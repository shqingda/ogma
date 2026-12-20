import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FileCredentials } from "../packages/provider/src/credentials.ts";
import type { Credential } from "../packages/provider/src/types.ts";
import { sensitivePath } from "../packages/tools/src/workspace.ts";

let home: string;
beforeEach(async () => void (home = await mkdtemp(join(tmpdir(), "ogma-cred-"))));
afterEach(() => rm(home, { recursive: true, force: true }));
const key = (value: string): Credential => ({ type: "api_key", key: value });
const file = () => join(home, "credentials.json");

test("keeps sign-ins in one private file, for every process", async () => {
  const store = new FileCredentials(home);
  expect(await store.list()).toEqual([]);
  expect(await store.read("openai")).toBeUndefined();
  await store.modify("openai", async () => key("one"));
  await store.modify("openai--work", async () => key("two"));

  const other = new FileCredentials(home);
  expect(await other.read("openai")).toEqual(key("one"));
  expect(await other.list()).toEqual([
    { providerId: "openai", type: "api_key" },
    { providerId: "openai--work", type: "api_key" },
  ]);
  expect((await stat(file())).mode & 0o777).toBe(0o600);
  expect(sensitivePath.test(file())).toBe(true);

  await other.delete("openai");
  expect(await store.read("openai")).toBeUndefined();
  expect(await store.read("openai--work")).toEqual(key("two"));
  expect(await readdir(home)).toEqual(["credentials.json"]);
});

test("changes made at once by several processes are all kept", async () => {
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      new FileCredentials(home).modify(`p${i}`, async () => key(String(i))),
    ),
  );
  expect(await new FileCredentials(home).list()).toHaveLength(12);
});

test("a refused change leaves the sign-in, a damaged file is not replaced", async () => {
  const store = new FileCredentials(home);
  await store.modify("openai", async () => key("one"));
  await expect(
    store.modify("openai", async () => {
      throw Error("refresh failed");
    }),
  ).rejects.toThrow("refresh failed");
  expect(await store.modify("openai", async () => undefined)).toEqual(key("one"));

  await writeFile(file(), '{"openai": "sk-secret');
  const failed = await store.modify("xai", async () => key("new")).catch((e) => e);
  expect(failed.message).toContain("is damaged");
  expect(failed.message).not.toContain("sk-secret");
  expect(await readFile(file(), "utf8")).toBe('{"openai": "sk-secret');
});
