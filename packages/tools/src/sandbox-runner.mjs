import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { spawn, execFileSync } from "node:child_process";
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
const cwd = realpathSync(process.cwd());
// Explicit additions from config.json `sandbox`, resolved by the host
// (sandbox-policy.ts). Anything malformed is ignored: the defaults stay.
const policy = (() => {
  const raw = process.env.OGMA_SANDBOX_POLICY;
  delete process.env.OGMA_SANDBOX_POLICY;
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw);
    const list = (key) =>
      Array.isArray(value?.[key]) &&
      value[key].every(
        (item) => typeof item === "string" && item.startsWith("/"),
      )
        ? value[key]
        : [];
    const domains = Array.isArray(value?.allowedDomains)
      ? value.allowedDomains.filter((item) => typeof item === "string")
      : [];
    return {
      allowRead: list("allowRead"),
      allowWrite: list("allowWrite"),
      // A deny entry for an absent path is unnecessary under the read-deny of
      // "/", and sandbox-runtime cannot inspect it.
      denyPaths: list("denyPaths").flatMap((path) => {
        let real;
        try {
          real = realpathSync(path);
        } catch {
          // Absent: already closed by the read-deny of "/".
          return [];
        }
        // A deny that contains the workspace would close the workspace
        // itself (denyWrite wins over allowWrite), as when --home is one of
        // its parents. The read-deny of "/" still covers the rest.
        return cwd === real || cwd.startsWith(real + "/") ? [] : [real];
      }),
      allowedDomains: domains,
    };
  } catch {
    console.error("Ignoring an unreadable sandbox policy");
    return undefined;
  }
})();
const temporary = realpathSync(mkdtempSync(join(tmpdir(), "ogma-exec-")));
process.env.TMPDIR = temporary;
const clean = () => rmSync(temporary, { recursive: true, force: true });
process.once("exit", clean);
try {
  if (process.platform !== "darwin")
    throw Error(
      "Workspace sandbox currently requires macOS. Use an explicitly approved unrestricted command.",
    );
  // Apple's /usr/bin/git shim needs the selected toolchain. Resolve that
  // system setting before isolation, without granting access to /var broadly.
  let developerDirectory;
  try {
    developerDirectory = realpathSync(
      execFileSync("/usr/bin/xcode-select", ["-p"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
    process.env.DEVELOPER_DIR = developerDirectory;
    process.env.PATH =
      join(developerDirectory, "usr/bin") + ":" + process.env.PATH;
  } catch {}
  await SandboxManager.initialize({
    network: {
      allowedDomains: policy?.allowedDomains ?? [],
      deniedDomains: [],
      allowLocalBinding: false,
      allowAllUnixSockets: false,
    },
    filesystem: {
      denyRead: ["/", ...(policy?.denyPaths ?? [])],
      allowRead: [
        cwd,
        "/System",
        "/usr",
        "/bin",
        "/sbin",
        "/Library/Apple",
        "/Library/Developer",
        ...(developerDirectory ? [dirname(developerDirectory)] : []),
        "/opt/homebrew",
        temporary,
        "/private/var/db",
        "/dev",
        // TLS clients such as curl and git read the system trust settings at
        // /etc/ssl. "/etc" here opens only the symlink itself (other files
        // under /private/etc stay closed); the certificates live in ssl.
        ...(policy?.allowedDomains.length ? ["/etc", "/private/etc/ssl"] : []),
        ...(policy?.allowRead ?? []),
        ...(policy?.allowWrite ?? []),
      ],
      allowWrite: [cwd, temporary, ...(policy?.allowWrite ?? [])],
      denyWrite: [`${cwd}/.git`, ...(policy?.denyPaths ?? [])],
    },
    allowPty: process.argv.includes("--pty"),
    enableWeakerNetworkIsolation: false,
  });
  const { argv, env } = await SandboxManager.wrapWithSandboxArgv(
    process.argv[2],
    "/bin/zsh",
    undefined,
    undefined,
    cwd,
  );
  const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: "inherit" });
  child.once("error", async (e) => {
    console.error(e.message);
    await SandboxManager.reset();
    process.exitCode = 1;
  });
  child.once("exit", async (code) => {
    await SandboxManager.reset();
    process.exitCode = code ?? 1;
  });
} catch (e) {
  console.error(`Sandbox unavailable: ${e.message}`);
  await SandboxManager.reset();
  process.exitCode = 1;
}
