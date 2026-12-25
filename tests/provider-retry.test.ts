// Sending a failed model request again, and noticing one that went silent.
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { withFallback } from "../packages/core/src/fallback.ts";
import { RETRY_LIMITS, withRetry } from "../packages/core/src/retry.ts";
import type {
  ProviderAdapter,
  ProviderEvent,
} from "../packages/core/src/types.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import { STREAM_LIMITS } from "../packages/provider/src/transport/http.ts";

const servers: Server[] = [];
const streamLimits = { ...STREAM_LIMITS };
afterEach(async () => {
  Object.assign(STREAM_LIMITS, streamLimits);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

const fast = { ...RETRY_LIMITS, firstDelayMs: 1, maxDelayMs: 4 };
const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const answer: RequestListener = (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(chunk({ content: "hello" }) + chunk({}, "stop") + "data: [DONE]\n\n");
};

/** A server whose nth request gets the nth handler, the last one repeating. */
async function serve(...handlers: RequestListener[]) {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    handlers[Math.min(requests++, handlers.length - 1)]!(req, res);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const provider = await createProvider({
    provider: "local",
    model: "m",
    apiKey: "k",
    contextWindow: 32000,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  });
  return { provider, requests: () => requests };
}
const fail =
  (
    status: number,
    message = "busy",
    headers: Record<string, string> = {},
  ): RequestListener =>
  (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify({ error: { message } }));
  };

async function run(
  provider: ProviderAdapter,
  signal = new AbortController().signal,
) {
  const events: ProviderEvent[] = [];
  let error: Error | undefined;
  try {
    for await (const event of provider.stream({
      system: "",
      messages: [{ role: "user", text: "hi", timestamp: 1 }],
      tools: [],
      signal,
    }))
      events.push(event);
  } catch (caught) {
    error = caught as Error;
  }
  return {
    events,
    error,
    text: events.map((e) => (e.type === "text" ? e.text : "")).join(""),
    retries: events.filter((e) => e.type === "retry"),
  };
}

it("asks again after passing failures and says so", async () => {
  const { provider, requests } = await serve(fail(503), fail(429), answer);
  const result = await run(withRetry(provider, fast));
  expect(result.error).toBeUndefined();
  expect(result.text).toBe("hello");
  expect(requests()).toBe(3);
  expect(result.retries).toMatchObject([
    { attempt: 1, delayMs: 1, error: expect.stringContaining("busy") },
    { attempt: 2, delayMs: 2 },
  ]);
});

it("gives up after its attempts", async () => {
  const { provider, requests } = await serve(fail(503));
  expect((await run(withRetry(provider, fast))).error?.message).toContain(
    "busy",
  );
  expect(requests()).toBe(1 + fast.attempts);
});

it.each([
  ["bad request", 400, "bad"],
  ["bad key", 401, "bad"],
  ["used-up quota", 429, "You exceeded your current quota"],
])("does not repeat a %s", async (_name, status, message) => {
  const { provider, requests } = await serve(fail(status, message), answer);
  expect((await run(withRetry(provider, fast))).error).toBeDefined();
  expect(requests()).toBe(1);
});

it("follows a short retry-after and refuses a long one", async () => {
  const short = await serve(
    fail(429, "busy", { "retry-after": "0.02" }),
    answer,
  );
  expect((await run(withRetry(short.provider, fast))).retries).toMatchObject([
    { delayMs: 20 },
  ]);
  const long = await serve(
    fail(429, "busy", { "retry-after": "3600" }),
    answer,
  );
  expect((await run(withRetry(long.provider, fast))).error?.message).toContain(
    "wait 3600 s",
  );
  expect(long.requests()).toBe(1);
});

it("stops waiting when the turn is stopped", async () => {
  const { provider, requests } = await serve(fail(503));
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  const began = Date.now();
  expect((await run(withRetry(provider), stop.signal)).error).toBeDefined();
  expect(Date.now() - began).toBeLessThan(900);
  expect(requests()).toBe(1);
});

it("treats a silent reply as failed", async () => {
  STREAM_LIMITS.silenceMs = 40;
  const silent: RequestListener = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ role: "assistant" }));
  };
  const quiet = await serve(silent, answer);
  const result = await run(withRetry(quiet.provider, fast));
  expect(result.text).toBe("hello");
  expect(result.retries).toMatchObject([
    { error: expect.stringContaining("stopped responding") },
  ]);

  // Text already said is not said again.
  const midway = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ content: "half" }));
  }, answer);
  const cut = await run(withRetry(midway.provider, fast));
  expect(cut.text).toBe("half");
  expect(cut.error?.message).toContain("stopped responding");
  expect(midway.requests()).toBe(1);
});

it("does not take keepalives for an answer", async () => {
  STREAM_LIMITS.silenceMs = 200;
  STREAM_LIMITS.contentMs = 120;
  const { provider } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(() => res.write(": ping\n\n"), 20);
    res.on("close", () => clearInterval(timer));
  }, answer);
  const result = await run(withRetry(provider, fast));
  expect(result.retries).toMatchObject([
    { error: expect.stringContaining("no content") },
  ]);
  expect(result.text).toBe("hello");
});

it("retries before moving to a fallback model", async () => {
  const { provider, requests } = await serve(fail(503));
  const backup = await serve(answer);
  const result = await run(
    withFallback(withRetry(provider, fast), [async () => backup.provider]),
  );
  expect(result.text).toBe("hello");
  expect(requests()).toBe(1 + fast.attempts);
});
