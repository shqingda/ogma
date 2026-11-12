import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * pi-ai stays behind the provider package while it is being replaced (C1-C8).
 * Everything else takes auth, credential and model types from
 * packages/provider-pi/src/types.ts.
 */

const provider = join("packages", "provider-pi") + "/";

// Tests that still exercise pi-ai internals directly: the model catalog and
// transport fixtures (until C6), the startup budget, which mocks pi-ai to
// prove it is not loaded, and the parity tests that compare Ogma's own
// transports with pi-ai's (until C8). Shrink this list as each piece is replaced.
const allowedTests = [
  "tests/anthropic-parity.test.ts",
  "tests/api-key-providers-parity.test.ts",
  "tests/google-parity.test.ts",
  "tests/model-catalog-parity.test.ts",
  "tests/openai-chat-parity.test.ts",
  "tests/openai-parity.test.ts",
  "tests/performance-startup.test.ts",
  "tests/provider-endpoint.test.ts",
  "tests/provider.test.ts",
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

it("imports pi-ai only inside the provider package", () => {
  const offenders = sources("packages").filter(
    (path) => !path.startsWith(provider) && importsPiAi(path),
  );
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
