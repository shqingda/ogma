// Run with: node --import tsx scripts/bench-provider-stream.mjs [--check]
//
// Per-chunk cost of turning a streamed response into a finished assistant
// turn: pi-ai 1.5.2 (OpenAI, Anthropic and Google SDKs) against Ogma's own
// transports, on the same in-memory responses, for Chat Completions (custom
// endpoints), the Responses API (xAI), the Messages API (Anthropic) and the
// Gemini API (Google). `fetch` is stubbed, so there is no network or
// server time in the numbers; each response is delivered as one read per
// chunk, or as a single burst. With --check, Ogma's p50 and p95 must not be
// slower than pi-ai's beyond measurement noise.
import { createModels } from "@earendil-works/pi-ai/models";
import {
  compatibleEndpointProvider,
  endpointModel,
} from "../packages/provider-pi/src/endpoint.ts";
import { streamEndpoint } from "../packages/provider-pi/src/index.ts";
import { streamBuiltin } from "../packages/provider-pi/src/providers.ts";
import { InMemoryCredentialStore } from "../packages/provider-pi/src/types.ts";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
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

const event = (data) =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

/** Responses API events for one response: `count` text or tool-argument deltas. */
function responsesResponse(count, kind) {
  const item =
    kind === "tool"
      ? { type: "function_call", id: "fc_1", call_id: "call_1", name: "write" }
      : { type: "message", id: "msg_1", role: "assistant" };
  const parts = [
    event({ type: "response.created", response: { id: "resp_1" } }),
    event({
      type: "response.output_item.added",
      output_index: 0,
      item:
        kind === "tool" ? { ...item, arguments: "" } : { ...item, content: [] },
    }),
  ];
  let text = kind === "tool" ? '{"text":"' : "";
  if (kind === "tool")
    parts.push(
      event({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: text,
      }),
    );
  for (let i = 0; i < count; i++) {
    const words = `word${i} and some more streamed text, `;
    text += words;
    parts.push(
      event({
        type:
          kind === "tool"
            ? "response.function_call_arguments.delta"
            : "response.output_text.delta",
        output_index: 0,
        delta: words,
      }),
    );
  }
  if (kind === "tool") text += '"}';
  parts.push(
    event({
      type: "response.output_item.done",
      output_index: 0,
      item:
        kind === "tool"
          ? { ...item, arguments: text }
          : { ...item, content: [{ type: "output_text", text }] },
    }),
    event({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        usage: {
          input_tokens: 10,
          output_tokens: count,
          total_tokens: 10 + count,
        },
      },
    }),
  );
  return parts.map((part) => encoder.encode(part));
}

/** Messages API events for one response: `count` text or tool-argument deltas. */
function messagesResponse(count, kind) {
  const parts = [
    event({
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    }),
    event({
      type: "content_block_start",
      index: 0,
      content_block:
        kind === "tool"
          ? { type: "tool_use", id: "toolu_1", name: "write", input: {} }
          : { type: "text", text: "" },
    }),
  ];
  const delta = (words) =>
    event({
      type: "content_block_delta",
      index: 0,
      delta:
        kind === "tool"
          ? { type: "input_json_delta", partial_json: words }
          : { type: "text_delta", text: words },
    });
  if (kind === "tool") parts.push(delta('{"text":"'));
  for (let i = 0; i < count; i++)
    parts.push(delta(`word${i} and some more streamed text, `));
  if (kind === "tool") parts.push(delta('"}'));
  parts.push(
    event({ type: "content_block_stop", index: 0 }),
    event({
      type: "message_delta",
      delta: { stop_reason: kind === "tool" ? "tool_use" : "end_turn" },
      usage: { output_tokens: count },
    }),
    event({ type: "message_stop" }),
  );
  return parts.map((part) => encoder.encode(part));
}

/**
 * Gemini chunks for one response: `count` text deltas, or `count` function
 * calls (Gemini sends each call whole, never its arguments in pieces).
 */
