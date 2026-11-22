import { realpath, readdir } from "node:fs/promises";
import { relative, isAbsolute, join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import * as z from "zod";
import type { ChangeJournal } from "./changes.ts";
import type { Plugin } from "../../core/src/types.ts";
import { resolvePath, allowedPath, updateTextFile } from "./workspace.ts";
import {
  readFileBytes,
  readTextFile,
  readFileBytesBatch,
} from "./secure-files.ts";
import { runProcess, runWorkspaceCommand, cleanProcessEnv } from "./process.ts";
import { findRepositoryRoot } from "./repository.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";
export { resolvePath } from "./workspace.ts";
export { findRepositoryRoot, readGitBranch } from "./repository.ts";
export { runProcess } from "./process.ts";
export function codingPlugin(options: {
  trusted: boolean | (() => boolean);
  fullAccess?: () => boolean;
  reviewReads?: () => boolean;
  changes?: ChangeJournal;
  /** Explicit sandbox additions from config.json, read at each command. */
  sandbox?: () => SandboxPolicy | undefined;
}): Plugin {
  const trusted = () =>
    typeof options.trusted === "function" ? options.trusted() : options.trusted;
  return {
    id: "ogma.coding",
    apiVersion: 1,
    setup(host) {
      const update = (
        ctx: import("../../core/src/types.ts").ToolContext,
        path: string,
        replace: (current: string | undefined) => string,
      ) =>
        options.changes
          ? options.changes.update(
              ctx.sessionId,
              path,
              ctx.signal,
              replace,
              ctx.checkpoint,
              ctx.runId,
              ctx.callId
                ? {
                    callId: ctx.callId,
                    ...(ctx.parentCallId
                      ? { parentCallId: ctx.parentCallId }
                      : {}),
                    tool: "file",
                    ...(ctx.plan ? { plan: ctx.plan } : {}),
                  }
                : undefined,
            )
          : updateTextFile(path, ctx.signal, replace, ctx.checkpoint);
      host.registerTool({
        name: "read_file",
        description:
          "Read a UTF-8 text file with numbered lines. Use offset and limit for large files. Invalid UTF-8 is rejected; output truncation is reported explicitly.",
        schema: z.object({
          path: z.string(),
          offset: z.number().int().min(1).default(1),
          limit: z.number().int().min(1).max(1000).default(200),
        }),
        async execute({ path, offset, limit }, ctx) {
          const p = await allowedPath(
            ctx,
            path,
            false,
            trusted(),
            options.reviewReads?.(),
          );
          const lines = (await readTextFile(p, ctx.signal)).split("\n");
          const shown = lines.slice(offset - 1, offset - 1 + limit);
          const text = shown.map((s, i) => `${offset + i}: ${s}`).join("\n");
          const truncated = text.length > 60_000;
          // Say where the file ends: a read that stops at `limit` cannot tell
          // the model on its own whether lines remain. A final newline does
          // not count as a line.
          const total =
            lines.length > 1 && lines.at(-1) === ""
              ? lines.length - 1
              : lines.length;
          const end = offset - 1 + shown.length;
          const where =
            end < total
              ? `[Lines ${offset}-${end} of ${total}; ${total - end} more. Use offset=${end + 1} to continue.]`
              : shown.length === limit && offset <= total
                ? `[End of file: ${total} lines.]`
                : "";
          return {
            // Truncated output loses its tail, so the note goes first there.
            text: truncated
              ? "[File output truncated; read smaller line ranges. Very long lines may still be truncated.]\n" +
                (where && where + "\n") +
                text.slice(0, 60_000)
              : text + (where && "\n" + where),
            data: { path: p, totalLines: lines.length, truncated },
          };
        },
      });
      host.registerTool({
        name: "write_file",
        description:
          "Create or replace a UTF-8 text file. Existing files require expected content to prevent overwriting concurrent edits. Non-UTF-8 files are rejected without changes.",
        schema: z.object({
          path: z.string(),
          content: z.string().max(1_000_000),
          expected: z.string().optional(),
        }),
        async execute({ path, content, expected }, ctx) {
          const p = await allowedPath(ctx, path, true, trusted());
          await update(ctx, p, (current) => {
            if (current !== undefined && expected !== current)
              throw Error(
                "File changed or expected content missing. Read it before replacing.",
              );
            return content;
          });
          return {
            text: `Wrote ${relative(ctx.cwd, p)} (${Buffer.byteLength(content)} bytes)`,
          };
        },
      });
      host.registerTool({
        name: "edit_file",
        description: "Replace one exact, unique text match in a UTF-8 file.",
        schema: z.object({
          path: z.string(),
          oldText: z.string().min(1),
          newText: z.string(),
        }),
        async execute({ path, oldText, newText }, ctx) {
          const p = await allowedPath(ctx, path, true, trusted());
          await update(ctx, p, (old) => {
            if (old === undefined) throw Error("File does not exist");
            const index = old.indexOf(oldText);
            if (index < 0 || old.indexOf(oldText, index + 1) !== -1)
              throw Error("Expected exactly one match");
            return (
              old.slice(0, index) + newText + old.slice(index + oldText.length)
            );
          });
          return { text: `Updated ${relative(ctx.cwd, p)}` };
        },
      });
      host.registerTool({
        name: "list_files",
        description: "List project files with ripgrep; respects ignore files.",
        schema: z.object({ glob: z.string().optional() }),
        async execute({ glob }, ctx) {
          const result = await runProcess(
            "rg",
            [
              "--no-config",
              "--no-require-git",
              "--files",
              ...(glob ? ["-g", glob] : []),
            ],
            ctx,
            { env: cleanProcessEnv() },
          );
          ctx.signal.throwIfAborted();
          if (
            !result.text &&
            (result.data as { exitCode?: number })?.exitCode === 1
          )
            result.isError = false;
          return result;
        },
      });
      host.registerTool({
        name: "search",
        description:
          "Search project text with ripgrep; respects ignore files. Returns at most 30 matching lines per file and 48000 characters overall; narrow the pattern or glob for more focused results.",
        schema: z.object({ pattern: z.string(), glob: z.string().optional() }),
        async execute({ pattern, glob }, ctx) {
          // Enumerate names only, authorize each resource, then scan content.
          // A user glob must never override the file-reading permission policy.
          const files = await runProcess(
            "rg",
            [
              "--no-config",
              "--no-require-git",
              "--files",
              "-0",
              ...(glob ? ["-g", glob] : []),
            ],
            ctx,
            { limit: 1_000_000, env: cleanProcessEnv() },
          );
          if (
            files.isError &&
            (files.data as { exitCode?: number })?.exitCode !== 1
          )
            return files;
          if (files.text && !files.text.endsWith("\0"))
            throw Error(
              "Search file list is incomplete; narrow the glob and retry.",
            );
          const paths: string[] = [];
          for (const path of files.text.split("\0").filter(Boolean))
            paths.push(
              await allowedPath(
                ctx,
                path,
                false,
                trusted(),
                options.reviewReads?.(),
              ),
            );
          let text = "";
          for (let offset = 0; offset < paths.length; offset += 8) {
            const results = await Promise.all(
              paths.slice(offset, offset + 8).map(async (path) => {
                await ctx.checkpoint?.();
                const input = await readFileBytes(
                  path,
                  ctx.signal,
                  16 * 1024 * 1024,
                );
                const result = await runProcess(
                  "rg",
                  [
                    "--no-config",
                    "-n",
                    "--no-filename",
                    "--max-count",
                    "30",
                    "--",
                    pattern,
                    "-",
                  ],
                  ctx,
                  { limit: 48000, env: cleanProcessEnv(), input },
                );
                if (!result.isError)
                  result.text =
                    result.text
                      .split("\n")
                      .filter(Boolean)
                      .map((line) => `${path}:${line}`)
                      .join("\n") + (result.text.endsWith("\n") ? "\n" : "");
                return result;
              }),
            );
            for (const result of results) {
              if (
                result.isError &&
                (result.data as { exitCode?: number })?.exitCode !== 1
              )
                return result;
              text += result.text.slice(0, Math.max(0, 48000 - text.length));
            }
            if (text.length >= 48000) break;
          }
          if (text.length >= 48000)
            text +=
              "\n[Search output limit reached; narrow the pattern or glob.]";
          return { text, isError: false };
        },
      });
      host.registerTool({
        name: "shell",
        description:
          "Run a workspace sandboxed shell command. The sandbox has no network unless domains are allowed, keeps .git read-only and hides files outside the workspace; the system prompt lists its limits. Set unrestricted when expanded access is necessary; approval depends on the selected permission mode. Full Access runs host commands without the sandbox.",
        schema: z.object({
          command: z.string().min(1).max(16000),
          timeoutMs: z.number().int().min(100).max(300000).default(60000),
          unrestricted: z.boolean().default(false),
        }),
        async execute({ command, timeoutMs, unrestricted }, ctx) {
          unrestricted ||= options.fullAccess?.() ?? false;
          if (unrestricted || !trusted()) {
            if (
              !(await ctx.approve(
                `Run ${unrestricted ? "unrestricted host" : "workspace sandbox"} command:\n${command}`,
              ))
            )
              throw Error("Permission denied");
          }
          return runWorkspaceCommand(command, ctx, {
            unrestricted,
            timeout: timeoutMs,
            observe: true,
            sandbox: options.sandbox?.(),
          });
        },
      });
      host.registerTool({
        name: "git_status",
        description: "Read Git status and diff summary.",
        schema: z.object({}),
        async execute(_, ctx) {
          if (
            options.reviewReads?.() &&
            !(await ctx.approve(
              "Read Git status, which may run repository filters and read sensitive workspace files",
            ))
          )
            throw Error("Permission denied");
          return runWorkspaceCommand(
            "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null --no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null status --short --branch --ignore-submodules=all",
            ctx,
          );
        },
      });
      host.registerTool({
        name: "git_diff",
        description: "Read Git diff without external diff helpers.",
        schema: z.object({ staged: z.boolean().default(false) }),
        async execute({ staged }, ctx) {
          if (
            options.reviewReads?.() &&
            !(await ctx.approve(
              "Read Git diff, which may include sensitive workspace files",
            ))
          )
            throw Error("Permission denied");
          return runWorkspaceCommand(
            `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null --no-pager --no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null diff --no-ext-diff --no-textconv --ignore-submodules=all${staged ? " --cached" : ""}`,
            ctx,
          );
        },
      });
    },
  };
}
type SkillResource = { name: string; description: string; path: string };
export type Resources = { skills: SkillResource[]; instructions: string[] };
/** Combined character budget shared by every instruction file. */
const INSTRUCTION_BUDGET = 32000;
type InstructionFile = { label: string; path: string; text: string };
/**
 * Read one optional instruction file that must stay inside `directory`.
 * Absent files skip the secure reader; existing files still pass
 * canonical-root checks and descriptor-safe reads.
 */
async function readInstructionFile(directory: string, file: string) {
  try {
    const target = await resolvePath(
      directory,
      await realpath(join(directory, file)),
    );
    if (!target.inside) return undefined;
    const text = await readTextFile(
      target.path,
      AbortSignal.timeout(10000),
      16 * 1024 * 1024,
    );
    return { path: target.path, text };
  } catch {
    return undefined;
  }
}
/**
 * Instruction files from general to specific: the user's file in the Ogma
 * home, then `AGENTS.md` (or `CLAUDE.md` when absent) in each directory from
 * the repository root down to the workspace, then `.ogma/AGENTS.md`. Outside
 * a repository only the workspace directory is read.
 */
async function instructionFiles(cwd: string, home?: string) {
  const workspace = await realpath(cwd).catch(() => cwd);
  const root = await findRepositoryRoot(workspace);
  const directories = [workspace];
  if (root)
    for (let directory = workspace; directory !== root;) {
      directory = dirname(directory);
      directories.unshift(directory);
    }
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  const add = (label: string, found?: { path: string; text: string }) => {
    if (!found || seen.has(found.path)) return false;
    seen.add(found.path);
    files.push({ label, ...found });
    return true;
  };
  if (home) {
    const found = await readInstructionFile(home, "AGENTS.md");
    const shown = relative(homedir(), found?.path ?? "");
    add(
      `User instructions (${
        found && !shown.startsWith("..") && !isAbsolute(shown)
          ? join("~", shown)
          : found?.path
      })`,
      found,
    );
  }
  for (const directory of directories) {
    const inWorkspace = directory === workspace;
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const found = await readInstructionFile(directory, file);
      const label = inWorkspace
        ? `Workspace instructions (${file})`
        : `Repository instructions (${relative(root!, join(directory, file))})`;
      if (add(label, found)) break;
    }
  }
  add(
    "Workspace instructions (.ogma/AGENTS.md)",
    await readInstructionFile(workspace, ".ogma/AGENTS.md"),
  );
  return files;
}
export async function loadInstructions(
  cwd: string,
  report?: (resources: Resources) => void,
  installedSkills: readonly string[] = [],
  home?: string,
) {
  const sections: string[] = [];
  const resources: Resources = { skills: [], instructions: [] };
  const files = await instructionFiles(cwd, home);
  // The most specific files are kept whole first; general ones are cut.
  let budget = INSTRUCTION_BUDGET;
  const workspaceFiles = files.filter((f) =>
    f.label.startsWith("Workspace instructions"),
  );
  const specificFirst = [
    ...workspaceFiles,
    ...files.filter((f) => !workspaceFiles.includes(f)).reverse(),
  ];
  const kept = new Map<InstructionFile, string>();
  for (const file of specificFirst) {
    const text = file.text.slice(0, budget);
    kept.set(file, text);
    budget -= text.length;
  }
  for (const file of files) {
    sections.push(`${file.label}:\n${kept.get(file)}`);
    resources.instructions.push(file.path);
  }
  const seen = new Set<string>();
  const folders = [
    join(cwd, ".agents/skills"),
    join(cwd, ".ogma/skills"),
    join(homedir(), ".agents/skills"),
    join(homedir(), ".ogma/skills"),
  ];
  // Registered directories share one batch instead of one reader per skill.
  for (const folder of [...folders, undefined]) {
    try {
      const root = folder ? await realpath(folder) : undefined;
      const directories = root
        ? (await readdir(root, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory())
            .slice(0, 100)
            .map((entry) => join(root, entry.name))
        : installedSkills.slice(0, 100);
      const discovered = await Promise.all(
        directories.map(async (directory) => {
          try {
            const boundary = root ?? (await realpath(directory));
            const path = await realpath(join(directory, "SKILL.md"));
            const rel = relative(boundary, path);
            if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
            return { name: basename(directory), path };
          } catch {
            return undefined;
          }
        }),
      );
      const authorized = discovered.filter((item) => item !== undefined);
      const descriptions: SkillResource[] = [];
      await readFileBytesBatch(
        authorized.map((item) => item.path),
        AbortSignal.timeout(10000),
        (result, index) => {
          if (result.status === "rejected") return;
          const item = authorized[index]!;
          // Validate the whole file before decoding a bounded prefix. Four
          // bytes per UTF-16 unit covers every first-4096-character result and
          // avoids a short V8 slice retaining the complete skill body.
          const text = result.value
            .subarray(0, 16384)
            .toString("utf8")
            .slice(0, 4096);
          descriptions.push({
            ...item,
            description: text.match(/^description:\s*(.+)$/m)?.[1] ?? item.name,
          });
        },
      );
      for (const item of descriptions) {
        if (item && !seen.has(item.name) && resources.skills.length < 100) {
          seen.add(item.name);
          resources.skills.push(item);
        }
      }
    } catch {}
  }
  if (resources.skills.length)
    sections.push(
      "Available skills (read the SKILL.md when needed):\n" +
        resources.skills
          .map((s) => `${s.name}: ${s.description} — read ${s.path} to apply.`)
          .join("\n")
          .slice(0, 16000),
    );
  report?.(resources);
  return sections.join("\n\n");
}
