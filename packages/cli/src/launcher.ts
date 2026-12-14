#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import metadata from "../../../package.json" with { type: "json" };

// pnpm run can forward a separator before the command or flag.
if (process.argv[2] === "--") process.argv.splice(2, 1);

// Node handles cache versioning, disabled/unwritable caches, and invalidation.
// Enable before loading application chunks; first launch still compiles them.
if (process.argv[2] === "--sandbox-runner") {
  process.argv.splice(2, 1);
  // @ts-expect-error plain ESM runner script without type declarations
  await import("@ogma/tools/sandbox-runner");
} else if (
  process.argv.length === 3 &&
  ["--version", "-v"].includes(process.argv[2]!)
) {
  console.log(`ogma ${metadata.version}`);
} else {
  if (!("Bun" in globalThis)) enableCompileCache();
  await import("./index.ts");
}
