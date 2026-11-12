import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * Ogma runs without pi-ai (C8): it is a dev dependency, kept only for the
 * parity tests that compare Ogma's transports with pi-ai 1.5.2 and for the
 * scripts that export and benchmark against it.
 */

// The parity tests and the startup budget, which mocks pi-ai to prove it is
// never loaded.
const allowedTests = [
  "tests/anthropic-parity.test.ts",
  "tests/api-key-providers-parity.test.ts",
  "tests/google-parity.test.ts",
  "tests/model-catalog-parity.test.ts",
  "tests/openai-chat-parity.test.ts",
  "tests/openai-parity.test.ts",
  "tests/performance-startup.test.ts",
  "tests/xai-parity.test.ts",
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|mts|mjs|js)$/.test(entry.name) ? [path] : [];
  });
}

const importsPiAi = (path: string) =>
  readFileSync(path, "utf8").includes("@earendil-works/pi-ai");

it("never imports pi-ai from Ogma's own code", () => {
  const offenders = sources("packages").filter(importsPiAi);
  expect(offenders).toEqual([]);
});

it("keeps direct pi-ai use in tests to the known list", () => {
  const offenders = sources("tests").filter(
    (path) =>
      !allowedTests.includes(path) &&
      path !== join("tests", "pi-ai-guard.test.ts") &&
      importsPiAi(path),
  );
  expect(offenders).toEqual([]);
});
