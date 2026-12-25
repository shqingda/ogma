import { createHash } from "node:crypto";
import { realpath, readdir } from "node:fs/promises";
import { relative, isAbsolute, join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import * as z from "zod";
import type { ChangeJournal } from "./changes.ts";
import type { Plugin } from "@ogma/core/types";
import { resolvePath, allowedPath, updateTextFile } from "./workspace.ts";
import {
  readFileBytes,
  readTextFile,
  readFileBytesBatch,
} from "./secure-files.ts";
import { runProcess, runWorkspaceCommand, cleanProcessEnv } from "./process.ts";
import { findRepositoryRoot } from "./repository.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";
import { imageMime } from "./image-mime.ts";
import { isPdf, pdfPages } from "./pdf-text.ts";
import { isUtf8 } from "node:buffer";
export { resolvePath } from "./workspace.ts";
export { findRepositoryRoot, readGitBranch } from "./repository.ts";
export { runProcess } from "./process.ts";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_BINARY_BYTES = 16 * 1024 * 1024;

/** Numbered lines from `offset`, with a note on where the file ends. */
function numberedLines(lines: string[], offset: number, limit: number) {
  const shown = lines.slice(offset - 1, offset - 1 + limit);
  const text = shown.map((s, i) => `${offset + i}: ${s}`).join("\n");
  const truncated = text.length > 60_000;
  // Say where the file ends: a read that stops at `limit` cannot tell
  // the model on its own whether lines remain. A final newline does
  // not count as a line.
  const total =
    lines.length > 1 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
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
    truncated,
  };
}

