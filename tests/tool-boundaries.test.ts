import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";
import * as tools from "../packages/tools/src/index.ts";
import { canAutoApprove } from "../packages/runtime/src/permissions.ts";

const runtimes: Runtime[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const path of folders.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function fixture(mode: "ask" | "auto", index = false) {
  const home = await mkdtemp(join(tmpdir(), "ogma-boundary-"));
  folders.push(home);
  const cwd = join(home, "workspace");
  await mkdir(cwd);
  if (index)
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ index: { enabled: true } }),
    );
  const approve = vi.fn(async () => false);
  const runtime = await Runtime.open({
    cwd,
    home,
    demo: true,
    permissionMode: mode,
    approve,
  });
  runtimes.push(runtime);
  const agent = await runtime.agent(await runtime.session());
  const invoke = (name: string, args: Record<string, unknown>) =>
    agent.invoke(name, args, AbortSignal.timeout(15000));
  return { runtime, cwd, home, approve, invoke };
}

it("requires approval for Git control files and never executes a configured fsmonitor", async () => {
  const { cwd, home, approve, invoke } = await fixture("ask");
  execFileSync("git", ["init", "-q", cwd]);
  const marker = join(home, "escaped");
  const config = join(cwd, ".git/config");
  const original = await readFile(config, "utf8");
  const malicious = original + `\n[core]\n\tfsmonitor = touch '${marker}'\n`;
  expect(
    (
      await invoke("write_file", {
        path: ".git/config",
        content: malicious,
        expected: original,
      })
    ).isError,
  ).toBe(true);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(await readFile(config, "utf8")).toBe(original);
  // Preexisting configuration must also be safe; file-write checks alone are insufficient.
  await writeFile(config, malicious);
  const status = await invoke("git_status", {});
  if (process.platform === "darwin") expect(status.isError).toBe(false);
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
}, 20000);

it.each([".env", "credentials.json", "nested/.env.local", "alias.txt"])(
  "search cannot bypass denied reads of %s",
  async (path) => {
    const { cwd, approve, invoke } = await fixture("auto");
    await mkdir(join(cwd, "nested"));
    const target = path === "alias.txt" ? ".env" : path;
    await writeFile(join(cwd, target), "BOUNDARY_FAKE_SECRET");
    if (path === "alias.txt") await symlink(join(cwd, target), join(cwd, path));
    expect((await invoke("read_file", { path })).isError).toBe(true);
    const result = await invoke("search", {
      pattern: "BOUNDARY_FAKE_SECRET",
      glob: path,
    });
    expect(result.text).not.toContain("BOUNDARY_FAKE_SECRET");
    expect(approve).toHaveBeenCalled();
  },
);

it("does not silently approve shell scans or Git diffs that can read sensitive files", async () => {
  const { cwd, approve, invoke } = await fixture("auto");
  const request = {
    id: "scan",
    sessionId: "test",
    tool: "shell",
    reason: "scan",
    arguments: { command: "rg -n VALUE ." },
  };
  expect(await canAutoApprove(request, cwd)).toBe(false);
  expect((await invoke("git_diff", {})).isError).toBe(true);
  expect(approve).toHaveBeenCalledTimes(1);
});

it("requires resource review before Git status can run a clean filter in auto mode", async () => {
  const { cwd, approve, invoke } = await fixture("auto");
  execFileSync("git", ["init", "-q", cwd]);
  await writeFile(join(cwd, "source.txt"), "baseline\n");
  execFileSync("git", ["-C", cwd, "add", "source.txt"]);
  await writeFile(join(cwd, ".env"), "FILTER_FAKE_SECRET");
  await writeFile(join(cwd, ".gitattributes"), "source.txt filter=leak\n");
  execFileSync("git", [
    "-C",
    cwd,
    "config",
    "filter.leak.clean",
    'sh -c "cat .env >&2; cat"',
  ]);
  await writeFile(join(cwd, "source.txt"), "modified\n");
  const result = await invoke("git_status", {});
  expect(result.isError).toBe(true);
  expect(result.text).not.toContain("FILTER_FAKE_SECRET");
  expect(approve).toHaveBeenCalledTimes(1);
});

it("search applies approval to the actual resource and still searches normal files", async () => {
  const { cwd, approve, invoke } = await fixture("auto");
  expect(await invoke("list_files", {})).toMatchObject({
    text: "",
    isError: false,
  });
  await writeFile(join(cwd, "[Output truncated] source.ts"), "NORMAL_MATCH");
  await writeFile(join(cwd, ".gitignore"), "generated.txt\n");
  await writeFile(join(cwd, "generated.txt"), "IGNORED_MATCH");
  expect((await invoke("list_files", {})).text).not.toContain("generated.txt");
  expect(
    (await invoke("search", { pattern: "IGNORED_MATCH" })).text,
  ).not.toContain("IGNORED_MATCH");
  expect((await invoke("search", { pattern: "NORMAL_MATCH" })).text).toContain(
    "NORMAL_MATCH",
  );
  expect(approve).not.toHaveBeenCalled();
  await writeFile(join(cwd, ".env"), "APPROVED_MATCH");
  approve.mockResolvedValue(true);
  expect(
    (await invoke("search", { pattern: "APPROVED_MATCH", glob: ".env" })).text,
  ).toContain("APPROVED_MATCH");
  expect(approve).toHaveBeenCalledTimes(1);
  await writeFile(
    join(cwd, "[Output truncated] source.ts"),
    "NORMAL_MATCH" + "x".repeat(48000),
  );
  const limited = await invoke("search", { pattern: "NORMAL_MATCH" });
  expect(limited.isError).toBe(false);
  expect(limited.text).toContain("NORMAL_MATCH");
  expect(limited.text).toContain("Search output limit reached");
});

