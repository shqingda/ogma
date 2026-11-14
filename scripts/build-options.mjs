import { fileURLToPath } from "node:url";

export function cliBuildOptions() {
  return {
    entryPoints: { ogma: "packages/cli/src/launcher.ts" },
    outdir: "dist",
    entryNames: "[name]",
    chunkNames: "chunk-[hash]",
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: true,
    platform: "node",
    target: "node24",
    format: "esm",
    packages: "external",
    sourcemap: true,
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
    metafile: true,
    plugins: [
      {
        name: "startup-js-dependencies",
        setup(build) {
          // Bundle the measured startup graph, keeping optional SDKs and native
          // addons external.
          build.onResolve(
            {
              filter: /^zod(?:\/.*)?$/,
            },
            ({ path }) => ({
              path: fileURLToPath(import.meta.resolve(path)),
            }),
          );
        },
      },
    ],
  };
}
