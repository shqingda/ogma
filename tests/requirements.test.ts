import { it, expect } from "vitest";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  missingRipgrep,
  onPath,
  ripgrepNotice,
} from "../packages/cli/src/requirements.ts";

it("finds rg only as an executable file on PATH and names the install command otherwise", async () => {
  const root = await mkdtemp(join(tmpdir(), "ogma-path-"));
  const empty = join(root, "empty");
  const plain = join(root, "plain");
  const dir = join(root, "dir");
  const ok = join(root, "ok");
  for (const path of [empty, plain, dir, ok]) await mkdir(path);
  await writeFile(join(plain, "rg"), "not executable");
  await chmod(join(plain, "rg"), 0o644);
  await mkdir(join(dir, "rg"));
  await writeFile(join(ok, "rg"), "#!/bin/sh\n", { mode: 0o755 });
  expect(await onPath("rg", [empty, plain, dir].join(":"))).toBeUndefined();
  expect(await onPath("rg", [empty, plain, dir, ok].join(":"))).toBe(
    join(ok, "rg"),
  );
  expect(await ripgrepNotice(empty)).toBe(missingRipgrep);
  expect(missingRipgrep).toContain("brew install ripgrep");
  expect(await ripgrepNotice(ok)).toBeUndefined();
});
