// Ogma's own provider transport pieces: the SSE parser and the retry policy.
import { describe, expect, it } from "vitest";
import {
  SseParser,
  readServerSentEvents,
} from "../packages/provider-pi/src/transport/sse.ts";
import {
  AbortedError,
  ProviderError,
  postJson,
  withRetries,
} from "../packages/provider-pi/src/transport/http.ts";

const parseAll = (...pieces: string[]) => {
  const parser = new SseParser();
  return pieces.flatMap((piece) => parser.push(piece));
};

describe("SseParser", () => {
  it("handles every line ending, split anywhere", () => {
    const text =
      "event: a\ndata: 1\n\ndata: 2\r\ndata: 3\r\n\r\n: comment\rdata:4\r\r\n";
    const expected = [
      { event: "a", data: "1" },
      { event: null, data: "2\n3" },
      { event: null, data: "4" },
    ];
    expect(parseAll(text)).toEqual(expected);
    for (let cut = 1; cut < text.length; cut++)
      expect(parseAll(text.slice(0, cut), text.slice(cut))).toEqual(expected);
    expect(parseAll(...text)).toEqual(expected);
  });

  it("keeps a long line split over many pieces", () => {
    const long = "x".repeat(100_000);
    const pieces = [`data: ${long}`.match(/.{1,997}/gs)!, "\n\n"].flat();
    expect(parseAll(...pieces)).toEqual([{ event: null, data: long }]);
  });

  it("treats a final carriage return as a line ending", async () => {
    const body = new Response("data: last\r\r").body!;
    const events = [];
    for await (const event of readServerSentEvents(body)) events.push(event);
    expect(events).toEqual([{ event: null, data: "last" }]);
  });

  it("drops an event left open at the end of the stream", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: done\n\ndata: open"));
        controller.close();
      },
    });
    const events = [];
    for await (const event of readServerSentEvents(body)) events.push(event);
    expect(events).toEqual([{ event: null, data: "done" }]);
  });

  it("decodes UTF-8 split across reads", async () => {
    const bytes = new TextEncoder().encode("data: 你好🌊\n\n");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const events = [];
    for await (const event of readServerSentEvents(body)) events.push(event);
    expect(events).toEqual([{ event: null, data: "你好🌊" }]);
  });
});

describe("withRetries", () => {
  const failing = (errors: unknown[]) => {
    let calls = 0;
    const request = async () => {
      const error = errors[calls++];
      if (error) throw error;
      return calls;
    };
    return { request, calls: () => calls };
  };
  const headers = (init: Record<string, string>) => new Headers(init);

  it("does not retry by default", async () => {
    const f = failing([new ProviderError("500 boom", 500)]);
    await expect(withRetries(f.request)).rejects.toThrow("500 boom");
    expect(f.calls()).toBe(1);
  });

  it("retries connection errors, 408, 409, 429 and 5xx", async () => {
    const errors = [408, 409, 429, 503].map(
      (status) =>
        new ProviderError(
          String(status),
          status,
          headers({ "retry-after-ms": "0" }),
        ),
    );
    const f = failing([new ProviderError("Connection error."), ...errors]);
    await expect(withRetries(f.request, { maxRetries: 5 })).resolves.toBe(6);
  });

  it("does not retry other client errors, and obeys x-should-retry", async () => {
    const bad = failing([new ProviderError("400", 400)]);
    await expect(withRetries(bad.request, { maxRetries: 3 })).rejects.toThrow(
      "400",
    );
    expect(bad.calls()).toBe(1);
    const forced = failing([
      new ProviderError(
        "400",
        400,
        headers({ "x-should-retry": "true", "retry-after": "0" }),
      ),
    ]);
    await expect(withRetries(forced.request, { maxRetries: 3 })).resolves.toBe(
      2,
    );
    const vetoed = failing([
      new ProviderError("503", 503, headers({ "x-should-retry": "false" })),
    ]);
    await expect(
      withRetries(vetoed.request, { maxRetries: 3 }),
    ).rejects.toThrow("503");
  });

  it("refuses a server delay above the limit", async () => {
    const f = failing([
      new ProviderError("429 slow", 429, headers({ "retry-after": "120" })),
    ]);
    await expect(withRetries(f.request, { maxRetries: 1 })).rejects.toThrow(
      "Server requested 120s retry delay (max: 60s). 429 slow",
    );
  });

  it("stops waiting when aborted", async () => {
    const controller = new AbortController();
    const f = failing([
      new ProviderError("429", 429, headers({ "retry-after": "30" })),
    ]);
    const pending = withRetries(f.request, {
      maxRetries: 1,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
  });
});

describe("postJson", () => {
  it("times out while waiting for headers", async () => {
    const fetch = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        ),
      );
    await expect(
      postJson({
        url: "http://x",
        headers: {},
        body: {},
        timeoutMs: 10,
        fetch: fetch as typeof globalThis.fetch,
      }),
    ).rejects.toThrow("Request timed out.");
  });

  it("keeps the body of a failed response", async () => {
    const fetch = async () =>
      new Response('{"error":{"message":"nope","code":"x"}}', { status: 401 });
    const error = await postJson({
      url: "http://x",
      headers: {},
      body: {},
      fetch,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      message: "401 nope",
      status: 401,
      body: { message: "nope", code: "x" },
    });
  });
});
