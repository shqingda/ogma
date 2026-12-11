// File changes as ACP v2 diff content: structured `changes` plus a renderable
// `git_patch`. ACP's git_patch is Git's `--patch` text with absolute paths and
// no `a/` or `b/` prefix; paths are quoted the way Git quotes them.
import { isAbsolute, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { changeDiff } from "../../core/src/change-diff.ts";
import type { Runtime } from "../../../packages/runtime/src/index.ts";

const escapes: Record<number, string> = {
  0x07: "\\a",
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\v",
  0x0c: "\\f",
  0x0d: "\\r",
  0x22: '\\"',
  0x5c: "\\\\",
};

/** A path as Git writes it in a patch: C-quoted when it has unusual bytes. */
export function gitQuote(path: string) {
  const bytes = Buffer.from(path, "utf8");
  if (!bytes.some((byte) => byte < 0x20 || byte >= 0x7f || escapes[byte]))
    return path;
  let quoted = '"';
  for (const byte of bytes)
    quoted +=
      escapes[byte] ??
      (byte < 0x20 || byte >= 0x7f
        ? "\\" + byte.toString(8).padStart(3, "0")
        : String.fromCharCode(byte));
  return quoted + '"';
}

/** One file's change as Git `--patch` text with absolute paths. */
export function gitPatch(
  path: string,
  before: string | undefined,
  after: string | undefined,
) {
  if (!isAbsolute(path))
    throw Error(`git_patch paths must be absolute: ${path}`);
  const name = gitQuote(path);
  // Git ends a ---/+++ line with a tab when the unquoted name has a space.
  const side = (missing: boolean) =>
    missing
      ? "/dev/null"
      : name + (name === path && /\s/.test(path) ? "\t" : "");
  const body = changeDiff(path, before, after).split("\n").slice(2);
  return [
    `diff --git ${name} ${name}`,
    ...(before === undefined ? ["new file mode 100644"] : []),
    ...(after === undefined ? ["deleted file mode 100644"] : []),
    `--- ${side(before === undefined)}`,
    `+++ ${side(after === undefined)}`,
    ...body,
    "",
  ].join("\n");
}

/** ACP v2 diff content for one file change. */
export function fileDiff(
  path: string,
  before: string | undefined,
  after: string | undefined,
): acp.ToolCallContent {
  const operation =
    before === undefined ? "add" : after === undefined ? "delete" : "modify";
  return {
    type: "diff",
    changes: [{ operation, path, fileType: "text" } as acp.DiffChange],
    patch: { format: "git_patch", text: gitPatch(path, before, after) },
  };
}

/**
 * The diff a file tool call made, from the change journal, which holds the
 * file's text from before the tool ran. Undefined when the call changed
 * nothing (or its record is gone).
 */
export async function toolCallDiff(
  runtime: Runtime,
  sessionId: string,
  cwd: string,
  callId: string,
) {
  const changes = await runtime.changes.list(sessionId);
  const entry = changes.find(
    (change) =>
      change.origin?.callId === callId &&
      (change.state === "committed" || change.state === "reverted"),
  );
  if (!entry) return undefined;
  return changeContent(runtime, sessionId, cwd, entry.id);
}

/** ACP v2 diff content for one recorded change. */
export async function changeContent(
  runtime: Runtime,
  sessionId: string,
  cwd: string,
  changeId: string,
) {
  const detail = await runtime.changes.detail(sessionId, changeId);
  if (!detail) return undefined;
  return fileDiff(resolve(cwd, detail.entry.path), detail.before, detail.after);
}
