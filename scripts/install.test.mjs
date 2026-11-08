// Exercise the shipped installer with a file:// mirror and disposable commands.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launcher } from "./package-cli.mjs";

test(
  "upgrades the launcher and keeps the preceding release on a repeat update",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
  },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "hikaro-install-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const stage = join(home, "package");
    const app = join(stage, "app/node_modules/hikaro/dist");
    for (const dir of [app, join(stage, "bin"), join(stage, "runtime/bin")])
      await mkdir(dir, { recursive: true });
    await symlink(process.execPath, join(stage, "runtime/bin/node"));
    await writeFile(join(stage, "bin/hikaro"), launcher, { mode: 0o755 });
    const installer = fileURLToPath(
      new URL("../distribution/install.sh", import.meta.url),
    );
    const env = {
      ...process.env,
      HOME: home,
      HIKARO_INSTALL_DIR: join(home, "installed"),
      HIKARO_BIN_DIR: join(home, "bin"),
      HIKARO_NO_MODIFY_PATH: "1",
      HIKARO_DOWNLOAD_BASE: pathToFileURL(home).href,
    };
    const install = () =>
      execFileSync("sh", [installer], { env, stdio: "pipe" });
    const versionOf = (path) =>
      execFileSync(path, ["--version"], { encoding: "utf8" }).trim();
    async function offer(version, reported = version) {
      await writeFile(
        join(app, "hikaro.mjs"),
        `console.log("hikaro ${reported}");\n`,
      );
      const asset = `hikaro-${version}-darwin-arm64.tar.gz`;
      execFileSync("tar", ["-czf", join(home, asset), "-C", stage, "."]);
      const sum = createHash("sha256")
        .update(await readFile(join(home, asset)))
        .digest("hex");
      await writeFile(
        join(home, "latest-darwin-arm64.txt"),
        `${version} ${sum} ${asset}\n`,
      );
    }
    await offer("1.0.0");
    install();
    execFileSync(
      "lockf",
      [
        "-k",
        join(env.HIKARO_INSTALL_DIR, ".install.lock"),
        "sh",
        "-c",
        'if sh "$1"; then exit 1; fi',
        "sh",
        installer,
      ],
      { env, stdio: "pipe" },
    );
    await offer("2.0.0");
    install();
    install();
    await offer("3.0.0", "broken");
    assert.throws(install, /did not report/);
    assert.equal(versionOf(join(home, "bin/hk")), "hikaro 2.0.0");
    assert.equal(
      versionOf(join(home, "installed/previous/bin/hikaro")),
      "hikaro 1.0.0",
    );
    // Repair a damaged current release without discarding the last working rollback.
    await rm(join(home, "installed/current/bin/hikaro"));
    await offer("3.0.0");
    install();
    assert.equal(versionOf(join(home, "bin/hk")), "hikaro 3.0.0");
    assert.equal(
      versionOf(join(home, "installed/previous/bin/hikaro")),
      "hikaro 1.0.0",
    );
  },
);
