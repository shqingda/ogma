import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteStore } from "../packages/storage/src/index.ts";
import { Runtime } from "../packages/runtime/src/index.ts";
import {
  inspectWorkspaceResources,
  readModelRoleSettings,
  writeModelRoleSettings,
} from "../packages/runtime/src/control-surface.ts";

const temps: string[] = [];
async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length) {
    await rm(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Runtime shared store & session reclamation", () => {
  it("shares one SQLiteStore across workspaces and releases idle sessions", async () => {
    const root = await tempDir("ogma-lifecycle-");
    const home = join(root, "home");
    const cwdA = join(root, "proj-a");
    const cwdB = join(root, "proj-b");
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(cwdA, { recursive: true }),
      mkdir(cwdB, { recursive: true }),
    ]);

    const sharedStore = await SQLiteStore.open(join(home, "sessions.sqlite"));
    const rtA = await Runtime.open(
      { home, cwd: cwdA, demo: true, sharedStore: true, approve: async () => true },
      sharedStore,
    );
    const rtB = await Runtime.open(
      { home, cwd: cwdB, demo: true, sharedStore: true, approve: async () => true },
      sharedStore,
    );

    try {
      expect(rtA.store).toBe(sharedStore);
      expect(rtB.store).toBe(sharedStore);
      expect(rtA.isIdle()).toBe(true);
      expect(rtB.isIdle()).toBe(true);

      const sessA = await rtA.session();
      const sessB = await rtB.session();
      await rtA.agent(sessA);
      await rtB.agent(sessB);
      expect(rtA.isIdle()).toBe(false);
      expect(rtB.isIdle()).toBe(false);

      // Releasing an idle session frees its in-memory Agent and makes runtime idle.
      expect(rtB.releaseSession(sessB.id)).toBe(true);
      expect(rtB.isIdle()).toBe(true);

      // Closing rtB must NOT close the borrowed sharedStore.
      await rtB.close();
      expect((await rtA.store.session(sessA.id))?.id).toBe(sessA.id);
      expect((await rtA.store.session(sessB.id))?.id).toBe(sessB.id);

      expect(rtA.releaseSession(sessA.id)).toBe(true);
      expect(rtA.isIdle()).toBe(true);
    } finally {
      await rtA.close();
      await sharedStore.close();
    }
  });

  it("unifies control-surface resource inspection (sanitized MCP env) and model role settings", async () => {
    const root = await tempDir("ogma-ctrl-");
    const home = join(root, "home");
    const cwd = join(root, "proj");
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(cwd, { recursive: true }),
    ]);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        mcpServers: {
          secretServer: {
            command: "npx",
            args: ["-y", "demo-mcp"],
            env: { API_TOKEN: "super-secret-value" },
          },
        },
      }),
    );

    const rt = await Runtime.open({
      home,
      cwd,
      demo: true,
      approve: async () => true,
    });
    try {
      const resources = await inspectWorkspaceResources(rt, { home, cwd });
      expect(resources.mcpServers).toEqual([
        { name: "secretServer", command: "npx", args: ["-y", "demo-mcp"] },
      ]);
      expect(JSON.stringify(resources)).not.toContain("super-secret-value");

      const updated = await writeModelRoleSettings(
        home,
        { lightModel: "openai/gpt-5-mini", subagentModel: "xai/grok-4.7" },
        [rt],
        AbortSignal.timeout(5000),
      );
      expect(updated.lightModel).toBe("openai/gpt-5-mini");
      expect(updated.subagentModel).toBe("xai/grok-4.7");
      expect(rt.lightModel).toBe("openai/gpt-5-mini");
      expect(rt.subagentModel).toBe("xai/grok-4.7");

      const reloaded = await readModelRoleSettings(home);
      expect(reloaded).toEqual(updated);
    } finally {
      await rt.close();
    }
  });
});
