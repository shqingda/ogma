import { spawn } from "node-pty";
import { spawn as spawnProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  benchmarkFingerprint,
  environment,
  integerSetting,
  isMain,
  percentile,
  saveReport,
  withBenchmarkHome,
} from "./bench-support.mjs";

// User-felt latency of everyday actions in the offline demo TUI: what the user
// waits for after a key, not module microbenchmarks. Each sample is one PTY
// write (or resize) until the frame that answers it.
export const UX_ACTIONS = [
  "enterFeedback",
  "replyComplete",
  "sessionPicker",
  "sessionSwitch",
  "modelPanel",
  "resize",
];
// Same tolerance as bench-tui: p50 within 1.1×, p95 within 1.25× of the frozen
// baseline. A floor keeps sub-millisecond baselines from failing on noise.
export const UX_TOLERANCE = { p50: 1.1, p95: 1.25, floorMs: 5 };
const BASELINE_PATH = "scripts/bench-ux-baseline.json";

function session({ entryPath, home, attached, hostHome, index }) {
  const args = attached
    ? [
        entryPath,
        "--attach",
        "--client-id",
        `bench-ux-${index}`,
        "--home",
        hostHome,
      ]
    : [entryPath, "--demo", "--home", home];
  const terminal = spawn(process.execPath, args, {
    cols: 100,
    rows: 30,
    env: { ...process.env, TERM: "xterm-256color" },
  });
  let output = "";
  let waiter;
  let exited;
  terminal.onData((chunk) => {
    output = (output + chunk).slice(-40000);
    waiter?.check();
  });
  terminal.onExit((event) => {
    exited = event;
    waiter?.fail(Error(`TUI exited (${event.exitCode})`));
  });
  /** Resolves with ms from `act` to the first output matching `pattern`. */
  const measure = (act, pattern, timeoutMs = 8000) =>
    new Promise((resolveWait, reject) => {
      if (exited) return reject(Error("TUI already exited"));
      output = "";
      let start;
      const timer = setTimeout(
        () =>
          waiter.fail(
            Error(
              `Timed out waiting for ${pattern}:\n${stripVTControlCharacters(output).slice(-1500)}`,
            ),
          ),
        timeoutMs,
      );
      waiter = {
        check() {
          if (start === undefined) return;
          if (pattern.test(stripVTControlCharacters(output))) {
            const ms = performance.now() - start;
            clearTimeout(timer);
            waiter = undefined;
            resolveWait(ms);
          }
        },
        fail(error) {
          clearTimeout(timer);
          waiter = undefined;
          reject(error);
        },
      };
      start = performance.now();
      act();
      waiter?.check();
    });
  const settle = (ms = 150) =>
    new Promise((done) => setTimeout(done, ms)).then(() => {
      output = "";
    });
  return { terminal, measure, settle };
}

async function sampleOnce({ entryPath, attached, home, hostHome, index }) {
  const { terminal, measure, settle } = session({
    entryPath,
    home,
    attached,
    hostHome,
    index,
  });
  const result = {};
  try {
    await measure(() => {}, /Enter send/, 10000);
    await settle();
    // An attached client reopens the host's last session; start a fresh one so
    // each sample's first prompt titles its own session.
    if (attached) {
      await measure(() => terminal.write("/new\r"), /What would you like/);
      await settle();
    }
    const first = `ux-first-${index}`;
    const second = `ux-second-${index}`;
    terminal.write(first);
    await measure(() => {}, new RegExp(first));
    result.enterFeedback = await measure(
      () => terminal.write("\r"),
      /Working|Sending|Loading attachments/,
    );
    result.replyComplete =
      result.enterFeedback +
      (await measure(
        () => {},
        new RegExp(`You wrote: ${first}[\\s\\S]*Enter send`),
      ));
    await settle();
    await measure(() => terminal.write("/new\r"), /What would you like/);
    await settle();
    terminal.write(`${second}\r`);
    await measure(
      () => {},
      new RegExp(`You wrote: ${second}[\\s\\S]*Enter send`),
    );
    await settle();
    result.sessionPicker = await measure(
      () => terminal.write("\x0f"),
      /Resume ↵/,
    );
    await settle();
    // Filter to the earlier session; attached hosts list every client's sessions.
    terminal.write(first);
    await settle();
    result.sessionSwitch = await measure(
      () => terminal.write("\r"),
      new RegExp(`You wrote: ${first}`),
    );
    await settle();
    result.modelPanel = await measure(
      () => terminal.write("/model\r"),
      /Cancel Esc/,
    );
    await settle();
    terminal.write("\x1b");
    await settle(300);
    result.resize = await measure(() => terminal.resize(60, 18), /Enter send/);
    await settle();
    result.resize = Math.max(
      result.resize,
      await measure(() => terminal.resize(100, 30), /Enter send/),
    );
    return result;
  } finally {
    terminal.kill();
  }
}

