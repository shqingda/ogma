import { resolve } from "node:path";

/** The built CLI that PTY suites drive. `OGMA_TEST_BIN` points at a packaged candidate. */
export const cliBin = () =>
  resolve(process.env.OGMA_TEST_BIN ?? "dist/ogma.mjs");
