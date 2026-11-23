import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Market } from "../packages/runtime/src/market.ts";
import { marketCommand } from "../packages/tui/src/resources.ts";

let root: string;
let home: string;
let repo: string;
const signal = () => AbortSignal.timeout(30_000);
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ogma-market-"));
  home = join(root, "home");
  repo = join(root, "repo");
  await mkdir(home);
  await mkdir(join(repo, "skills", "notes"), { recursive: true });
  gitIn(repo, "init", "--quiet");
  await writeFile(join(repo, "skills", "notes", "SKILL.md"), "# Notes v1\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "--quiet", "-m", "v1");
  gitIn(repo, "tag", "v1");
  await writeFile(join(repo, "skills", "notes", "SKILL.md"), "# Notes v2\n");
  gitIn(repo, "commit", "--quiet", "-am", "v2");
  gitIn(repo, "tag", "v2");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function writeIndex(ref: string, version: string) {
  await writeFile(
    join(root, "index.json"),
    JSON.stringify({
      plugins: [
        {
          name: "notes",
          kind: "skill",
          description: "Meeting notes",
          version,
          source: { git: repo, ref, path: "skills/notes" },
        },
        {
          name: "files",
          kind: "mcp",
          description: "Filesystem server",
          version: "1.0.0",
          server: { command: "npx", args: ["-y", "server-files@1.0.0"] },
        },
        { name: "broken", kind: "skill" },
      ],
    }),
  );
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      ...JSON.parse(
        await readFile(join(home, "config.json"), "utf8").catch(() => "{}"),
      ),
      market: { indexes: [join(root, "index.json")] },
    }),
  );
}

const config = async () =>
  JSON.parse(await readFile(join(home, "config.json"), "utf8"));

it("installs a skill at the pinned tag, upgrades it, and removes it", async () => {
  await writeIndex("v1", "1.0.0");
  const market = new Market(home, signal);
  const run = (text: string) =>
    marketCommand(text, (request) => market.request(request));

  const found = await run("notes");
  expect(found).toContain("notes · skill 1.0.0 · Meeting notes");
  expect(found).toContain("skipped invalid entries broken");
  await expect(run("install notes")).rejects.toThrow("--trusted");

  expect(await run("install notes --trusted")).toContain(
    "Installed skill notes 1.0.0",
  );
  const v1 = join(home, "market", "skills", "notes@1.0.0", "skills", "notes");
  expect(await readFile(join(v1, "SKILL.md"), "utf8")).toBe("# Notes v1\n");
  expect((await config()).resources.skills).toEqual([
    { path: v1, trusted: true },
  ]);
  expect(await run("list")).toContain("notes · skill 1.0.0");

  await writeIndex("v2", "2.0.0");
  await run("install notes --trusted");
  const v2 = join(home, "market", "skills", "notes@2.0.0", "skills", "notes");
  expect(await readFile(join(v2, "SKILL.md"), "utf8")).toBe("# Notes v2\n");
  expect((await config()).resources.skills).toEqual([
    { path: v2, trusted: true },
  ]);
  await expect(
    stat(join(home, "market", "skills", "notes@1.0.0")),
  ).rejects.toThrow();
  expect(await run("notes")).toContain("installed 2.0.0");

  expect(await run("remove notes")).toContain("Removed skill notes");
  expect((await config()).resources.skills).toEqual([]);
  await expect(
    stat(join(home, "market", "skills", "notes@2.0.0")),
  ).rejects.toThrow();
  expect((await config()).market.indexes).toHaveLength(1);
});

it("writes MCP servers to mcpServers and keeps other configuration", async () => {
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      mcpServers: { kept: { url: "https://example.invalid/mcp" } },
    }),
  );
  await writeIndex("v1", "1.0.0");
  const market = new Market(home, signal);
  const result = await market.request({
    action: "install",
    name: "files",
    trusted: true,
  });
  expect(result.text).toContain("Restart the host");
  expect((await config()).mcpServers).toEqual({
    kept: { url: "https://example.invalid/mcp" },
    files: { command: "npx", args: ["-y", "server-files@1.0.0"] },
  });
  await market.request({ action: "remove", name: "files" });
  expect((await config()).mcpServers).toEqual({
    kept: { url: "https://example.invalid/mcp" },
  });
});

it("rejects a bad ref and a path outside the repository without leaving files", async () => {
  await writeIndex("missing-tag", "1.0.0");
  const market = new Market(home, signal);
  await expect(
    market.request({ action: "install", name: "notes", trusted: true }),
  ).rejects.toThrow(/git checkout failed/);
  await expect(
    stat(join(home, "market", "skills", "notes@1.0.0.partial")),
  ).rejects.toThrow();
  await expect(
    stat(join(home, "market", "skills", "notes@1.0.0")),
  ).rejects.toThrow();
  const index = JSON.parse(await readFile(join(root, "index.json"), "utf8"));
  index.plugins[0].source = { git: repo, ref: "v1", path: "../.." };
  await writeFile(join(root, "index.json"), JSON.stringify(index));
  await expect(
    market.request({ action: "install", name: "notes", trusted: true }),
  ).rejects.toThrow("leaves the repository");
  await expect(
    stat(join(home, "market", "skills", "notes@1.0.0.partial")),
  ).rejects.toThrow();
  expect((await config()).resources).toBeUndefined();
});

it("reads https indexes through the given fetch and refuses http", async () => {
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      market: {
        indexes: [
          "https://index.example.invalid/a.json",
          "http://plain.example.invalid/b.json",
        ],
      },
    }),
  );
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    expect(String(url)).toBe("https://index.example.invalid/a.json");
    return new Response(
      JSON.stringify({
        plugins: [
          {
            name: "remote",
            kind: "mcp",
            version: "1",
            server: { url: "https://mcp.example.invalid/" },
          },
        ],
      }),
    );
  }) as unknown as typeof fetch;
  const { text } = await new Market(home, signal, fetcher).request({
    action: "search",
    query: "",
  });
  expect(text).toContain("remote · mcp 1");
  expect(text).toContain("must use https");
  expect(fetcher).toHaveBeenCalledOnce();
});

it("explains how to add an index when none is configured, with an example that installs as written", async () => {
  await writeFile(join(home, "config.json"), "{}");
  const market = new Market(home, signal);
  const guide = await marketCommand("", (request) => market.request(request));
  expect(guide).toContain(join(home, "config.json"));
  expect(guide).toContain("/market install NAME --trusted");
  const example = /\{ "plugins": .*\}$/m.exec(guide)![0].trim();
  await writeFile(join(root, "example.json"), example);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ market: { indexes: [join(root, "example.json")] } }),
  );
  const found = await marketCommand("", (request) => market.request(request));
  expect(found).toContain("review-notes · skill 1.0.0");
  expect(found).toContain("docs-server · mcp 1.0.0");
  expect(found).not.toContain("skipped invalid entries");
});