function geminiResponse(count, kind) {
  const chunk = (parts, extra = {}) =>
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts }, index: 0, ...extra }],
      responseId: "resp_1",
    })}\r\n\r\n`;
  const parts = [];
  for (let i = 0; i < count; i++)
    parts.push(
      chunk([
        kind === "tool"
          ? {
              functionCall: {
                id: `call_${i}`,
                name: "write",
                args: { text: `word${i} and some more streamed text, ` },
              },
            }
          : { text: `word${i} and some more streamed text, ` },
      ]),
    );
  parts.push(
    `data: ${JSON.stringify({
      candidates: [
        { content: { role: "model", parts: [] }, finishReason: "STOP" },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: count,
        totalTokenCount: 10 + count,
      },
      responseId: "resp_1",
    })}\r\n\r\n`,
  );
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

const xaiModel = {
  ...xaiProvider()
    .getModels()
    .find((m) => m.id === "grok-4.3"),
  baseUrl: "http://bench.invalid/v1",
};
const xaiKey = { type: "api_key", key: "bench-key" };

const anthropicModel = {
  ...anthropicProvider()
    .getModels()
    .find((m) => m.id === "claude-sonnet-4-6"),
  baseUrl: "http://bench.invalid",
};
const anthropicKey = { type: "api_key", key: "bench-key" };

const geminiModel = {
  ...googleProvider()
    .getModels()
    .find((m) => m.id === "gemini-3-flash-preview"),
  baseUrl: "http://bench.invalid/v1beta",
};
const geminiKey = { type: "api_key", key: "bench-key" };

async function runPiBuiltin(models, builtinModel) {
  const stream = models.streamSimple(
    builtinModel,
    { ...context, tools },
    { maxTokens: 4096 },
  );
  for await (const event of stream) {
    if (event.type === "error") throw Error(event.error.errorMessage);
    if (event.type === "done") return event.message;
  }
}

async function runOgmaBuiltin(credentials, builtinModel) {
  for await (const event of streamBuiltin({
    model: builtinModel,
    ...context,
    tools,
    credentials,
    maxTokens: 4096,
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
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("xai", async () => xaiKey);
  await credentials.modify("anthropic", async () => anthropicKey);
  await credentials.modify("google", async () => geminiKey);
  const geminiModels = createModels({ credentials });
  geminiModels.setProvider(googleProvider());
  const xaiModels = createModels({ credentials });
  xaiModels.setProvider(xaiProvider());
  const anthropicModels = createModels({ credentials });
  anthropicModels.setProvider(anthropicProvider());
  const protocols = {
    chat: {
      build: response,
      pi: () => runPi(models),
      ogma: runOgma,
    },
    responses: {
      build: responsesResponse,
      pi: () => runPiBuiltin(xaiModels, xaiModel),
      ogma: () => runOgmaBuiltin(credentials, xaiModel),
    },
    messages: {
      build: messagesResponse,
      pi: () => runPiBuiltin(anthropicModels, anthropicModel),
      ogma: () => runOgmaBuiltin(credentials, anthropicModel),
    },
    gemini: {
      build: geminiResponse,
      pi: () => runPiBuiltin(geminiModels, geminiModel),
      ogma: () => runOgmaBuiltin(credentials, geminiModel),
    },
  };
  const workloads = [
    { name: "text-100", count: 100, kind: "text", burst: false },
    { name: "text-1000", count: 1000, kind: "text", burst: false },
    { name: "text-1000-burst", count: 1000, kind: "text", burst: true },
    { name: "tool-1000", count: 1000, kind: "tool", burst: false },
  ].flatMap((workload) =>
    Object.keys(protocols).map((protocol) => ({
      ...workload,
      protocol,
      name: `${protocol}/${workload.name}`,
    })),
  );
  const realFetch = globalThis.fetch;
  const results = {};
  try {
    for (const workload of workloads) {
      const transports = protocols[workload.protocol];
      const parts = transports.build(workload.count, workload.kind);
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
    "µs per chunk               pi-ai p50/p95      ogma p50/p95      speed-up (p50)",
  );
  for (const [workload, { pi, ogma }] of Object.entries(results))
    console.log(
      `${workload.padEnd(26)} ${`${pi.p50} / ${pi.p95}`.padEnd(18)} ${`${ogma.p50} / ${ogma.p95}`.padEnd(17)} ${(pi.p50 / ogma.p50).toFixed(2)}×`,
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
