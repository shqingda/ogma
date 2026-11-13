import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const tuiRequire = createRequire(import.meta.resolve("@earendil-works/pi-tui"));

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
          // addons external. Resolve pi-tui's own dependency from its pnpm location.
          build.onResolve(
            {
              filter:
                /^(?:zod(?:\/.*)?|@earendil-works\/pi-tui(?:\/.*)?|get-east-asian-width)$/,
            },
            ({ path }) => ({
              path:
                path === "get-east-asian-width"
                  ? tuiRequire.resolve(path)
                  : fileURLToPath(import.meta.resolve(path)),
            }),
          );
        },
      },
    ],
  };
}
