import { execFile } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", args, { cwd, timeout: 30000 })).stdout.trim();

/**
 * `/worktree`: lists the repository's worktrees, or with a name adds one
 * beside the repository on a branch of that name (created when missing).
 * Ogma stays in its workspace; the result says how to start in the new one.
 */
export async function worktreeCommand(cwd: string, name: string) {
  const top = await git(cwd, "rev-parse", "--show-toplevel").catch(() => {
    throw Error("/worktree needs a git repository");
  });
  name = name.trim();
  if (!name) return await git(top, "worktree", "list");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || name.includes(".."))
    throw Error("Use /worktree NAME with letters, digits, . _ - or /");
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
  return `Worktree ready: ${path} (branch ${name}${exists ? "" : ", new"}).\nStart Ogma there with: ogma --cwd ${JSON.stringify(path)}`;
}