async function startHost(entryPath, hostHome) {
  const host = spawnProcess(
    process.execPath,
    [entryPath, "--host", "--demo", "--home", hostHome],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  await new Promise((done, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(Error(`Host did not start:\n${output.slice(-1000)}`)),
      10000,
    );
    host.stderr.on("data", (chunk) => {
      output = (output + chunk).slice(-8192);
      if (output.includes("shared host ready:")) {
        clearTimeout(timer);
        done();
      }
    });
    host.once("exit", (code) => {
      clearTimeout(timer);
      reject(Error(`Host exited (${code}):\n${output.slice(-1000)}`));
    });
  });
  return {
    async stop() {
      if (host.exitCode !== null || host.signalCode !== null) return;
      const exited = once(host, "exit");
      host.kill("SIGTERM");
      const deadline = setTimeout(() => host.kill("SIGKILL"), 6000);
      try {
        await exited;
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

export function evaluate(metrics, baseline) {
  const checks = {};
  for (const [name, value] of Object.entries(metrics)) {
    const reference = baseline?.metrics?.[name];
    if (reference === undefined) continue;
    const factor = name.endsWith("P50Ms") ? UX_TOLERANCE.p50 : UX_TOLERANCE.p95;
    const max = Math.max(reference * factor, reference + UX_TOLERANCE.floorMs);
    checks[name] = { value, reference, max, passed: value <= max };
  }
  return {
    passed: Object.values(checks).every((check) => check.passed),
    checks,
  };
}

export async function main() {
  const runs = integerSetting("OGMA_BENCH_RUNS", 10, process.env, 200);
  const check = process.argv.includes("--check");
  const freeze = process.argv.includes("--freeze");
  const entryPath = resolve("dist/ogma.mjs");
  const { bundleSha256 } = await benchmarkFingerprint();
  const modes = {};
  // OGMA_BENCH_UX_MODE=standalone|attached measures one mode while profiling.
  const only = process.env.OGMA_BENCH_UX_MODE;
  for (const attached of [false, true]) {
    if (only && only !== (attached ? "attached" : "standalone")) continue;
    const samples = [];
    // One warmup per mode, then measured runs. Every sample gets a fresh data
    // home and, when attached, its own ready host (host startup is not timed).
    for (let i = 0; i <= runs; i++) {
      const sample = await withBenchmarkHome(async (home) => {
        const host = attached ? await startHost(entryPath, home) : undefined;
        try {
          return await sampleOnce({
            entryPath,
            attached,
            home,
            hostHome: home,
            index: i,
          });
        } finally {
          await host?.stop();
        }
      });
      if (i > 0) samples.push(sample);
    }
    modes[attached ? "attached" : "standalone"] = samples;
  }
  const metrics = {};
  for (const [mode, samples] of Object.entries(modes))
    for (const action of UX_ACTIONS) {
      const values = samples.map((sample) => sample[action]);
      metrics[`${mode}.${action}.P50Ms`] = percentile(values, 0.5);
      metrics[`${mode}.${action}.P95Ms`] = percentile(values, 0.95);
    }
  const baseline = freeze
    ? undefined
    : await readFile(BASELINE_PATH, "utf8")
        .then(JSON.parse)
        .catch(() => undefined);
  const budget = evaluate(metrics, baseline);
  const report = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    environment: environment(),
    bundleSha256,
    runs,
    metrics,
    budget,
    samples: modes,
    limitations: [
      "Offline demo model; no provider request. replyComplete is the demo's local stream, not a real first token.",
      "Each value is PTY write (or resize) to the first output containing the answering text; not physical display pixels.",
      "Attached samples each start their own ready host first; host startup is not timed.",
      "No approval-panel timing: the demo model never calls tools.",
    ],
  };
  await saveReport(
    process.env.OGMA_BENCH_OUTPUT ?? "artifacts/benchmark-ux.json",
    report,
  );
  if (freeze)
    await saveReport(BASELINE_PATH, {
      frozenAt: report.measuredAt,
      environment: report.environment,
      bundleSha256,
      runs,
      metrics,
    });
  console.log(JSON.stringify({ metrics, budget }, null, 2));
  if (check && !baseline) {
    console.error(`No baseline at ${BASELINE_PATH}; run with --freeze first.`);
    process.exitCode = 1;
  } else if (check && !budget.passed) process.exitCode = 1;
}

if (isMain(import.meta.url)) await main();
