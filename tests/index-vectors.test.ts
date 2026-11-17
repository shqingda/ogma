import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import type { Chunk } from "../packages/tools/src/indexer.ts";

const chunk = (path: string, text: string, vector: number[]): Chunk => ({
  id: `${path}:1`,
  workspace: "/w",
  path,
  line: 1,
  text,
  hash: path,
  vector,
  model: "m",
});

it("ranks by vector similarity and sees replaced vectors at once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ogma-index-"));
  const store = await SQLiteStore.open(join(dir, "sessions.sqlite"));
  try {
    await store.indexReplace("/w", "a.ts", [
      chunk("a.ts", "alpha word", [1, 0]),
    ]);
    await store.indexReplace("/w", "b.ts", [
      chunk("b.ts", "beta word", [0, 1]),
    ]);
    const top = async (vector: number[]) =>
      (await store.indexSearch("/w", "unmatched", vector, "m"))[0]?.path;
    expect(await top([0.1, 1])).toBe("b.ts");
    expect(await top([1, 0.1])).toBe("a.ts");
    // A replaced file's new vector is used by the next search.
    await store.indexReplace("/w", "b.ts", [
      chunk("b.ts", "beta word", [1, 0]),
    ]);
    await store.indexReplace("/w", "a.ts", [
      chunk("a.ts", "alpha word", [0, 1]),
    ]);
    expect(await top([0.1, 1])).toBe("a.ts");
    // A pruned file leaves the ranking.
    await store.indexPrune("/w", ["b.ts"]);
    expect(
      (await store.indexSearch("/w", "unmatched", [0.1, 1], "m")).map(
        (c) => c.path,
      ),
    ).toEqual(["b.ts"]);
    // Other models' vectors are not compared.
    expect(await store.indexSearch("/w", "zzz", [1, 0], "other")).toEqual([]);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
