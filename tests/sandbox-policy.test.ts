import { expect, it } from "vitest";
import { join } from "node:path";
import {
  describeSandbox,
  resolveSandboxPolicy,
  sandboxStatus,
} from "../packages/tools/src/sandbox-policy.ts";

const home = "/Users/example",
  ogmaHome = "/Users/example/.ogma";

it("expands configured paths and always denies credentials and the Ogma data directory", () => {
  const policy = resolveSandboxPolicy(
    {
      allowRead: ["~/.nvm/", "/opt/tools"],
      allowWrite: ["~/Library/Caches/pnpm"],
      allowedDomains: ["registry.npmjs.org", "*.github.com:443"],
    },
    { home, ogmaHome },
  );
  expect(policy.allowRead).toEqual([join(home, ".nvm"), "/opt/tools"]);
  expect(policy.allowWrite).toEqual([join(home, "Library/Caches/pnpm")]);
  expect(policy.allowedDomains).toEqual([
    "registry.npmjs.org",
    "*.github.com:443",
  ]);
  expect(policy.denyPaths).toContain(join(home, ".ssh"));
  expect(policy.denyPaths).toContain(join(home, "Library/Keychains"));
  expect(policy.denyPaths).toContain(ogmaHome);
});

it("rejects relative paths, the whole file system, the whole home for writes, unknown fields and bad domains", () => {
  const resolveWith = (config: unknown) => () =>
    resolveSandboxPolicy(config, { home, ogmaHome });
  expect(resolveWith({ allowRead: ["relative/path"] })).toThrow(/absolute/);
  expect(resolveWith({ allowRead: ["/"] })).toThrow(/whole file system/);
  expect(resolveWith({ allowWrite: ["~/"] })).toThrow(/whole home/);
  expect(resolveWith({ allowNetwork: true })).toThrow();
  expect(resolveWith({ allowedDomains: ["https://example.com"] })).toThrow(
    /host name/,
  );
  expect(resolveWith({ allowRead: Array(33).fill("/opt") })).toThrow();
  expect(resolveSandboxPolicy(undefined, { home, ogmaHome })).toMatchObject({
    allowRead: [],
    allowWrite: [],
    allowedDomains: [],
  });
});

it("describes the limits for the model and the additions for /status", () => {
  const closed = resolveSandboxPolicy({}, { home, ogmaHome });
  expect(describeSandbox(closed)).toMatch(
    /^Unless Full Access is selected, .*there is no network access.*\.git is read-only.*unrestricted: true/,
  );
  expect(sandboxStatus(closed)).toBe(
    "network off; extra read: none; extra write: none",
  );
  const open = resolveSandboxPolicy(
    { allowRead: ["/opt/tools"], allowedDomains: ["registry.npmjs.org"] },
    { home, ogmaHome },
  );
  expect(describeSandbox(open)).toContain(
    "network reaches only registry.npmjs.org",
  );
  expect(describeSandbox(open)).toContain("and /opt/tools are readable");
  expect(sandboxStatus(open)).toBe(
    "network: registry.npmjs.org; extra read: /opt/tools; extra write: none",
  );
});
