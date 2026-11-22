import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * The nearest directory at or above `cwd` that holds `.git` (a directory, or a
 * file in a linked worktree). Undefined outside a repository.
 */
export async function findRepositoryRoot(cwd: string) {
  let directory: string;
  try {
    directory = await realpath(cwd);
  } catch {
    return undefined;
  }
  for (;;) {
    try {
      await stat(join(directory, ".git"));
      return directory;
    } catch {}
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * The checked-out branch read from HEAD, or `detached at <sha>`; undefined
 * when HEAD cannot be read. Reads files only: no Git process, hooks or config.
 */
export async function readGitBranch(root: string) {
  try {
    const dotGit = join(root, ".git");
    let gitDirectory = dotGit;
    if ((await stat(dotGit)).isFile()) {
      const pointer = (await readFile(dotGit, "utf8")).slice(0, 4096);
      const target = pointer.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!target) return undefined;
      gitDirectory = resolve(root, target);
    }
    const head = (await readFile(join(gitDirectory, "HEAD"), "utf8"))
      .slice(0, 4096)
      .trim();
    const branch = head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1];
    if (branch) return branch;
    if (/^[0-9a-f]{40,64}$/.test(head))
      return `detached at ${head.slice(0, 7)}`;
    return undefined;
  } catch {
    return undefined;
  }
}
