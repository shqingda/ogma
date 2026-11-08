#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import metadata from "../../../package.json" with { type: "json" };

// pnpm run can forward a separator before the command or flag.
if (process.argv[2] === "--") process.argv.splice(2, 1);

// Node handles cache versioning, disabled/unwritable caches, and invalidation.
// Enable before loading application chunks; first launch still compiles them.
if (
  process.argv.length === 3 &&
  ["--version", "-v"].includes(process.argv[2]!)
) {
  console.log(`hikaro ${metadata.version}`);
} else {
  enableCompileCache();
  await import("./index.ts");
}
