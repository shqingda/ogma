// Run with: node --import tsx scripts/bench-tui.mjs [--check]
//
// Ogma's own terminal text modules against pi-tui 1.5.2's, on the same
// inputs: width, truncation and column slices of ASCII, CJK, emoji and
// ANSI-styled lines, and fuzzy filtering of 20,000 paths. Each sample runs a
// whole batch; the two implementations alternate so drift in the machine's
// state hits both alike. With --check, Ogma's p50 and p95 must not be slower
// than pi-tui's beyond measurement noise (D in TODO.md).
import * as pi from "@earendil-works/pi-tui/dist/utils.js";
import { fuzzyFilter as piFuzzyFilter } from "@earendil-works/pi-tui/dist/fuzzy.js";
import * as own from "../packages/tui/src/text/width.ts";
import { fuzzyFilter } from "../packages/tui/src/text/fuzzy.ts";
import {
  environment,
  isMain,
  percentile,
  saveReport,
} from "./bench-support.mjs";

/** Ogma may be this much slower than pi-tui before --check fails (noise). */
const TOLERANCE = { p50: 1.1, p95: 1.25 };

/** Distinct lines, more than the width caches hold, so no run is all cache hits. */
function lines(kind, count = 2000) {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i);
    switch (kind) {
      case "ascii":
        return `${n} const value = compute(input, options); // a typical source line of code`;
      case "cjk":
        return `${n} 这是一个包含中文、日本語とカタカナ、한국어 的较长的行，用来测量宽度。`;
      case "emoji":
        return `${n} done ✅ 👍🏽 family 👨‍👩‍👧‍👦 flag 🇨🇦 keycap 1️⃣ heart ❤️ end`;
      case "ansi":
        return `\x1b[1;38;5;${i % 256}m${n} bold\x1b[0m \x1b[2mdim text\x1b[0m \x1b]8;;https://example.com/${n}\x07link\x1b]8;;\x07 \x1b[31m中文\x1b[0m tail`;
    }
  });
}

function paths(count = 20000) {
  const dirs = ["packages", "tests", "scripts", "docs", "src", "lib", "vendor"];
  const names = ["index", "model-picker", "kernel", "width", "fuzzy", "theme"];
  return Array.from(
    { length: count },
    (_, i) =>
      `${dirs[i % 7]}/${dirs[(i * 3) % 7]}/${names[i % 6]}-${i}.${i % 2 ? "ts" : "md"}`,
  );
}

function workloads() {
  const list = [];
  for (const kind of ["ascii", "cjk", "emoji", "ansi"]) {
    const input = lines(kind);
    list.push(
      {
        name: `width/${kind}`,
        pi: () => input.forEach((l) => pi.visibleWidth(l)),
        ogma: () => input.forEach((l) => own.visibleWidth(l)),
      },
      {
        name: `truncate/${kind}`,
        pi: () => input.forEach((l) => pi.truncateToWidth(l, 40, "…", true)),
        ogma: () => input.forEach((l) => own.truncateToWidth(l, 40, "…", true)),
      },
      {
        name: `slice/${kind}`,
        pi: () => input.forEach((l) => pi.sliceByColumn(l, 10, 30, true)),
        ogma: () => input.forEach((l) => own.sliceByColumn(l, 10, 30, true)),
      },
    );
  }
  const files = paths();
  for (const query of ["kernel", "pkg/src width", "md"])
    list.push({
      name: `fuzzy/${query.replace(/\s+/g, "+")}`,
      pi: () => piFuzzyFilter(files, query, (s) => s),
      ogma: () => fuzzyFilter(files, query, (s) => s),
    });
  return list;
}

export function runTuiBench({ samples = 30, warmup = 5 } = {}) {
  const results = {};
  for (const workload of workloads()) {
    const times = { pi: [], ogma: [] };
    for (let i = 0; i < warmup + samples; i++)
      for (const name of i % 2 ? ["pi", "ogma"] : ["ogma", "pi"]) {
        const start = performance.now();
        workload[name]();
        if (i >= warmup) times[name].push(performance.now() - start);
      }
    results[workload.name] = Object.fromEntries(
      Object.entries(times).map(([name, list]) => [
        name,
        {
          p50: round(percentile(list, 0.5)),
          p95: round(percentile(list, 0.95)),
        },
      ]),
    );
  }
  return results;
}

const round = (value) => Math.round(value * 1000) / 1000;

export function evaluate(results) {
  const failures = [];
  for (const [workload, { pi, ogma }] of Object.entries(results))
    for (const stat of ["p50", "p95"])
      if (ogma[stat] > pi[stat] * TOLERANCE[stat])
        failures.push(
          `${workload} ${stat}: ogma ${ogma[stat]} ms > pi-tui ${pi[stat]} ms × ${TOLERANCE[stat]}`,
        );
  return failures;
}

if (isMain(import.meta.url)) {
  const check = process.argv.includes("--check");
  const results = runTuiBench();
  console.log(
    "ms per batch          pi-tui p50/p95      ogma p50/p95       speed-up (p50)",
  );
  for (const [workload, { pi, ogma }] of Object.entries(results))
    console.log(
      `${workload.padEnd(21)} ${`${pi.p50} / ${pi.p95}`.padEnd(19)} ${`${ogma.p50} / ${ogma.p95}`.padEnd(18)} ${(pi.p50 / ogma.p50).toFixed(2)}×`,
    );
  await saveReport(
    process.env.OGMA_TUI_BENCH_OUTPUT ?? "artifacts/benchmark-tui.json",
    { environment: environment(), results },
  );
  const failures = evaluate(results);
  for (const failure of failures) console.error(`FAIL ${failure}`);
  if (check && failures.length) process.exit(1);
}
