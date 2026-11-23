// Startup checks for programs Ogma runs but does not bundle.
import { stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

/** Finds an executable on PATH the way a shell does, without running it. */
export async function onPath(name: string, path = process.env.PATH ?? "") {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isFile() && info.mode & 0o111) return candidate;
  }
}

export const missingRipgrep =
  "ripgrep (rg) is not on PATH. Project search, list_files and @ file completion need it. Install it with: brew install ripgrep";

/** A notice when rg is missing; undefined when it is found. */
export async function ripgrepNotice(path?: string) {
  return (await onPath("rg", path)) ? undefined : missingRipgrep;
}
