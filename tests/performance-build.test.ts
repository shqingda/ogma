import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const execute = promisify(execFile);
const buildOptionsPath = new URL(
  "../scripts/build-options.mjs",
  import.meta.url,
).href;
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixtureDirectory() {
  // Keep Node's external package lookup in the installed repository graph.
  const directory = await mkdtemp(resolve(".ogma-build-test-"));
  directories.push(directory);
  return directory;
}

describe("production startup packaging", () => {
  it("initializes Markdown only when a message is rendered, with full CJK formatting on that first frame", async () => {
    const { cliBuildOptions } = await import(buildOptionsPath);
    const directory = await fixtureDirectory();
    const input = join(directory, "fixture.ts");
    await writeFile(
      input,
      `export { MessageComponent } from ${JSON.stringify(resolve("packages/tui/src/index.ts"))};`,
    );
    await build({
      ...cliBuildOptions(),
      entryPoints: { fixture: input },
      outdir: directory,
    });
    const { stdout } = await execute(process.execPath, [
      "--input-type=module",
      "-e",
      `
      delete process.env.NO_COLOR; // This case verifies styled first-frame Markdown.
      let cjkExpressions = 0;
      const original = globalThis.RegExp;
      globalThis.RegExp = new Proxy(original, {
        construct(target, args) {
          if (String(args[0]).includes("\\\\u1100-\\\\u11ff")) cjkExpressions++;
          return Reflect.construct(target, args);
        }
      });
      const { MessageComponent } = await import(${JSON.stringify(pathToFileURL(join(directory, "fixture.mjs")).href)});
      const before = cjkExpressions;
      const message = new MessageComponent(1, "assistant", "中文**加粗**测试");
      const output = message.render(80).join("\\n");
      globalThis.RegExp = original;
      console.log(JSON.stringify({ before, after: cjkExpressions, output }));
    `,
    ]);
    const value = JSON.parse(stdout);
    expect(value.before).toBe(0);
    expect(value.after).toBeGreaterThan(0);
    expect(value.output).toContain("\x1b[1m加粗");
    expect(value.output).toContain("中文");
    expect(value.output).not.toContain("**");
  });

  it("preserves external plugin Zod metadata, validation, Unicode width, lazy Markdown and native helper lookup", async () => {
    const { cliBuildOptions } = await import(buildOptionsPath);
    const directory = await fixtureDirectory();
    const tuiEntry = fileURLToPath(
      import.meta.resolve("@earendil-works/pi-tui"),
    );
    const input = join(directory, "fixture.ts");
    await writeFile(
      input,
      `
      import { ToolRegistry } from ${JSON.stringify(resolve("packages/core/src/index.ts"))};
      import * as z from "zod";
      import { visibleWidth } from ${JSON.stringify(resolve("packages/tui/src/text/width.ts"))};
      import { Markdown } from ${JSON.stringify(resolve("packages/tui/src/text/markdown.ts"))};
      import { getNativeModuleCandidates } from ${JSON.stringify(join(dirname(tuiEntry), "native-module-path.js"))};
      const externalZodUrl = ${JSON.stringify(import.meta.resolve("zod"))};
      const { z: pluginZod } = await import(externalZodUrl);
      const schema = pluginZod.object({ count: pluginZod.number().int().min(1).describe("Positive count") }).meta({ title: "External plugin input" });
      const tools = new ToolRegistry();
      tools.register({ name: "external", description: "fixture", schema, execute: async (input) => ({ text: String(input.count) }) });
      console.log(JSON.stringify({
        distinctCopies: z.object !== pluginZod.object,
        parameters: tools.definitions()[0].parameters,
        parsed: schema.parse({ count: 2 }),
        invalidRejected: !schema.safeParse({ count: 0 }).success,
        width: visibleWidth("A中"),
        markdown: new Markdown("**中文**强调", 0, 0, new Proxy({}, { get: () => (text) => "<" + text + ">" })).render(20)[0].trim(),
        nativeCandidates: getNativeModuleCandidates("native/fixture.node"),
      }));
    `,
    );
    const result = await build({
      ...cliBuildOptions(),
      entryPoints: { fixture: input },
      outdir: directory,
      sourcemap: false,
    });
    const { stdout } = await execute(process.execPath, [
      join(directory, "fixture.mjs"),
    ]);
    const value = JSON.parse(stdout);
    expect(value).toMatchObject({
      distinctCopies: true,
      parameters: {
        title: "External plugin input",
        properties: {
          count: { type: "integer", minimum: 1, description: "Positive count" },
        },
      },
      parsed: { count: 2 },
      invalidRejected: true,
      width: 3,
      // marked resolves at runtime with the CJK-friendly emphasis.
      markdown: "<中文>强调",
    });
    expect(value.nativeCandidates[0]).toBe(
      join(dirname(tuiEntry), "../native/fixture.node"),
    );
    expect(
      Object.keys(result.metafile!.inputs).some((path) =>
        path.includes("zod/v4/"),
      ),
    ).toBe(true);
    // marked loads on the first render, not in the startup bundle.
    expect(
      Object.keys(result.metafile!.inputs).some((path) =>
        /marked(?:-cjk-friendly)?\/(?:lib|dist)\//.test(path),
      ),
    ).toBe(false);
  });

  it("starts the production launcher with disabled or unavailable compile cache", async () => {
    const { cliBuildOptions } = await import(buildOptionsPath);
    const directory = await fixtureDirectory();
    await build({ ...cliBuildOptions(), outdir: directory, sourcemap: false });
    const blocked = join(directory, "not-a-directory");
    await writeFile(blocked, "fixture");
    for (const env of [
      { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" },
      { ...process.env, NODE_COMPILE_CACHE: join(blocked, "cache") },
    ]) {
      const { stdout, stderr } = await execute(
        process.execPath,
        [join(directory, "ogma.mjs"), "--help"],
        { env },
      );
      expect(stdout).toContain("Usage: ogma");
      expect(stderr).toBe("");
    }
    const cache = join(directory, "empty-cache");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_COMPILE_CACHE: cache,
    };
    delete env.NODE_DISABLE_COMPILE_CACHE;
    const { stdout } = await execute(
      process.execPath,
      [join(directory, "ogma.mjs"), "--help"],
      { env },
    );
    expect(stdout).toContain("Usage: ogma");
    expect((await readdir(cache, { recursive: true })).length).toBeGreaterThan(
      0,
    );
  });
});