export function codingPlugin(options: {
  /** These three follow the permission mode of the calling session. */
  trusted: boolean | ((sessionId: string) => boolean);
  fullAccess?: (sessionId: string) => boolean;
  reviewReads?: (sessionId: string) => boolean;
  changes?: ChangeJournal;
  /** Explicit sandbox additions from config.json, read at each command. */
  sandbox?: () => SandboxPolicy | undefined;
}): Plugin {
  const trusted = (sessionId: string) =>
    typeof options.trusted === "function"
      ? options.trusted(sessionId)
      : options.trusted;
  return {
    id: "ogma.coding",
    apiVersion: 1,
    setup(host) {
      const update = (
        ctx: import("@ogma/core/types").ToolContext,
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
      // The version of each file this session last read or wrote, so
      // write_file can refuse to replace a file that changed in between.
      const seen = new Map<string, string>();
      const digest = (text: string) =>
        createHash("sha256").update(text).digest("hex");
      const remember = (sessionId: string, path: string, text: string) => {
        const key = `${sessionId}\0${path}`;
        seen.delete(key);
        seen.set(key, digest(text));
        if (seen.size > 5000) seen.delete(seen.keys().next().value!);
      };
      host.registerTool({
        name: "read_file",
        parallel: true,
        description:
          "Read a UTF-8 text file with numbered lines. Use offset and limit for large files. PDF files return their text layer with page markers. PNG, JPEG, GIF and WebP images are returned as images when the model accepts images. Other binary files and invalid UTF-8 are rejected; output truncation is reported explicitly.",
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
            trusted(ctx.sessionId),
            options.reviewReads?.(ctx.sessionId),
          );
          const bytes = await readFileBytes(p, ctx.signal, MAX_BINARY_BYTES);
          const name = relative(ctx.cwd, p) || basename(p);
          const mimeType = imageMime(bytes);
          if (mimeType) {
            const size = `${mimeType.slice(6).toUpperCase()} image, ${bytes.length} bytes`;
            if (bytes.length > MAX_IMAGE_BYTES)
              throw Error(`${name}: ${size}; images over 4 MiB are not sent`);
            if (ctx.supportsImages !== true)
              return {
                text: `${name}: ${size}. ${ctx.supportsImages === false ? "The current model does not accept images" : "Image support is unknown for the current model"}; choose an image-capable model to view it.`,
                isError: true,
                data: { path: p, mimeType, bytes: bytes.length },
              };
            return {
              text: `${name}: ${size}`,
              images: [{ mimeType, data: bytes.toString("base64") }],
              data: { path: p, mimeType, bytes: bytes.length },
            };
          }
          if (isPdf(bytes)) {
            const pages = await pdfPages(bytes, ctx.signal);
            const lines = pages.flatMap((page, i) => [
              `[Page ${i + 1} of ${pages.length}]`,
              ...page.replace(/\r\n?/g, "\n").split("\n"),
            ]);
            const empty = pages.every((page) => !page.trim());
            const result = numberedLines(lines, offset, limit);
            return {
              text:
                (empty
                  ? "[This PDF has no text layer (for example, scanned pages). Text cannot be read without OCR.]\n"
                  : "") + result.text,
              data: {
                path: p,
                pages: pages.length,
                totalLines: lines.length,
                truncated: result.truncated,
              },
            };
          }
          if (bytes.length > 2_000_000)
            throw Error(
              `${name} is larger than 2 MB; read_file reads text files up to 2 MB. Use search to find the part you need.`,
            );
          if (!isUtf8(bytes)) throw Error("File is not valid UTF-8 text");
          const content = bytes.toString("utf8");
          remember(ctx.sessionId, p, content);
          const lines = content.split("\n");
          const result = numberedLines(lines, offset, limit);
          return {
            text: result.text,
            data: {
              path: p,
              totalLines: lines.length,
              truncated: result.truncated,
            },
          };
        },
      });
      host.registerTool({
        name: "write_file",
        description:
          "Create or replace a UTF-8 text file. To replace an existing file, read it first in this session: the write is refused if the file changed since you last read or wrote it. Prefer edit_file for partial changes. Non-UTF-8 files are rejected without changes.",
        schema: z.object({
          path: z.string(),
          content: z.string().max(1_000_000),
          expected: z
            .string()
            .optional()
            .describe(
              "Optional: the exact current content, instead of having read the file.",
            ),
        }),
        async execute({ path, content, expected }, ctx) {
          const p = await allowedPath(ctx, path, true, trusted(ctx.sessionId));
          await update(ctx, p, (current) => {
            if (current === undefined) return content;
            if (expected !== undefined) {
              if (expected !== current)
                throw Error(
                  "File changed: expected content does not match. Read it again before replacing.",
                );
              return content;
            }
            const known = seen.get(`${ctx.sessionId}\0${p}`);
            if (!known)
              throw Error(
                "Read the file with read_file before replacing it, or use edit_file.",
              );
            if (known !== digest(current))
              throw Error(
                "File changed since you last read or wrote it. Read it again before replacing.",
              );
            return content;
          });
          remember(ctx.sessionId, p, content);
          return {
            data: { path: p },
            text: `Wrote ${relative(ctx.cwd, p)} (${Buffer.byteLength(content)} bytes)`,
          };
        },
      });
      const edit = z.object({
        oldText: z.string().min(1),
        newText: z.string(),
        replaceAll: z
          .boolean()
          .optional()
          .describe("Replace every match instead of exactly one."),
      });
      host.registerTool({
        name: "edit_file",
        description:
          "Replace exact text in a UTF-8 file. Give oldText/newText for one change, or edits for several changes applied in order to the same file. Each oldText must match exactly once unless replaceAll is true. If any edit fails, the file is left unchanged.",
        schema: z.object({
          path: z.string(),
          oldText: z.string().min(1).optional(),
          newText: z.string().optional(),
          replaceAll: z.boolean().optional(),
          edits: z.array(edit).min(1).max(100).optional(),
        }),
        async execute({ path, oldText, newText, replaceAll, edits }, ctx) {
          const single = oldText !== undefined || newText !== undefined;
          if (single === (edits !== undefined))
            throw Error("Give either oldText and newText, or edits");
          const changes: Array<z.infer<typeof edit>> = edits ?? [
            edit.parse({ oldText, newText, replaceAll }),
          ];
          const p = await allowedPath(ctx, path, true, trusted(ctx.sessionId));
          let replaced = 0;
          let written = "";
          await update(ctx, p, (old) => {
            if (old === undefined) throw Error("File does not exist");
            let text = old;
            replaced = 0;
            changes.forEach((change, i) => {
              const label = changes.length > 1 ? `Edit ${i + 1}: ` : "";
              const parts = text.split(change.oldText);
              const matches = parts.length - 1;
              // Count overlapping matches too: "aa" occurs twice in "aaa".
              let found = 0;
              for (
                let at = text.indexOf(change.oldText);
                at >= 0;
                at = text.indexOf(change.oldText, at + 1)
              )
                found++;
              if (!matches)
                throw Error(`${label}oldText not found; read the file again`);
              if (found > 1 && !change.replaceAll)
                throw Error(
                  `${label}oldText matches ${found} times; add surrounding text or set replaceAll`,
                );
              if (found !== matches)
                throw Error(
                  `${label}oldText matches overlap; add surrounding text`,
                );
              text = parts.join(change.newText);
              replaced += matches;
            });
            written = text;
            return text;
          });
          remember(ctx.sessionId, p, written);
          return {
            data: { path: p },
            text: `Updated ${relative(ctx.cwd, p)}${replaced > 1 ? ` (${replaced} replacements)` : ""}`,
          };
        },
      });
      host.registerTool({
        name: "list_files",
        parallel: true,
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
        parallel: true,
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
                trusted(ctx.sessionId),
                options.reviewReads?.(ctx.sessionId),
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
          unrestricted ||= options.fullAccess?.(ctx.sessionId) ?? false;
          if (unrestricted || !trusted(ctx.sessionId)) {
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
        parallel: true,
        description: "Read Git status and diff summary.",
        schema: z.object({}),
        async execute(_, ctx) {
          if (
            options.reviewReads?.(ctx.sessionId) &&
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
        parallel: true,
        description:
          "Read Git diff without external diff helpers. Set staged for the index, or base to a branch or commit for every change since this branch left it (committed and uncommitted).",
        schema: z.object({
          staged: z.boolean().default(false),
          base: z
            .string()
            .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/)
            .refine((ref) => !ref.includes("..") && !ref.endsWith(".lock"), {
              message: "Not a branch or commit name",
            })
            .optional(),
        }),
        async execute({ staged, base }, ctx) {
          if (staged && base) throw Error("Use either staged or base");
          if (
            options.reviewReads?.(ctx.sessionId) &&
            !(await ctx.approve(
              "Read Git diff, which may include sensitive workspace files",
            ))
          )
            throw Error("Permission denied");
          return runWorkspaceCommand(
            `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null --no-pager --no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null diff --no-ext-diff --no-textconv --ignore-submodules=all${staged ? " --cached" : ""}${base ? ` --merge-base ${base} --` : ""}`,
            ctx,
          );
        },
      });
    },
  };
}
type SkillResource = { name: string; description: string; path: string };
export type Resources = { skills: SkillResource[]; instructions: string[] };
/**
 * 客户端管理的技能。`directories` 是要加上的技能目录，同名时优先；
 * `disabled` 是停用的技能目录名，从哪里找到都不加载。
 */
export type ClientSkills = { directories: string[]; disabled: string[] };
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
  client: ClientSkills = { directories: [], disabled: [] },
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
  // A disabled name counts as seen, so no copy of that skill loads.
  const seen = new Set(client.disabled);
  const folders = [
    join(cwd, ".agents/skills"),
    join(cwd, ".ogma/skills"),
    join(homedir(), ".agents/skills"),
    join(homedir(), ".ogma/skills"),
  ];
  // Registered directories share one batch instead of one reader per skill.
  for (const source of [client.directories, ...folders, installedSkills]) {
    try {
      const root =
        typeof source === "string" ? await realpath(source) : undefined;
      const directories = root
        ? (await readdir(root, { withFileTypes: true }))
            .filter((entry) => entry.isDirectory())
            .slice(0, 100)
            .map((entry) => join(root, entry.name))
        : (source as readonly string[]).slice(0, 100);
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
