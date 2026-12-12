import { execFile } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", args, { cwd, timeout: 30000 })).stdout.trim();

/** The repository's worktrees, the main one first. */
export async function listWorktrees(cwd: string) {
  const top = await git(cwd, "rev-parse", "--show-toplevel").catch(() => {
    throw Error("Worktrees need a git repository");
  });
  const worktrees: Array<{ path: string; branch?: string; head?: string }> = [];
  for (const block of (await git(top, "worktree", "list", "--porcelain")).split(
    "\n\n",
  )) {
    const fields = new Map(
      block.split("\n").map((line) => {
        const space = line.indexOf(" ");
        return space < 0
          ? [line, ""]
          : [line.slice(0, space), line.slice(space + 1)];
      }),
    );
    const path = fields.get("worktree");
    if (!path) continue;
    const branch = fields.get("branch")?.replace(/^refs\/heads\//, "");
    const head = fields.get("HEAD");
    worktrees.push({
      path,
      ...(branch ? { branch } : {}),
      ...(head ? { head } : {}),
    });
  }
  return worktrees;
}

/**
 * Adds a worktree beside the repository on branch `name`, created from HEAD
 * when missing.
 */
export async function createWorktree(cwd: string, name: string) {
  const top = await git(cwd, "rev-parse", "--show-toplevel").catch(() => {
    throw Error("Worktrees need a git repository");
  });
  name = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || name.includes(".."))
    throw Error("Worktree names use letters, digits, . _ - or /");
  const path = join(
    dirname(top),
    `${basename(top)}-${name.replaceAll("/", "-")}`,
  );
  const exists = await git(
    top,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${name}`,
  )
    .then(() => true)
    .catch(() => false);
  await git(
    top,
    "worktree",
    "add",
    ...(exists ? [path, name] : ["-b", name, path]),
  ).catch((error) => {
    throw Error(String(error.stderr || error.message).trim());
  });
  return { path, branch: name, created: !exists };
}

/**
 * `/worktree`: lists the repository's worktrees, or with a name adds one
 * beside the repository on a branch of that name (created when missing).
 * Ogma stays in its workspace; the result says how to start in the new one.
 */
export async function worktreeCommand(cwd: string, name: string) {
  if (!name.trim()) {
    await git(cwd, "rev-parse", "--show-toplevel").catch(() => {
      throw Error("/worktree needs a git repository");
    });
    return await git(cwd, "worktree", "list");
  }
  const { path, branch, created } = await createWorktree(cwd, name).catch(
    (error: Error) => {
      throw error.message === "Worktree names use letters, digits, . _ - or /"
        ? Error("Use /worktree NAME with letters, digits, . _ - or /")
        : error.message === "Worktrees need a git repository"
          ? Error("/worktree needs a git repository")
          : error;
    },
  );
  return `Worktree ready: ${path} (branch ${branch}${created ? ", new" : ""}).\nStart Ogma there with: ogma --cwd ${JSON.stringify(path)}`;
}
