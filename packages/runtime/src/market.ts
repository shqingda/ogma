// Plugin market for skills and MCP servers. There is no Ogma server: a market
// is any JSON index the user lists in config.json under market.indexes, read
// from an https URL or a local file. Skills are cloned from git at the commit
// or tag the index pins and registered in place like /resources install;
// MCP servers are written to mcpServers and load at the next host start.
// Nothing installs without an explicit --trusted command.
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import * as z from "zod";
import { replaceTextFile } from "../../tools/src/secure-files.ts";
import { readResourceConfigText } from "./resources.ts";

const name = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, "Names use letters, digits, - and _");
const mcpServer = z.union([
  z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ url: z.url() }),
]);
const entry = z.discriminatedUnion("kind", [
  z.object({
    name,
    kind: z.literal("skill"),
    description: z.string().max(500).default(""),
    version: z.string().min(1).max(64),
    source: z.object({
      git: z.string().min(1).max(2048),
      // A tag or a full commit: the version that is installed.
      ref: z.string().regex(/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,127}$/),
      path: z.string().max(512).optional(),
    }),
  }),
  z.object({
    name,
    kind: z.literal("mcp"),
    description: z.string().max(500).default(""),
    version: z.string().min(1).max(64),
    server: mcpServer,
  }),
]);
export type MarketEntry = z.infer<typeof entry>;
const index = z.object({ plugins: z.array(z.unknown()).max(5000) });
const installed = z.record(
  z.string(),
  z.object({
    kind: z.enum(["skill", "mcp"]),
    version: z.string(),
    index: z.string(),
    path: z.string().optional(),
  }),
);
const request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("search"), query: z.string().max(200) }),
  z.object({
    action: z.literal("install"),
    name,
    trusted: z.literal(true),
  }),
  z.object({ action: z.literal("remove"), name }),
  z.object({ action: z.literal("list") }),
]);
export type MarketRequest = z.input<typeof request>;

const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const object = z.record(z.string(), z.unknown());

function configIndexes(config: unknown) {
  const market = object.safeParse(object.parse(config).market ?? {});
  if (!market.success) return [];
  return z
    .array(z.string().min(1).max(2048))
    .max(20)
    .catch([])
    .parse(market.data.indexes ?? []);
}

async function readIndex(
  location: string,
  home: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
) {
  let text: string;
  if (/^https?:\/\//.test(location)) {
    if (location.startsWith("http://"))
      throw Error(`Market index must use https: ${location}`);
    const response = await fetcher(location, { signal });
    if (!response.ok)
      throw Error(`Market index ${location}: HTTP ${response.status}`);
    text = await response.text();
  } else {
    const path = resolve(
      home,
      location.startsWith("~/") ? join(homedir(), location.slice(2)) : location,
    );
    if ((await stat(path)).size > MAX_INDEX_BYTES)
      throw Error(`Market index exceeds 4 MiB: ${location}`);
    text = await readFile(path, { encoding: "utf8", signal });
  }
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES)
    throw Error(`Market index exceeds 4 MiB: ${location}`);
  const plugins: MarketEntry[] = [];
  const problems: string[] = [];
  for (const raw of index.parse(JSON.parse(text)).plugins) {
    const parsed = entry.safeParse(raw);
    if (parsed.success) plugins.push(parsed.data);
    else problems.push(String((raw as { name?: unknown })?.name ?? "?"));
  }
  return { plugins, problems };
}

/** Shown while config.json lists no index: Ogma has no central market to fall back on. */
export function setupGuide(home: string) {
  const skill = {
    name: "review-notes",
    kind: "skill",
    version: "1.0.0",
    description: "What this skill does",
    source: {
      git: "https://github.com/OWNER/REPO.git",
      ref: "v1.0.0",
      path: "skills/review-notes",
    },
  };
  const mcp = {
    name: "docs-server",
    kind: "mcp",
    version: "1.0.0",
    description: "What this server does",
    server: { command: "npx", args: ["-y", "PACKAGE@1.0.0"] },
  };
  return [
    "No market index is configured. Ogma has no central market: an index is a JSON file that you choose to trust.",
    "",
    `1. List one or more indexes in ${join(home, "config.json")} (https URL or local path):`,
    '   { "market": { "indexes": ["https://example.com/ogma/index.json", "~/ogma-index.json"] } }',
    "2. An index lists skills (pinned to a git tag or commit) and MCP servers:",
    `   { "plugins": [${JSON.stringify(skill)}, ${JSON.stringify(mcp)}] }`,
    "3. Search with /market QUERY, then install with /market install NAME --trusted.",
    "",
    "Ogma reads config.json again on every /market command. Read a plugin's source before you install it: it runs with your permissions.",
  ].join("\n");
}