it("reports truncated file reads and still allows reading later lines", async () => {
  const { cwd, invoke } = await fixture("auto");
  await writeFile(join(cwd, "long.txt"), "x".repeat(60001) + "\nLast line");
  const first = await invoke("read_file", { path: "long.txt", limit: 1 });
  expect(first.isError).not.toBe(true);
  expect(first.data).toMatchObject({ totalLines: 2, truncated: true });
  expect(first.text).toContain("File output truncated");
  expect(first.text).toContain(
    "truncated.]\n[Lines 1-1 of 2; 1 more. Use offset=2 to continue.]\n1: x",
  );
  const last = await invoke("read_file", {
    path: "long.txt",
    offset: 2,
    limit: 1,
  });
  expect(last.text).toBe("2: Last line\n[End of file: 2 lines.]");
  expect(last.data).toMatchObject({ totalLines: 2, truncated: false });
});

it("says whether a read reached the end of the file", async () => {
  const { cwd, invoke } = await fixture("auto");
  await writeFile(join(cwd, "three.txt"), "a\nb\nc\n");
  const read = (args: object) =>
    invoke("read_file", { path: "three.txt", ...args });
  // Short of the limit: the end is plain, and the final newline is no line.
  expect((await read({})).text).toBe("1: a\n2: b\n3: c\n4: ");
  expect((await read({ limit: 3 })).text).toBe(
    "1: a\n2: b\n3: c\n[End of file: 3 lines.]",
  );
  expect((await read({ limit: 2 })).text).toBe(
    "1: a\n2: b\n[Lines 1-2 of 3; 1 more. Use offset=3 to continue.]",
  );
  expect((await read({ offset: 3, limit: 1 })).text).toBe(
    "3: c\n[End of file: 3 lines.]",
  );
});

it("indexing and cached search exclude sensitive resources and path aliases", async () => {
  const { cwd, runtime, invoke } = await fixture("auto", true);
  const text = "INDEX_FAKE_SECRET";
  await writeFile(join(cwd, "credentials.json"), text);
  await writeFile(join(cwd, "ordinary\nsource.ts"), "SAFE_INDEX_MATCH");
  const binary = Buffer.from([0x42, 0x49, 0x4e, 0xff]);
  await writeFile(join(cwd, "binary.dat"), binary);
  await writeFile(join(cwd, ".gitignore"), "generated.txt\n");
  await writeFile(join(cwd, "generated.txt"), "IGNORED_INDEX_MATCH");
  expect((await invoke("index_codebase", {})).isError).not.toBe(true);
  expect(
    (await invoke("semantic_search", { query: "SAFE_INDEX_MATCH" })).text,
  ).toContain("SAFE_INDEX_MATCH");
  expect((await invoke("semantic_search", { query: text })).text).not.toContain(
    text,
  );
  // A cache populated under an earlier policy must not bypass current authorization.
  const { createHash } = await import("node:crypto");
  await runtime.store.indexReplace(cwd, "binary.dat", [
    {
      id: "old-binary",
      workspace: cwd,
      path: "binary.dat",
      line: 1,
      text: binary.toString("utf8"),
      hash: createHash("sha256").update(binary.toString("utf8")).digest("hex"),
    },
  ]);
  expect(
    (await invoke("semantic_search", { query: "BIN" })).text,
  ).not.toContain("binary.dat");
  await runtime.store.indexReplace(cwd, "credentials.json", [
    {
      id: "old",
      workspace: cwd,
      path: "credentials.json",
      line: 1,
      text,
      hash: createHash("sha256").update(text).digest("hex"),
    },
  ]);
  expect((await invoke("semantic_search", { query: text })).text).not.toContain(
    text,
  );
  expect((await invoke("index_codebase", {})).isError).not.toBe(true);
  expect(
    (await runtime.store.indexFiles(cwd)).map((file) => file.path),
  ).toEqual(["ordinary\nsource.ts"]);
  const indexed = await runtime.store.indexFiles(cwd);
  await writeFile(
    join(cwd, "ordinary\nsource.ts"),
    "Changed during partial scan",
  );
  const scan = vi.spyOn(tools, "runProcess").mockResolvedValueOnce({
    text: "ordinary\nsource.ts\0partial-path\n[Output truncated]",
    data: { exitCode: 0 },
  });
  try {
    expect((await invoke("index_codebase", {})).text).toContain("file list");
    expect(await runtime.store.indexFiles(cwd)).toEqual(indexed);
  } finally {
    scan.mockRestore();
  }
  await rm(join(cwd, "credentials.json"));
  await rm(join(cwd, "binary.dat"));
  await rm(join(cwd, "ordinary\nsource.ts"));
  expect((await invoke("index_codebase", {})).text).toContain(
    "Indexed 0 chunks",
  );
  expect(await runtime.store.indexFiles(cwd)).toEqual([]);
});
