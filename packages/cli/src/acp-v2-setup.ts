// What a client may set when it creates or resumes a session over ACP v2:
// MCP servers, extra workspace roots and a system prompt. Everything is checked
// before the session is created or changed, so a bad request has no effect.
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { McpEndpoint } from "../../tools/src/mcp.ts";

/** What `initialize` advertises for session setup. */
export const MCP_CAPABILITIES: acp.McpCapabilities = { stdio: {}, http: {} };

export type SessionSetup = {
  servers: McpEndpoint[];
  /** Real paths of existing directories. */
  directories: string[];
  systemPrompt?: { mode: "append" | "override"; text: string };
};

const invalid = (message: string) =>
  acp.RequestError.invalidParams(undefined, message);

const pairs = (
  list: unknown,
  what: string,
): Record<string, string> | undefined => {
  if (list == null) return undefined;
  if (!Array.isArray(list)) throw invalid(`${what} must be a list`);
  const record: Record<string, string> = {};
  for (const item of list) {
    if (
      typeof item?.name !== "string" ||
      !item.name ||
      typeof item.value !== "string"
    )
      throw invalid(`Each ${what} entry needs a name and a value`);
    record[item.name] = item.value;
  }
  return record;
};

function servers(list: acp.McpServer[] | null | undefined): McpEndpoint[] {
  if (!list?.length) return [];
  acp.assertSupportedMcpServers(list, MCP_CAPABILITIES);
  const names = new Set<string>();
  return list.map((server) => {
    const entry = server as Record<string, any>;
    const name = entry.name;
    if (typeof name !== "string" || !name)
      throw invalid("Each MCP server needs a name");
    if (names.has(name)) throw invalid(`Duplicate MCP server name: ${name}`);
    names.add(name);
    if (entry.type === "stdio") {
      if (typeof entry.command !== "string" || !isAbsolute(entry.command))
        throw invalid(`MCP server ${name}: command must be an absolute path`);
      const args = entry.args ?? [];
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string"))
        throw invalid(`MCP server ${name}: args must be strings`);
      const env = pairs(entry.env, "env");
      return { name, command: entry.command, args, ...(env ? { env } : {}) };
    }
    let url: URL;
    try {
      url = new URL(entry.url);
    } catch {
      throw invalid(`MCP server ${name}: url is not a URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw invalid(`MCP server ${name}: url must be http or https`);
    const headers = pairs(entry.headers, "header");
    return { name, url: url.href, ...(headers ? { headers } : {}) };
  });
}

async function directories(list: string[] | null | undefined) {
  const roots: string[] = [];
  for (const path of list ?? []) {
    if (typeof path !== "string" || !isAbsolute(path))
      throw invalid("additionalDirectories entries must be absolute paths");
    let real: string;
    try {
      real = await realpath(path);
      if (!(await stat(real)).isDirectory()) throw Error();
    } catch {
      throw invalid(`Not an existing directory: ${path}`);
    }
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

function systemPrompt(value: unknown): SessionSetup["systemPrompt"] {
  if (value == null) return undefined;
  const prompt = value as { mode?: unknown; content?: unknown };
  if (prompt.mode !== "append" && prompt.mode !== "override")
    throw invalid(`Unsupported systemPrompt mode: ${String(prompt.mode)}`);
  if (!Array.isArray(prompt.content) || !prompt.content.length)
    throw invalid("systemPrompt content must not be empty");
  const texts = prompt.content.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string")
      throw invalid("systemPrompt accepts only text content");
    return block.text as string;
  });
  const text = texts.join("\n\n");
  if (text.length > 64_000) throw invalid("systemPrompt is too long");
  return { mode: prompt.mode, text };
}

/** Checks a `session/new` or `session/resume` request's setup fields. */
export async function sessionSetup(params: {
  mcpServers?: acp.McpServer[] | null;
  additionalDirectories?: string[] | null;
  systemPrompt?: unknown;
}): Promise<SessionSetup> {
  const parsed = {
    servers: servers(params.mcpServers),
    directories: await directories(params.additionalDirectories),
  };
  const prompt = systemPrompt(params.systemPrompt);
  return prompt ? { ...parsed, systemPrompt: prompt } : parsed;
}
