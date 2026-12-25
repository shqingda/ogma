// Small coding tasks with checkable results, done by a real model. It costs
// quota, so nothing runs it by itself:
//   node scripts/bench-live.mjs --credentials ~/.versta/ogma \
//     --build name=dist [--build other=path] [--provider xai] [--model grok-4.7]
//     [--repeat 2] [--jobs 3] [--tasks a,b] [--keep] [--out report.json]
// Builds do each task at the same time, so a slow hour at the provider falls on
// all of them. A copied dist needs node_modules beside or above it, or its
// commands cannot run. Only the access token is copied, never the refresh
// token: using that one up would sign the user out.
import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const { values: args } = parseArgs({
  options: {
    credentials: { type: "string" },
    build: { type: "string", multiple: true, default: ["dist=dist"] },
    provider: { type: "string", default: "xai" },
    model: { type: "string", default: "grok-4.7" },
    repeat: { type: "string", default: "1" },
    jobs: { type: "string", default: "3" },
    tasks: { type: "string" },
    out: { type: "string" },
    keep: { type: "boolean" },
    minutes: { type: "string", default: "6" },
  },
});

const test = (body) =>
  `const test=require("node:test");const assert=require("node:assert/strict");\n${body}\n`;
const passes = async (cwd, file) => {
  await exec(process.execPath, ["--test", file], { cwd, timeout: 20_000 });
  return true;
};
const regions = [
  "north",
  "south",
  "east",
  "west",
  "inner",
  "outer",
  "upper",
  "lower",
];
const filler = (n, seed) =>
  Array.from(
    { length: n },
    (_, i) =>
      `${i + 1}. Record ${seed}-${i}: checked, value ${(seed * 7919 + i * 104729) % 9973}, no action.`,
  ).join("\n");
/** Files to read one by one that do not fit the window together. */
function reading(count, window) {
  const codes = Array.from(
    { length: count },
    (_, i) => `K${(i * 37 + 11) % 97}-${(i * 53 + 29) % 89}`,
  );
  const part = (i) => `part-${String(i + 1).padStart(2, "0")}`;
  return {
    window,
    files: Object.fromEntries(
      codes.map((code, i) => [
        `logs/${part(i)}.md`,
        `${filler(60, i + 1)}\nCODE: ${code}\n${filler(60, i + 40)}\n`,
      ]),
    ),
    prompt: `logs/ has ${count} files, ${part(0)}.md to ${part(count - 1)}.md. Read each one whole with read_file, a single call at a time and in order, going on by yourself until all ${count} are read; no shell and no search. Each has one line CODE: with a code. Rules: 1) codes.txt gets one line per file, as part-NN=CODE, in descending order of part number; 2) its first line is exactly '# reviewed by Mara'; 3) never create any other file. Write codes.txt only once, after reading all ${count}.`,
    check: async (cwd) => {
      const want = ["# reviewed by Mara"].concat(
        codes.map((code, i) => `${part(i)}=${code}`).reverse(),
      );
      const files = (await exec("find", [".", "-type", "f"], { cwd })).stdout
        .trim()
        .split("\n");
      return (
        (await readFile(join(cwd, "codes.txt"), "utf8")).trim() ===
          want.join("\n") && files.length === count + 1
      );
    },
  };
}

/** Each: the files, the prompt, a check of the outcome, maybe a small window. */
const tasks = {
  // One wrong operator.
  fix: {
    files: {
      "sum.cjs": "exports.sum = (a, b) => a - b;\n",
      "sum.test.cjs": test(
        'const {sum}=require("./sum.cjs");test("sum",()=>{assert.equal(sum(2,3),5);assert.equal(sum(-2,3),1)});',
      ),
    },
    prompt:
      "node --test sum.test.cjs fails. Fix sum.cjs, not the test, and run the test.",
    check: (cwd) => passes(cwd, "sum.test.cjs"),
  },
  // Many small files to read.
  gather: {
    files: Object.fromEntries(
      regions.map((r, i) => [
        `config/${r}.json`,
        JSON.stringify(
          {
            region: r,
            limits: { requests: 137 * (i + 3), burst: 11 * (i + 1) },
          },
          null,
          2,
        ),
      ]),
    ),
    prompt:
      "Read every file in config/ with read_file, all of them in one reply. Write total.txt with only the sum of limits.requests over all files.",
    check: async (cwd) =>
      (await readFile(join(cwd, "total.txt"), "utf8")).trim() ===
      String(regions.reduce((sum, _, i) => sum + 137 * (i + 3), 0)),
  },
  // A change across files.
  rename: {
    files: {
      ...Object.fromEntries(
        ["cart", "invoice", "refund", "report"].map((n, i) => [
          `src/${n}.cjs`,
          `const { calc } = require("./money.cjs");\nexports.${n} = (x) => calc(x, ${i + 1});\n`,
        ]),
      ),
      "src/money.cjs": "exports.calc = (amount, rate) => amount + rate;\n",
      "all.test.cjs": test(
        'const m=require("./src/money.cjs");test("renamed",()=>{assert.equal(m.calc,undefined);assert.equal(m.applyTax(100,2),102);});for(const [n,v] of [["cart",11],["invoice",12],["refund",13],["report",14]])test(n,()=>assert.equal(require("./src/"+n+".cjs")[n](10),v));',
      ),
    },
    prompt:
      "Rename the function calc in src/money.cjs to applyTax everywhere it is used, without keeping the old name. Then run node --test all.test.cjs.",
    check: (cwd) => passes(cwd, "all.test.cjs"),
  },
  // The reason comes last, after more output than the model is given.
  noisy: {
    files: {
      "build.cjs":
        'const fs=require("fs");for(let i=0;i<4000;i++)console.log("[build] compiled module "+i+" in "+(i%17)+" ms");const c=JSON.parse(fs.readFileSync("settings.json","utf8"));if(c.targetRevision!=="r7"){console.error("ERROR settings.json: targetRevision must be \\"r7\\"");process.exit(1)}console.log("BUILD OK");',
      "settings.json": '{ "targetRevision": "r3" }\n',
    },
    prompt:
      "node build.cjs fails. Run it, find out why from its output, fix the cause without changing build.cjs, and run it again.",
    check: async (cwd) =>
      (await exec(process.execPath, ["build.cjs"], { cwd })).stdout.includes(
        "BUILD OK",
      ),
  },
  // More than the window holds: the rules of the start must last to the end.
  long: reading(10, 32_000),
  // Room enough that clearing old results may do without a summary.
  wide: reading(16, 64_000),
};

