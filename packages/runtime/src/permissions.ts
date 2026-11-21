import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import type { PermissionRequest } from "../../core/src/types.ts";
import { resolvePath } from "../../tools/src/index.ts";
import { sensitivePath } from "../../tools/src/workspace.ts";

export const permissionModeSchema = z.enum(["ask", "auto", "full"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;
const savedSchema = z.record(z.string(), permissionModeSchema);
export const permissionOptions: Array<{
  value: PermissionMode;
  label: string;
  description: string;
}> = [
  {
    value: "ask",
    label: "Confirm actions",
    description:
      "Workspace edits and sandboxed commands; confirm outside access or unrestricted commands.",
  },
  {
    value: "auto",
    label: "Approve for me",
    description:
      "Approve known low-risk actions; ask for risky or unknown actions.",
  },
  {
    value: "full",
    label: "Full Access",
    description: "External files and network commands without approval.",
  },
];

async function savedModes(home: string) {
  try {
    return savedSchema.parse(
      JSON.parse(await readFile(join(home, "permissions.json"), "utf8")),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function loadPermissionMode(
  home: string,
  cwd: string,
): Promise<PermissionMode> {
  return (await loadSavedPermissionMode(home, cwd)) ?? "ask";
}

/** Undefined preserves a non-interactive host's existing trust policy. */
export async function loadSavedPermissionMode(
  home: string,
  cwd: string,
): Promise<PermissionMode | undefined> {
  return (await savedModes(home))[await realpath(cwd)];
}

export async function savePermissionMode(
  home: string,
  cwd: string,
  mode: PermissionMode,
) {
  const next = permissionModeSchema.parse(mode);
  const key = await realpath(cwd);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const saved = await savedModes(home);
  const temporary = join(home, `.permissions-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify({ ...saved, [key]: next }), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, join(home, "permissions.json"));
  } finally {
    await rm(temporary, { force: true });
  }
  return next;
}

function lowRiskCommand(command: unknown) {
  if (typeof command !== "string") return false;
  const words = command.trim().split(/\s+/);
  // Only literal arguments. No shell expansion, redirection, pipelines or scripts.
  if (!words.every((word) => /^[\w./:=,@%+-]+$/.test(word))) return false;
  if (words.some((word) => sensitivePath.test(word))) return false;
  const name = words.shift();
  if (name === "pwd") return words.length === 0;
  const flags: Record<string, Set<string>> = {
    ls: new Set(["-l", "-a", "-la", "-al", "-h", "-lah", "--"]),
  };
  const allowed = name ? flags[name] : undefined;
  // Content-reading shell commands cannot authorize individual paths or aliases.
  // Use the file tools for automatic per-resource approval instead.
  return (
    !!allowed &&
    words.every((word) => !word.startsWith("-") || allowed.has(word))
  );
}

/**
 * What "Allow for this session" remembers: one exact operation. Undefined when
 * the operation must be approved every time: sensitive or Git control paths,
 * writes outside the workspace, and commands without the sandbox.
 */
export async function sessionGrantKey(
  request: PermissionRequest,
  cwd: string,
): Promise<string | undefined> {
  const file =
    request.capability?.kind === "file"
      ? request.capability
      : ["read_file", "write_file", "edit_file"].includes(request.tool) &&
          typeof request.arguments.path === "string"
        ? {
            path: request.arguments.path,
            write: request.tool !== "read_file",
          }
        : undefined;
  if (file) {
    if (sensitivePath.test(file.path)) return undefined;
    const resolved = await resolvePath(cwd, file.path);
    if (sensitivePath.test(resolved.path)) return undefined;
    if (file.write && !resolved.inside) return undefined;
    return `${request.tool}:${file.write ? "write" : "read"}:${resolved.path}`;
  }
  if (request.tool === "shell" || request.tool === "terminal_start") {
    const command = request.arguments.command;
    if (request.arguments.unrestricted === true) return undefined;
    if (typeof command !== "string" || !command.trim()) return undefined;
    if (command.split(/\s+/).some((word) => sensitivePath.test(word)))
      return undefined;
    return `${request.tool}:${command.trim()}`;
  }
  return `${request.tool}:${stableJson(request.arguments)}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export async function canAutoApprove(request: PermissionRequest, cwd: string) {
  if (request.capability?.kind === "file") {
    const resolved = await resolvePath(cwd, request.capability.path);
    return resolved.inside && !sensitivePath.test(resolved.path);
  }
  if (["read_file", "write_file", "edit_file"].includes(request.tool)) {
    const path = request.arguments.path;
    if (typeof path !== "string") return false;
    const resolved = await resolvePath(cwd, path);
    if (!resolved.inside) return false;
    return !sensitivePath.test(resolved.path);
  }
  if (request.tool === "shell" || request.tool === "terminal_start")
    return (
      request.arguments.unrestricted !== true &&
      lowRiskCommand(request.arguments.command)
    );
  if (request.tool === "browser")
    return ["snapshot", "screenshot", "close"].includes(
      String(request.arguments.action),
    );
  return false;
}
