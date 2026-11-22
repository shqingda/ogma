import { it, expect } from "vitest";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runProcess } from "../packages/tools/src/index.ts";
it.skipIf(process.platform !== "darwin")(
  "sandbox reads/writes workspace files and denies a sibling directory",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ogma-sandbox-"));
    const workspace = join(root, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace);
    await writeFile(join(root, "outside.txt"), "secret-test");
    const script = resolve("packages/tools/src/sandbox-runner.mjs");
    try {
      const ok = await runProcess(
        process.execPath,
        [script, "printf allowed > inside.txt; cat inside.txt"],
        { cwd: workspace, signal: AbortSignal.timeout(10000) },
      );
      expect(ok.text).toContain("allowed");
      expect(ok.isError).toBe(false);
      expect(await readFile(join(workspace, "inside.txt"), "utf8")).toBe(
        "allowed",
      );
      const denied = await runProcess(
        process.execPath,
        [script, `cat '${join(root, "outside.txt")}'`],
        { cwd: workspace, signal: AbortSignal.timeout(10000) },
      );
      expect(denied.text).not.toContain("secret-test");
      expect(denied.isError).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);

it.skipIf(process.platform !== "darwin")(
  "configured sandbox paths open reads and writes, and credentials stay closed",
  async () => {
    const { mkdir, realpath } = await import("node:fs/promises");
    const { resolveSandboxPolicy } =
      await import("../packages/tools/src/sandbox-policy.ts");
    const { sandboxProcessEnv } =
      await import("../packages/tools/src/process.ts");
    const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-sandbox-")));
    const home = join(root, "home"),
      workspace = join(root, "workspace"),
      ogmaHome = join(home, ".ogma");
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "toolchain"));
    await mkdir(join(home, "cache"));
    await mkdir(ogmaHome);
    await mkdir(workspace);
    await writeFile(join(home, "toolchain", "tool.txt"), "toolchain-visible");
    await writeFile(join(home, ".ssh", "id_test"), "ssh-secret");
    await writeFile(join(ogmaHome, "auth.txt"), "ogma-secret");
    const script = resolve("packages/tools/src/sandbox-runner.mjs");
    const run = (command: string, env?: NodeJS.ProcessEnv) =>
      runProcess(
        process.execPath,
        [script, command],
        {
          cwd: workspace,
          signal: AbortSignal.timeout(10000),
        },
        { env },
      );
    try {
      // Without a policy the home directory stays closed.
      const closed = await run(`cat '${join(home, "toolchain", "tool.txt")}'`);
      expect(closed.text).not.toContain("toolchain-visible");
      expect(closed.isError).toBe(true);
      const policy = resolveSandboxPolicy(
        { allowRead: ["~/"], allowWrite: ["~/cache"] },
        { home, ogmaHome },
      );
      const env = sandboxProcessEnv(policy);
      const read = await run(
        `cat '${join(home, "toolchain", "tool.txt")}'`,
        env,
      );
      expect(read.text).toContain("toolchain-visible");
      expect(read.isError).toBe(false);
      const written = await run(
        `printf cached > '${join(home, "cache", "entry")}' && cat '${join(home, "cache", "entry")}'`,
        env,
      );
      expect(written.text).toContain("cached");
      expect(written.isError).toBe(false);
      const ssh = await run(`cat '${join(home, ".ssh", "id_test")}'`, env);
      expect(ssh.text).not.toContain("ssh-secret");
      expect(ssh.isError).toBe(true);
      const ogma = await run(`cat '${join(ogmaHome, "auth.txt")}'`, env);
      expect(ogma.text).not.toContain("ogma-secret");
      expect(ogma.isError).toBe(true);
      const outsideWrite = await run(
        `printf x > '${join(home, "toolchain", "new.txt")}'`,
        env,
      );
      expect(outsideWrite.isError).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.skipIf(process.platform !== "darwin")(
  "a data directory that contains the workspace does not close the workspace",
  async () => {
    const { mkdir } = await import("node:fs/promises");
    const { resolveSandboxPolicy } =
      await import("../packages/tools/src/sandbox-policy.ts");
    const { sandboxProcessEnv } =
      await import("../packages/tools/src/process.ts");
    // Not realpath'd on purpose: /var/folders resolves to /private/var/folders.
    const ogmaHome = await mkdtemp(join(tmpdir(), "ogma-sandbox-home-"));
    const workspace = join(ogmaHome, "workspace");
    await mkdir(workspace);
    const script = resolve("packages/tools/src/sandbox-runner.mjs");
    try {
      const result = await runProcess(
        process.execPath,
        [script, "printf kept > proof.txt && cat proof.txt"],
        { cwd: workspace, signal: AbortSignal.timeout(10000) },
        { env: sandboxProcessEnv(resolveSandboxPolicy({}, { ogmaHome })) },
      );
      expect(result.text).toContain("kept");
      expect(result.isError).toBe(false);
    } finally {
      await rm(ogmaHome, { recursive: true, force: true });
    }
  },
  20000,
);