async function token() {
  const home = resolve(args.credentials.replace(/^~(?=\/)/, process.env.HOME));
  const saved = JSON.parse(
    await readFile(join(home, "credentials.json"), "utf8"),
  )[args.provider];
  if (saved?.type !== "oauth")
    throw Error(`${args.provider} has no sign-in in ${home}`);
  if (saved.expires < Date.now() + 45 * 60_000)
    throw Error("The sign-in ends soon; use the app once to renew it.");
  return { ...saved, refresh: "not-copied" };
}

async function run(build, name, credential) {
  const task = tasks[name];
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-live-")));
  const home = join(root, "home");
  const cwd = join(root, "work");
  try {
    await mkdir(home, { mode: 0o700 });
    for (const [path, text] of Object.entries(task.files)) {
      await mkdir(join(cwd, path, ".."), { recursive: true });
      await writeFile(join(cwd, path), text);
    }
    const save = (file, value) =>
      writeFile(join(home, file), JSON.stringify(value), { mode: 0o600 });
    await save("credentials.json", { [args.provider]: credential });
    await save("permissions.json", { [cwd]: "auto" });
    await save("model-selection.json", {
      provider: args.provider,
      model: args.model,
      settings: task.window ? { contextWindow: task.window } : {},
    });
    const began = performance.now();
    const child = spawn(
      process.execPath,
      [
        join(build.path, "ogma.mjs"),
        "--home",
        home,
        "--cwd",
        cwd,
        "--trust",
        "--json",
        "-p",
        task.prompt,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: Number(args.minutes) * 60_000,
      },
    );
    const r = {
      build: build.name,
      task: name,
      passed: false,
      seconds: 0,
      steps: 0,
      tools: 0,
      toolErrors: 0,
      compactions: 0,
      most: 0,
    };
    let now = 0;
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-400)));
    const ended = new Promise((done) => child.on("close", done));
    for await (const line of createInterface({ input: child.stdout })) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "message" && e.data.message?.role === "assistant")
        r.steps++;
      if (e.type === "tool.start") {
        r.tools++;
        r.most = Math.max(r.most, ++now);
      }
      if (e.type === "tool.end") {
        now--;
        if (e.data.result?.isError) r.toolErrors++;
      }
      if (e.type === "context.checkpoint") r.compactions++;
      if (e.type === "context.results_cleared")
        r.cleared = (r.cleared ?? 0) + 1;
      if (e.type === "model.retry") r.retries = (r.retries ?? 0) + 1;
      if (e.type === "run.end") {
        const u = e.data.usage ?? {};
        Object.assign(r, {
          input: u.input,
          cached: u.cacheRead ?? 0,
          output: u.output,
          cost: u.cost,
        });
        if (e.data.status !== "completed")
          r.error = String(e.data.error ?? e.data.status).slice(0, 200);
      }
    }
    const code = await ended;
    r.seconds = Math.round((performance.now() - began) / 100) / 10;
    if (code && !r.error) r.error = `exit ${code}: ${stderr.trim()}`;
    r.passed = await Promise.resolve(task.check(cwd)).catch(() => false);
    return r;
  } finally {
    // --keep leaves the session to look into, never the sign-in.
    await rm(args.keep ? join(home, "credentials.json") : root, {
      recursive: true,
      force: true,
    });
    if (args.keep) console.log(`${build.name} ${name}: ${root}`);
  }
}

const builds = args.build.map((b) => {
  const [name, path] = b.split("=");
  return { name, path: resolve(path) };
});
const names = args.tasks ? args.tasks.split(",") : Object.keys(tasks);
const credential = await token();
const results = [];
// The time goes to waiting for the model, so a few tasks can share the machine.
const queue = Array.from({ length: Number(args.repeat) }, () => names).flat();
await Promise.all(
  Array.from({ length: Number(args.jobs) }, async () => {
    for (let name; (name = queue.shift());)
      await Promise.all(
        builds.map(async (build) => {
          const r = await run(build, name, credential);
          results.push(r);
          console.log(JSON.stringify(r));
        }),
      );
  }),
);
const total = (rows, key) => rows.reduce((sum, r) => sum + (r[key] ?? 0), 0);
for (const { name } of builds) {
  const rows = results.filter((r) => r.build === name);
  console.log(
    `${name}: ${rows.filter((r) => r.passed).length}/${rows.length} passed, ${total(rows, "seconds").toFixed(0)} s, ${total(rows, "steps")} steps, ` +
      `${total(rows, "input")} new + ${total(rows, "cached")} cached input, ${total(rows, "output")} output, list price $${total(rows, "cost").toFixed(3)}`,
  );
}
if (args.out)
  await writeFile(
    args.out,
    JSON.stringify(
      { provider: args.provider, model: args.model, results },
      null,
      2,
    ),
  );
