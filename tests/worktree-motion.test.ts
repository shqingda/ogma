import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worktreeCommand } from "../packages/runtime/src/worktree.ts";
import { reducedMotion } from "../packages/tui/src/index.ts";
import { parseTuiPreferences } from "../packages/tui/src/preferences.ts";

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length)
    await rm(cleanups.pop()!, { recursive: true, force: true });
  delete process.env.OGMA_REDUCED_MOTION;
});

it("adds a worktree beside the repository and lists it", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "ogma-wt-")));
  cleanups.push(parent);
  const repo = join(parent, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["init", "-q", repo]);
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  const created = await worktreeCommand(repo, "feature/x");
  const path = join(parent, "repo-feature-x");
  expect(created).toContain(`Worktree ready: ${path} (branch feature/x, new)`);
  expect(created).toContain(`ogma --cwd "${path}"`);
  expect(existsSync(join(path, ".git"))).toBe(true);
  expect(await worktreeCommand(repo, "")).toContain(path);
  await expect(worktreeCommand(repo, "../evil")).rejects.toThrow(
    "Use /worktree",
  );
  await expect(worktreeCommand(parent, "x")).rejects.toThrow("git repository");
});

it("turns animation off by preference or environment", () => {
  const preferences = parseTuiPreferences({});
  expect(preferences.reducedMotion).toBe(false);
  expect(reducedMotion(preferences)).toBe(false);
  expect(reducedMotion({ reducedMotion: true })).toBe(true);
  process.env.OGMA_REDUCED_MOTION = "1";
  expect(reducedMotion(preferences)).toBe(true);
});
