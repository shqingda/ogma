// `ogma mcp add|list|remove`: edit mcpServers in config.json without opening
// the file. Servers connect the next time Ogma or the shared host starts.
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  readConfigFile,
  section,
  updateConfigFile,
} from "../../runtime/src/config-file.ts";

const usage = `Usage: ogma mcp list [--home PATH]
       ogma mcp add NAME [--env KEY=VALUE]... [--force] [--home PATH] -- COMMAND [ARGS...]
       ogma mcp add NAME --url URL [--force] [--home PATH]
       ogma mcp remove NAME [--home PATH]

Servers are saved in config.json under mcpServers and connect the next time
Ogma (or the shared host) starts. A server runs with your permissions.`;

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function describe(server: unknown) {
  const value = server as {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
  };
  if (value?.url) return value.url;
  // Values in env may be secrets: show only the names.
  const env = Object.keys(value?.env ?? {});
  return [
    value?.command ?? "?",
    ...(value?.args ?? []),
    ...(env.length ? [`(env: ${env.join(", ")})`] : []),
  ].join(" ");
}

/** Runs one `ogma mcp` command and returns what to print. */
export async function mcpCommand(
  argv: string[],
  signal = AbortSignal.timeout(30_000),
) {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const command = split < 0 ? [] : argv.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      home: { type: "string" },
      url: { type: "string" },
      env: { type: "string", multiple: true },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const home = values.home ?? join(homedir(), ".ogma");
  const [action, name, ...extra] = positionals;
  if (values.help || !action || action === "help") return usage;
  if (action === "list") {
    const config = await readConfigFile(home, signal).catch(
      (
        error,
      ): {
        mcpServers?: unknown;
      } => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      },
    );
    const servers = Object.entries(
      (config.mcpServers ?? {}) as Record<string, unknown>,
    );
    return servers.length
      ? servers
          .map(([key, server]) => `${key} · ${describe(server)}`)
          .join("\n")
      : "No MCP servers configured. Add one with: ogma mcp add NAME -- COMMAND [ARGS...]";
  }
  if (action !== "add" && action !== "remove")
    throw Error(`Unknown mcp command: ${action}\n\n${usage}`);
  if (!name || !NAME.test(name))
    throw Error("Give a server name of letters, digits, - and _");
  if (extra.length)
    throw Error(
      `Unexpected argument: ${extra[0]}. Put the server command after --`,
    );
  if (action === "remove") {
    let found = false;
    const path = await updateConfigFile(home, signal, (config) => {
      const servers = section(config, "mcpServers");
      found = name in servers;
      delete servers[name];
    });
    if (!found) throw Error(`No MCP server named ${name} in ${path}`);
    return `Removed MCP server ${name} from ${path}. Restart Ogma or the shared host to disconnect it.`;
  }
  let server: Record<string, unknown>;
  if (values.url) {
    if (command.length || values.env)
      throw Error("Use either --url or a command after --, not both");
    const url = new URL(values.url);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw Error("MCP server URLs use http or https");
    server = { url: url.href };
  } else {
    if (!command.length || !command[0])
      throw Error("Give the server command after --, or use --url");
    const env: Record<string, string> = {};
    for (const pair of values.env ?? []) {
      const eq = pair.indexOf("=");
      if (eq < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.slice(0, eq)))
        throw Error(`--env takes KEY=VALUE: ${pair}`);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    server = {
      command: command[0],
      args: command.slice(1),
      ...(Object.keys(env).length ? { env } : {}),
    };
  }
  let replaced = false;
  const path = await updateConfigFile(home, signal, (config) => {
    const servers = section(config, "mcpServers");
    replaced = name in servers;
    if (replaced && !values.force)
      throw Error(
        `MCP server ${name} already exists; use --force to replace it`,
      );
    servers[name] = server;
  });
  return `${replaced ? "Replaced" : "Added"} MCP server ${name} in ${path}: ${describe(server)}\nRestart Ogma or the shared host to connect it. The server runs with your permissions.`;
}
