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
    const home = await mkdtemp(join(tmpdir(), "ogma-install-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const stage = join(home, "package");
    const app = join(stage, "app/node_modules/ogma/dist");
    for (const dir of [app, join(stage, "bin"), join(stage, "runtime/bin")])
      await mkdir(dir, { recursive: true });
    await symlink(process.execPath, join(stage, "runtime/bin/node"));
    await writeFile(join(stage, "bin/ogma"), launcher, { mode: 0o755 });
    const installer = fileURLToPath(
      new URL("../distribution/install.sh", import.meta.url),
    );
    const env = {
      ...process.env,
      HOME: home,
      OGMA_INSTALL_DIR: join(home, "installed"),
      OGMA_BIN_DIR: join(home, "bin"),
      OGMA_NO_MODIFY_PATH: "1",
      OGMA_DOWNLOAD_BASE: pathToFileURL(home).href,
    };
    const install = () =>
      execFileSync("sh", [installer], { env, stdio: "pipe" });
    const versionOf = (path) =>
      execFileSync(path, ["--version"], { encoding: "utf8" }).trim();
    async function offer(version, reported = version) {
      await writeFile(
        join(app, "ogma.mjs"),
        `console.log("ogma ${reported}");\n`,
      );
      const asset = `ogma-${version}-darwin-arm64.tar.gz`;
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
        join(env.OGMA_INSTALL_DIR, ".install.lock"),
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
    assert.equal(versionOf(join(home, "bin/og")), "ogma 2.0.0");
    assert.equal(
      versionOf(join(home, "installed/previous/bin/ogma")),
      "ogma 1.0.0",
    );
    // Repair a damaged current release without discarding the last working rollback.
    await rm(join(home, "installed/current/bin/ogma"));
    await offer("3.0.0");
    install();
    assert.equal(versionOf(join(home, "bin/og")), "ogma 3.0.0");
    assert.equal(
      versionOf(join(home, "installed/previous/bin/ogma")),
      "ogma 1.0.0",
    );
    // ripgrep is not bundled: say how to get it, and stay quiet when it is there.
    const fakeRg = join(home, "tools");
    await mkdir(fakeRg);
    await writeFile(join(fakeRg, "rg"), "#!/bin/sh\n", { mode: 0o755 });
    const system = "/usr/bin:/bin:/usr/sbin:/sbin";
    const run = (PATH) =>
      execFileSync("sh", [installer], {
        env: { ...env, PATH },
        encoding: "utf8",
        stdio: "pipe",
      });
    assert.match(run(system), /needs ripgrep \(rg\).*brew install ripgrep/);
    assert.doesNotMatch(run(`${fakeRg}:${system}`), /ripgrep/);
  },
);
