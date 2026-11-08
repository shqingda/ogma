import { execFile, spawn } from "node:child_process";
import { access, constants, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import metadata from "../../../package.json" with { type: "json" };

const releaseBase =
  "https://github.com/shqingda/hikaro/releases/latest/download";
export const installerUrl = `${releaseBase}/install.sh`;

/** The launcher from install.sh exports HIKARO_INSTALL_ROOT; nothing else can self-update. */
function installRoot(env: NodeJS.ProcessEnv) {
  const root = env.HIKARO_INSTALL_ROOT;
  if (!root)
    throw Error(
      "hikaro update only updates copies installed by install.sh. For a source checkout run git pull, pnpm install and pnpm build.",
    );
  return root;
}

export async function previousReleasePath(env = process.env) {
  const root = await realpath(installRoot(env));
  const releases = join(root, "releases");
  try {
    const previous = await realpath(join(root, "previous"));
    const current = await realpath(join(root, "current"));
    if (
      dirname(previous) !== releases ||
      dirname(current) !== releases ||
      previous === current
    )
      throw Error("Invalid previous release link in this installation.");
    const path = join(previous, "bin", "hikaro");
    if ((await realpath(path)) !== path || !(await stat(path)).isFile())
      throw Error("Invalid previous release launcher.");
    await access(path, constants.X_OK);
    return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw Error(
        "No previous release launcher is available in this installation.",
      );
    throw error;
  }
}

export async function updatePlan(env: NodeJS.ProcessEnv) {
  const root = installRoot(env);
  const saved = JSON.parse(await readFile(join(root, "install.json"), "utf8"));
  const base = String(env.HIKARO_DOWNLOAD_BASE ?? saved.base ?? "").replace(
    /\/$/,
    "",
  );
  return {
    url: base ? `${base}/install.sh` : installerUrl,
    manifestUrl: `${base || releaseBase}/latest-darwin-arm64.txt`,
    env: {
      ...env,
      HIKARO_INSTALL_DIR: root,
      HIKARO_BIN_DIR: String(saved.binDir),
      ...(base ? { HIKARO_DOWNLOAD_BASE: base } : {}),
    },
  };
}

export async function checkUpdate(env = process.env) {
  const plan = await updatePlan(env);
  const { stdout } = await promisify(execFile)(
    "curl",
    ["-fsSL", "--max-time", "30", "--", plan.manifestUrl],
    { env: plan.env, maxBuffer: 4096 },
  );
  const match =
    /^[ \t]*([a-zA-Z0-9-][a-zA-Z0-9.-]*)[ \t]+[a-f0-9]{64}[ \t]+(\S+)[ \t]*\n$/.exec(
      stdout,
    );
  if (!match || match[2] !== `hikaro-${match[1]}-darwin-arm64.tar.gz`)
    throw Error("Invalid darwin-arm64 release manifest.");
  return `Installed: ${metadata.version}\nRelease at source: ${match[1]}`;
}

export async function selfUpdate(env = process.env) {
  const plan = await updatePlan(env);
  console.log(`hikaro ${metadata.version} · checking ${plan.url}`);
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(
      "sh",
      [
        "-ec",
        `installer=$(mktemp "\${TMPDIR:-/tmp}/hikaro-update.XXXXXX")
trap 'rm -f "$installer"' EXIT
trap 'exit 1' HUP INT TERM
curl -fsSL -o "$installer" -- "$1"
sh "$installer"`,
        "sh",
        plan.url,
      ],
      { stdio: "inherit", env: plan.env },
    );
    child.on("error", reject);
    child.on("exit", (status) => resolve(status ?? 1));
  });
  if (code) throw Error(`Update failed (exit ${code}).`);
}
