import { createRequire } from "node:module";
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
        // `packages: "external"` 会把所有包名都留给运行时解析，包括我们自己的工作区包。
        // 发布产物里没有 packages/，所以按各包的 exports 找到源码并打进来。
        name: "workspace-packages",
        setup(build) {
          build.onResolve({ filter: /^@ogma\// }, ({ path, importer }) => ({
            path: createRequire(importer).resolve(path),
          }));
        },
      },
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
