import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import * as z from "zod";

/** Paths under the user's home that the sandbox never opens, even when allowed. */
export const SANDBOX_SENSITIVE_HOME_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".netrc",
  ".npmrc",
  ".config/gh",
  ".docker",
  ".kube",
  "Library/Keychains",
] as const;

/** Read-only system locations every sandboxed command can read. */
export const SANDBOX_SYSTEM_READ_PATHS = [
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/Library/Apple",
  "/Library/Developer",
  "/opt/homebrew",
] as const;

const SandboxPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) => path.startsWith("~/") || isAbsolute(path),
    "Use an absolute path or ~/path",
  );
/** Same grammar as sandbox-runtime's allowedDomains: `*.` prefix and `:port` allowed. */
const SandboxDomain = z
  .string()
  .regex(
    /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i,
    "Use a host name such as registry.npmjs.org or *.example.com:443",
  );

/** `sandbox` in config.json: explicit additions to the macOS command sandbox. */
export const SandboxConfig = z
  .object({
    allowRead: z.array(SandboxPath).max(32),
    allowWrite: z.array(SandboxPath).max(32),
    allowedDomains: z.array(SandboxDomain).max(32),
  })
  .partial()
  .strict();

/** What sandbox-runner.mjs receives in OGMA_SANDBOX_POLICY. */
export type SandboxPolicy = {
  allowRead: string[];
  allowWrite: string[];
  /** Always denied for reading and writing; the runner skips absent ones. */
  denyPaths: string[];
  allowedDomains: string[];
};

export function resolveSandboxPolicy(
  config: unknown,
  options: { ogmaHome: string; home?: string },
): SandboxPolicy {
  const home = options.home ?? homedir();
  const parsed = SandboxConfig.parse(config ?? {});
  const expand = (path: string) =>
    normalize(path.startsWith("~/") ? join(home, path.slice(2)) : path).replace(
      /(.)\/+$/,
      "$1",
    );
  const paths = (list: string[] | undefined, key: string) =>
    (list ?? []).map((entry) => {
      const path = expand(entry);
      if (path === "/")
        throw Error(`sandbox.${key} cannot open the whole file system`);
      if (key === "allowWrite" && relative(path, home) === "")
        throw Error("sandbox.allowWrite cannot open the whole home directory");
      return path;
    });
  return {
    allowRead: paths(parsed.allowRead, "allowRead"),
    allowWrite: paths(parsed.allowWrite, "allowWrite"),
    denyPaths: [
      ...SANDBOX_SENSITIVE_HOME_PATHS.map((path) => join(home, path)),
      resolve(options.ogmaHome),
    ],
    allowedDomains: [...(parsed.allowedDomains ?? [])],
  };
}

const shown = (paths: string[]) => {
  const home = homedir();
  return paths
    .map((path) => {
      const rel = relative(home, path);
      return rel && !rel.startsWith("..") && !isAbsolute(rel)
        ? join("~", rel)
        : path;
    })
    .join(", ");
};

/**
 * The policy for one command: a session's extra workspace roots are readable
 * and writable like the workspace. Without roots the policy is unchanged.
 */
export function withRoots(
  policy: SandboxPolicy | undefined,
  roots: readonly string[] | undefined,
): SandboxPolicy | undefined {
  if (!roots?.length) return policy;
  const base = policy ?? {
    allowRead: [],
    allowWrite: [],
    denyPaths: [],
    allowedDomains: [],
  };
  return {
    ...base,
    allowWrite: [...new Set([...base.allowWrite, ...roots])],
  };
}

/** One sentence for the system prompt; independent of the permission mode. */
export function describeSandbox(policy: SandboxPolicy) {
  const network = policy.allowedDomains.length
    ? `network reaches only ${policy.allowedDomains.join(", ")}`
    : "there is no network access";
  const writes = policy.allowWrite.length
    ? `writes are limited to the workspace, a temporary directory and ${shown(policy.allowWrite)}`
    : "writes are limited to the workspace and a temporary directory";
  const reads = `outside the workspace only system tool paths (${SANDBOX_SYSTEM_READ_PATHS.join(", ")})${
    policy.allowRead.length ? ` and ${shown(policy.allowRead)}` : ""
  } are readable`;
  return `Unless Full Access is selected, shell and terminal commands run in a macOS sandbox: ${network}; ${writes}; .git is read-only; ${reads}; credentials such as ~/.ssh, ~/.aws and the Ogma data directory are never readable. Set unrestricted: true for a command that needs more; approval follows the permission mode.`;
}

/** The `/status` line: only what the user's configuration added. */
export function sandboxStatus(policy: SandboxPolicy) {
  return [
    policy.allowedDomains.length
      ? `network: ${policy.allowedDomains.join(", ")}`
      : "network off",
    `extra read: ${shown(policy.allowRead) || "none"}`,
    `extra write: ${shown(policy.allowWrite) || "none"}`,
  ].join("; ");
}
