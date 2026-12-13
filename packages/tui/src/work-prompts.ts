// Prompts behind /init and /review. Both TUIs send the same text as a user turn.

/** A branch, tag or commit name that is safe to pass to git as one argument. */
export function checkGitRef(ref: string) {
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(ref) ||
    ref.includes("..") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock")
  )
    throw Error(`Not a branch or commit name: ${ref}`);
  return ref;
}

export function initPrompt() {
  return [
    "/init: Draft an AGENTS.md for this repository.",
    "",
    "1. Survey the project with read_file, list_files and search: README, package or build files, CI configuration, test layout, and a few representative source files.",
    "2. If AGENTS.md (or CLAUDE.md) already exists, read it first. Keep what the owner wrote; add or correct only what the files show.",
    "3. Write AGENTS.md at the workspace root. Keep it under about 150 lines. Cover: what the project is; the directory layout; the exact commands to install, build, test and lint; code conventions you can see in the code; and things a contributor must not do.",
    "4. List only commands and facts you found in the files. Do not invent commands, versions or policies. Mark anything you could not confirm as unconfirmed.",
    "5. End with a short summary of what you wrote and what the owner must check.",
  ].join("\n");
}

export function reviewPrompt(base?: string) {
  const scope = base
    ? `the changes on this branch since it left ${base}: call git_diff with base "${base}" (committed and uncommitted changes since the merge base)`
    : "the uncommitted changes: call git_status, then git_diff and git_diff with staged true";
  return [
    `/review${base ? " " + base : ""}: Review ${scope}.`,
    "",
    "This is a read-only review. Do not edit files and do not run commands that change state.",
    "Read the surrounding code with read_file where the diff alone is not enough to judge a change.",
    "Look for: bugs and wrong behavior, missing error handling, security problems, data loss, broken tests or missing tests for changed behavior, and changes that contradict the project's instructions.",
    "Report each finding with its file:line, the severity (high, medium or low), what goes wrong and when, and the fix. Put the most severe first. Do not report style preferences as bugs.",
    "If there are no changes, say so. If you find nothing wrong, say so and say what you checked.",
  ].join("\n");
}

/** `/init` 或 `/review` 及其参数对应的提示词。 */
export function workPrompt(command: "init" | "review", arg: string) {
  const base = arg.trim();
  if (command === "init" && base) throw Error("Use /init");
  return command === "init"
    ? initPrompt()
    : reviewPrompt(base ? checkGitRef(base) : undefined);
}
