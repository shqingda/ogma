import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";
import {
  commandCompletions,
  commandNames,
} from "../packages/tui/src/commands.ts";
import {
  checkGitRef,
  initPrompt,
  reviewPrompt,
} from "../packages/tui/src/work-prompts.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

it("offers /init and /review in both TUIs with prompts that keep the review read-only", () => {
  for (const mode of ["native", "attached"] as const) {
    expect(commandNames(mode)).toEqual(
      expect.arrayContaining(["init", "review"]),
    );
    expect(commandCompletions(mode).map((c) => c.name)).toEqual(
      expect.arrayContaining(["init", "review"]),
    );
  }
  expect(initPrompt()).toContain("AGENTS.md");
  expect(initPrompt()).toContain("Do not invent commands");
  expect(reviewPrompt()).toContain("git_diff and git_diff with staged true");
  expect(reviewPrompt("main")).toContain('git_diff with base "main"');
  for (const prompt of [reviewPrompt(), reviewPrompt("main")])
    expect(prompt).toContain("Do not edit files");
  for (const ref of ["main", "origin/main", "v1.2.0", "a1b2c3d", "feature_x"])
    expect(checkGitRef(ref)).toBe(ref);
  for (const ref of ["-x", "a..b", "main;rm", "a b", "x.lock", "dir/", ""])
    expect(() => checkGitRef(ref)).toThrow();
});

it("git_diff with base shows committed and uncommitted changes since the branch point", async () => {
  const home = await mkdtemp(join(tmpdir(), "ogma-review-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "workspace");
  await mkdir(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
  git("init", "-q", "-b", "main");
  await writeFile(join(cwd, "a.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  await writeFile(join(cwd, "a.txt"), "base\ncommitted\n");
  git("commit", "-qam", "feature");
  await writeFile(join(cwd, "a.txt"), "base\ncommitted\nuncommitted\n");
  const runtime = await Runtime.open({
    cwd,
    home,
    demo: true,
    permissionMode: "ask",
    approve: async () => false,
  });
  cleanup.unshift(() => runtime.close());
  const agent = await runtime.agent(await runtime.session());
  const invoke = (args: Record<string, unknown>) =>
    agent.invoke("git_diff", args, AbortSignal.timeout(15000));
  const since = await invoke({ base: "main" });
  if (process.platform !== "darwin") return;
  expect(since.isError).toBeFalsy();
  expect(since.text).toContain("+committed");
  expect(since.text).toContain("+uncommitted");
  const local = await invoke({});
  expect(local.text).not.toContain("+committed");
  expect(local.text).toContain("+uncommitted");
  for (const base of ["--output=/tmp/x", "main;touch x", "a..b"])
    expect((await invoke({ base })).isError).toBe(true);
  expect((await invoke({ base: "main", staged: true })).isError).toBe(true);
});
