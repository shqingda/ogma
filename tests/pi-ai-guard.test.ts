import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * pi-ai was removed (C8b). The parity tests replay what it did from
 * tests/fixtures/pi-ai, through tests/helpers/pi-recording.ts, the only file
 * that may still name it (to load it when recording, which needs it back).
 */
const recorder = join("tests", "helpers", "pi-recording.ts");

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

it("never loads pi-ai outside the recorder", () => {
  const offenders = ["packages", "scripts", "tests"]
    .flatMap(sources)
    .filter(
      (path) =>
        path !== recorder &&
        path !== join("tests", "pi-ai-guard.test.ts") &&
        importsPiAi(path),
    );
  expect(offenders).toEqual([]);
});

it("is not a dependency", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  expect({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  }).not.toHaveProperty("@earendil-works/pi-ai");
});
