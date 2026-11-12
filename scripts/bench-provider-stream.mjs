// Run with: node --import tsx scripts/bench-provider-stream.mjs [--check]
//
// Per-chunk cost of turning a Chat Completions SSE response into a finished
// assistant turn: pi-ai 1.5.2 (OpenAI SDK) against Ogma's own transport, on
// the same in-memory responses. `fetch` is stubbed, so there is no network or
// server time in the numbers; each response is delivered as one read per
// chunk, or as a single burst. With --check, Ogma's p50 and p95 must not be
// slower than pi-ai's beyond measurement noise.
import { createModels } from "@earendil-works/pi-ai/models";
import {
  compatibleEndpointProvider,
  endpointModel,
} from "../packages/provider-pi/src/endpoint.ts";
import { streamEndpoint } from "../packages/provider-pi/src/index.ts";
import {
  environment,
  isMain,
  percentile,
  saveReport,
} from "./bench-support.mjs";

/** Ogma may be this much slower than pi-ai before --check fails (noise). */
const TOLERANCE = { p50: 1.1, p95: 1.25 };
const encoder = new TextEncoder();

const chunk = (delta, finish = null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-bench",
    object: "chat.completion.chunk",
    created: 1,
    model: "bench",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

/** SSE texts for one response: `count` content chunks, or tool-argument chunks. */
function response(count, kind) {
  const parts = [];
  if (kind === "tool")
    parts.push(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "write", arguments: '{"text":"' },
          },
        ],
      }),
    );
  for (let i = 0; i < count; i++) {
    const words = `word${i} and some more streamed text, `;
    parts.push(
      kind === "tool"
        ? chunk({ tool_calls: [{ index: 0, function: { arguments: words } }] })
        : chunk({ content: words }),
    );
  }
  if (kind === "tool")
    parts.push(
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }),
    );
  parts.push(chunk({}, kind === "tool" ? "tool_calls" : "stop"));
  parts.push("data: [DONE]\n\n");
  return parts.map((part) => encoder.encode(part));
}

function stubFetch(parts, burst) {
  return async () => {
    const reads = burst ? [concat(parts)] : parts;
    let index = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (index < reads.length) controller.enqueue(reads[index++]);
        else controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const model = endpointModel({
  provider: "local",
  model: "bench",
  baseUrl: "http://bench.invalid/v1",
});
const context = {
  systemPrompt: "sys",
  messages: [{ role: "user", content: "go", timestamp: 1 }],
};
const tools = [
  {
    name: "write",
    description: "Write",
    parameters: { type: "object", properties: { text: { type: "string" } } },
  },
];

async function runPi(models) {
  const stream = models.streamSimple(
    model,
    { ...context, tools },
    { maxTokens: 4096 },
  );
  for await (const event of stream) {
    if (event.type === "error") throw Error(event.error.errorMessage);
    if (event.type === "done") return event.message;
  }
}

async function runOgma() {
  for await (const event of streamEndpoint({
    model,
    ...context,
    tools,
    maxTokens: 4096,
    speed: false,
  })) {
    if (event.type === "error") throw Error(event.error.errorMessage);
    if (event.type === "done") return event.message;
  }
}

export async function runProviderStreamBench({
  samples = 40,
  warmup = 10,
} = {}) {
  const models = createModels();
  models.setProvider(await compatibleEndpointProvider(model));
  const transports = { pi: () => runPi(models), ogma: runOgma };
  const workloads = [
    { name: "text-100", count: 100, kind: "text", burst: false },
    { name: "text-1000", count: 1000, kind: "text", burst: false },
    { name: "text-1000-burst", count: 1000, kind: "text", burst: true },
    { name: "tool-1000", count: 1000, kind: "tool", burst: false },
  ];
  const realFetch = globalThis.fetch;
  const results = {};
  try {
    for (const workload of workloads) {
      const parts = response(workload.count, workload.kind);
      globalThis.fetch = stubFetch(parts, workload.burst);
      const times = { pi: [], ogma: [] };
      const [a, b] = [await transports.pi(), await transports.ogma()];
      if (JSON.stringify(a.content) !== JSON.stringify(b.content))
        throw Error(`${workload.name}: transports disagree`);
      // Interleave the two so drift in the machine's state hits both alike.
      for (let i = 0; i < warmup + samples; i++) {
        for (const name of i % 2 ? ["pi", "ogma"] : ["ogma", "pi"]) {
          const start = performance.now();
          await transports[name]();
          const perChunkUs =
            ((performance.now() - start) * 1000) / parts.length;
          if (i >= warmup) times[name].push(perChunkUs);
        }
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
  } finally {
    globalThis.fetch = realFetch;
  }
  return results;
}

const round = (value) => Math.round(value * 100) / 100;

export function evaluate(results) {
  const failures = [];
  for (const [workload, { pi, ogma }] of Object.entries(results))
    for (const stat of ["p50", "p95"])
      if (ogma[stat] > pi[stat] * TOLERANCE[stat])
        failures.push(
          `${workload} ${stat}: ogma ${ogma[stat]} µs/chunk > pi-ai ${pi[stat]} µs/chunk × ${TOLERANCE[stat]}`,
        );
  return failures;
}

if (isMain(import.meta.url)) {
  const check = process.argv.includes("--check");
  const results = await runProviderStreamBench();
  console.log(
    "µs per chunk     pi-ai p50/p95      ogma p50/p95      speed-up (p50)",
  );
  for (const [workload, { pi, ogma }] of Object.entries(results))
    console.log(
      `${workload.padEnd(16)} ${`${pi.p50} / ${pi.p95}`.padEnd(18)} ${`${ogma.p50} / ${ogma.p95}`.padEnd(17)} ${(pi.p50 / ogma.p50).toFixed(2)}×`,
    );
  await saveReport(
    process.env.OGMA_PROVIDER_BENCH_OUTPUT ??
      "artifacts/benchmark-provider-stream.json",
    { environment: environment(), results },
  );
  const failures = evaluate(results);
  for (const failure of failures) console.error(`FAIL ${failure}`);
  if (check && failures.length) process.exit(1);
}