function git(args: string[], cwd: string, signal: AbortSignal) {
  return new Promise<void>((done, fail) =>
    execFile(
      "git",
      args,
      {
        cwd,
        signal,
        timeout: 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, _stdout, stderr) =>
        error
          ? fail(
              Error(
                `git ${args.find((arg) => /^[a-z]+$/.test(arg))} failed: ${stderr.trim() || error}`,
              ),
            )
          : done(),
    ),
  );
}

export class Market {
  constructor(
    private readonly home: string,
    private readonly signal: () => AbortSignal,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private get root() {
    return join(this.home, "market");
  }

  private async config() {
    return JSON.parse(
      await readResourceConfigText(this.home, this.signal()),
    ) as unknown;
  }

  private async installed() {
    try {
      return installed.parse(
        JSON.parse(await readFile(join(this.root, "installed.json"), "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  private async saveInstalled(
    change: (state: z.infer<typeof installed>) => void,
  ) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await replaceTextFile(
      join(await realpath(this.root), "installed.json"),
      this.signal(),
      (text) => {
        const state = installed.parse(JSON.parse(text ?? "{}"));
        change(state);
        return JSON.stringify(state, null, 2) + "\n";
      },
    );
  }

  /** Every listed index, in order. A failed index is reported, not fatal. */
  async entries() {
    const indexes = configIndexes(await this.config());
    const found: Array<MarketEntry & { index: string }> = [];
    const problems: string[] = [];
    for (const location of indexes)
      try {
        const result = await readIndex(
          location,
          this.home,
          this.signal(),
          this.fetcher,
        );
        for (const plugin of result.plugins)
          found.push({ ...plugin, index: location });
        if (result.problems.length)
          problems.push(
            `${location}: skipped invalid entries ${result.problems.slice(0, 5).join(", ")}`,
          );
      } catch (error) {
        problems.push(`${location}: ${(error as Error).message}`);
      }
    return { indexes, entries: found, problems };
  }

  async request(input: MarketRequest) {
    const command = request.parse(input);
    if (command.action === "list") return this.list();
    if (command.action === "search") return this.search(command.query);
    if (command.action === "install") return this.install(command.name);
    return this.remove(command.name);
  }

  private async list() {
    const state = await this.installed();
    const names = Object.keys(state).sort();
    return {
      text: names.length
        ? names
            .map((key) => {
              const item = state[key]!;
              return `${key} · ${item.kind} ${item.version} · ${item.index}`;
            })
            .join("\n")
        : "No market plugins installed.",
    };
  }

  private async search(query: string) {
    const { indexes, entries, problems } = await this.entries();
    if (!indexes.length) return { text: setupGuide(this.home) };
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const state = await this.installed();
    const matches = entries.filter((item) =>
      words.every((word) =>
        `${item.name} ${item.kind} ${item.description}`
          .toLowerCase()
          .includes(word),
      ),
    );
    const lines = matches
      .slice(0, 50)
      .map(
        (item) =>
          `${item.name} · ${item.kind} ${item.version}${state[item.name] ? ` · installed ${state[item.name]!.version}` : ""}${item.description ? ` · ${item.description}` : ""}`,
      );
    return {
      text: [
        lines.length ? lines.join("\n") : "No matching market plugins.",
        ...(matches.length > 50 ? [`${matches.length - 50} more`] : []),
        ...problems.map((problem) => `Index problem: ${problem}`),
        "",
        "/market install NAME --trusted · /market remove NAME · /market list",
      ].join("\n"),
    };
  }

  private async find(name: string) {
    const { entries, problems } = await this.entries();
    const item = entries.find((candidate) => candidate.name === name);
    if (!item)
      throw Error(
        `No market plugin named ${name}.${problems.length ? ` Index problems: ${problems.join("; ")}` : ""}`,
      );
    return item;
  }

  private async install(name: string) {
    const item = await this.find(name);
    const signal = this.signal();
    if (item.kind === "mcp") {
      await this.writeConfig((config) => {
        const servers = object.parse(config.mcpServers ?? {});
        servers[item.name] = item.server;
        config.mcpServers = servers;
      });
      await this.saveInstalled((state) => {
        state[item.name] = {
          kind: "mcp",
          version: item.version,
          index: item.index,
        };
      });
      return {
        text: `Installed MCP server ${item.name} ${item.version} into mcpServers. Restart the host to connect it. MCP servers may access external systems.`,
        restartRequired: true,
      };
    }
    const skills = join(this.root, "skills");
    await mkdir(skills, { recursive: true, mode: 0o700 });
    const target = join(skills, `${item.name}@${item.version}`);
    const staging = `${target}.partial`;
    await rm(staging, { recursive: true, force: true });
    try {
      // A dropped connection fails a clone midway; try again twice.
      for (let attempt = 1; ; attempt++) {
        try {
          await git(
            [
              "-c",
              "protocol.ext.allow=never",
              "clone",
              "--quiet",
              "--no-checkout",
              "--",
              item.source.git,
              staging,
            ],
            skills,
            signal,
          );
          break;
        } catch (error) {
          await rm(staging, { recursive: true, force: true });
          if (attempt >= 3 || signal.aborted) throw error;
        }
      }
      await git(
        [
          "-c",
          "advice.detachedHead=false",
          "checkout",
          "--quiet",
          item.source.ref,
        ],
        staging,
        signal,
      );
      const dir = resolve(staging, item.source.path ?? ".");
      const inside = relative(staging, dir);
      if (inside.startsWith("..") || isAbsolute(inside))
        throw Error(`Skill path leaves the repository: ${item.source.path}`);
      await stat(join(dir, "SKILL.md")).catch(() => {
        throw Error(`No SKILL.md in ${item.name} at ${item.source.ref}`);
      });
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
    const skillDir = resolve(target, item.source.path ?? ".");
    const previous = (await this.installed())[item.name];
    await this.writeConfig((config) => {
      const resources = object.parse(config.resources ?? {});
      const list = z
        .array(object)
        .parse(resources.skills ?? [])
        .filter(
          (skill) =>
            !previous?.path || resolve(String(skill.path)) !== previous.path,
        );
      if (!list.some((skill) => resolve(String(skill.path)) === skillDir))
        list.push({ path: skillDir, trusted: true });
      resources.skills = list;
      config.resources = resources;
    });
    await this.saveInstalled((state) => {
      state[item.name] = {
        kind: "skill",
        version: item.version,
        index: item.index,
        path: skillDir,
      };
    });
    if (previous?.kind === "skill" && previous.version !== item.version)
      await rm(join(skills, `${item.name}@${previous.version}`), {
        recursive: true,
        force: true,
      });
    return {
      text: `Installed skill ${item.name} ${item.version} (${item.source.ref}) at ${skillDir}. Use /resources reload to load it.`,
      restartRequired: false,
    };
  }

  private async remove(name: string) {
    const state = await this.installed();
    const item = state[name];
    if (!item) throw Error(`${name} was not installed from the market`);
    await this.writeConfig((config) => {
      if (item.kind === "mcp") {
        const servers = object.parse(config.mcpServers ?? {});
        delete servers[name];
        config.mcpServers = servers;
      } else {
        const resources = object.parse(config.resources ?? {});
        resources.skills = z
          .array(object)
          .parse(resources.skills ?? [])
          .filter((skill) => resolve(String(skill.path)) !== item.path);
        config.resources = resources;
      }
    });
    await this.saveInstalled((next) => {
      delete next[name];
    });
    if (item.kind === "skill") {
      const skills = join(this.root, "skills");
      await rm(join(skills, `${name}@${item.version}`), {
        recursive: true,
        force: true,
      });
    }
    return {
      text:
        item.kind === "mcp"
          ? `Removed MCP server ${name}. Restart the host to disconnect it.`
          : `Removed skill ${name}. Use /resources reload to unload it.`,
      restartRequired: item.kind === "mcp",
    };
  }

  private async writeConfig(change: (config: Record<string, unknown>) => void) {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await replaceTextFile(
      join(await realpath(this.home), "config.json"),
      this.signal(),
      (text) => {
        if (text !== undefined && Buffer.byteLength(text) > 262144)
          throw Error("Configuration exceeds 256 KiB");
        const config = object.parse(JSON.parse(text ?? "{}"));
        change(config);
        return JSON.stringify(config, null, 2) + "\n";
      },
    );
  }
}