it("keeps host planning schemas out of the attached planning view graph", async () => {
  const { cliBuildOptions } = await import(buildOptionsPath);
  const directory = await fixtureDirectory();
  const result = await build({
    ...cliBuildOptions(),
    entryPoints: { planning: "packages/tui/src/planning.ts" },
    outdir: directory,
    write: false,
  });
  const inputs = Object.keys(result.metafile!.inputs);
  expect(inputs.some((path) => path.endsWith("runtime/src/plan-text.ts"))).toBe(
    true,
  );
  expect(inputs.some((path) => path.endsWith("runtime/src/planning.ts"))).toBe(
    false,
  );
  expect(inputs.some((path) => path.includes("/zod/"))).toBe(false);
});

it("does not retain unused Zod locales in the production graph", async () => {
  const { cliBuildOptions } = await import(buildOptionsPath);
  const result = await build({ ...cliBuildOptions(), write: false });
  const locales = new Set(
    Object.values(result.metafile!.outputs).flatMap((output) =>
      Object.entries(output.inputs)
        .filter(
          ([path, input]) =>
            path.includes("zod/v4/locales/") && input.bytesInOutput > 0,
        )
        .map(([path]) => path.split("/").at(-1)),
    ),
  );
  expect([...locales]).toEqual(["en.js"]);
});

it("reports the packaged version without loading application chunks or creating a home", async () => {
  const { cliBuildOptions } = await import(buildOptionsPath);
  const directory = await fixtureDirectory();
  const resultBuild = await build({ ...cliBuildOptions(), outdir: directory });
  // Keep shared constants, remove the lazy application entry itself.
  const launcher = Object.entries(resultBuild.metafile!.outputs).find(
    ([file]) => file.endsWith("/ogma.mjs"),
  )![1];
  const applicationImports = launcher.imports.filter(
    (entry) => entry.kind === "dynamic-import",
  );
  expect(applicationImports.length).toBeGreaterThan(0);
  for (const entry of applicationImports) await rm(resolve(entry.path));
  const source = JSON.parse(await readFile("package.json", "utf8"));
  const result = await execute(
    process.execPath,
    [join(directory, "ogma.mjs"), "--version"],
    { cwd: directory },
  );
  expect(result.stdout.trim()).toBe(`ogma ${source.version}`);
  expect(result.stderr).toBe("");
});
