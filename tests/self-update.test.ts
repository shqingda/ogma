import { describe, it, expect } from "vitest";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  symlink,
  writeFile,
  rm,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import metadata from "../package.json" with { type: "json" };
import {
  checkUpdate,
  installerUrl,
  previousReleasePath,
  selfUpdate,
  updatePlan,
} from "../packages/cli/src/self-update.ts";

describe("self update", () => {
  it("refuses source checkouts", async () => {
    await expect(updatePlan({})).rejects.toThrow(/install\.sh/);
  });

  it("returns the retained executable and refuses a launcher outside its release", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hk-previous-")));
    const env = { HIKARO_INSTALL_ROOT: root };
    const older = join(root, "releases", "1.0");
    const newer = join(root, "releases", "2.0");
    const launcher = join(older, "bin", "hikaro");
    try {
      await mkdir(join(older, "bin"), { recursive: true });
      await mkdir(newer);
      await symlink(newer, join(root, "current"));
      await symlink(older, join(root, "previous"));
      await writeFile(launcher, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      expect(await previousReleasePath(env)).toBe(launcher);
      await rm(launcher);
      await symlink(process.execPath, launcher);
      await expect(previousReleasePath(env)).rejects.toThrow(
        "Invalid previous release launcher",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a truncated download before executing any installer commands", async () => {
    const root = await mkdtemp(join(tmpdir(), "hk-update-"));
    const script = 'touch "$HIKARO_INSTALL_DIR/ran"\n';
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        "Content-Length": Buffer.byteLength(script) + 1,
        Connection: "close",
      });
      response.end(script);
    });
    try {
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No test port");
      await writeFile(
        join(root, "install.json"),
        JSON.stringify({ binDir: root }),
      );
      await expect(
        selfUpdate({
          ...process.env,
          TMPDIR: root,
          NO_PROXY: "*",
          HIKARO_INSTALL_ROOT: root,
          HIKARO_DOWNLOAD_BASE: `http://127.0.0.1:${address.port}`,
        }),
      ).rejects.toThrow(/exit 18/);
      expect(await readdir(root)).toEqual(["install.json"]);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the recorded install directories and checks a local mirror without its installer", async () => {
    const root = await mkdtemp(join(tmpdir(), "hk-update-"));
    try {
      await writeFile(
        join(root, "install.json"),
        JSON.stringify({ binDir: "/custom/bin", base: "" }),
      );
      const plan = await updatePlan({ HIKARO_INSTALL_ROOT: root });
      expect(plan.url).toBe(installerUrl);
      expect(plan.env).toMatchObject({
        HIKARO_INSTALL_DIR: root,
        HIKARO_BIN_DIR: "/custom/bin",
      });
      const base = pathToFileURL(root).href;
      await writeFile(
        join(root, "install.json"),
        JSON.stringify({ binDir: "/b", base }),
      );
      const env = { HIKARO_INSTALL_ROOT: root };
      const mirrored = await updatePlan(env);
      expect(mirrored.url).toBe(`${base}/install.sh`);
      expect(mirrored.env.HIKARO_DOWNLOAD_BASE).toBe(base);
      const manifest = join(root, "latest-darwin-arm64.txt");
      const version = "0.1.0";
      const release = `${version} ${"a".repeat(64)} hikaro-${version}-darwin-arm64.tar.gz\n`;
      await writeFile(manifest, release);
      expect(await checkUpdate(env)).toBe(
        `Installed: ${metadata.version}\nRelease at source: ${version}`,
      );
      await writeFile(manifest, release.replace("arm64", "x64"));
      await expect(checkUpdate(env)).rejects.toThrow(/Invalid.*manifest/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
