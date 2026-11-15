import { afterEach, expect, it } from "vitest";
import { withFallback } from "../packages/core/src/fallback.ts";
import { FallbackConfig } from "../packages/runtime/src/index.ts";
import { createProvider } from "../packages/provider/src/index.ts";
import { InMemoryCredentialStore } from "../packages/provider/src/types.ts";
import type {
  ProviderAdapter,
  ProviderEvent,
} from "../packages/core/src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function adapter(
  id: string,
  behaviour: "ok" | "unavailable" | "invalid" | "midway",
  contextWindow = 100000,
): ProviderAdapter & { calls: number } {
  const self = {
    id,
    model: "m",
    contextWindow,
    calls: 0,
    async *stream(): AsyncGenerator<ProviderEvent> {
      self.calls++;
      if (behaviour === "midway") {
        yield { type: "text", text: "partial" };
        throw Object.assign(Error("dropped"), { unavailable: true });
      }
      if (behaviour === "unavailable")
        throw Object.assign(Error(`${id} overloaded`), { unavailable: true });
      if (behaviour === "invalid") throw Error(`${id} bad request`);
      yield {
        type: "done",
        message: { role: "assistant", text: id, timestamp: 1 },
        usage: { input: 1, output: 1, cost: 0 },
      };
    },
  };
  return self;
}

const run = async (provider: ProviderAdapter) => {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream({
    system: "",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
  }))
    events.push(event);
  return events;
};

it("moves to the next model when one is unavailable", async () => {
  const small = adapter("small", "ok", 1000);
  const backup = adapter("backup", "ok");
  const events = await run(
    withFallback(adapter("main", "unavailable"), [
      async () => small,
      async () => backup,
    ]),
  );
  expect(small.calls).toBe(0);
  expect(events.at(-1)).toMatchObject({
    type: "done",
    message: { text: "backup" },
    answeredBy: "backup/m",
  });
});

it("keeps errors that another model would hit too, and partial replies", async () => {
  const backup = adapter("backup", "ok");
  await expect(
    run(withFallback(adapter("main", "invalid"), [async () => backup])),
  ).rejects.toThrow("main bad request");
  await expect(
    run(withFallback(adapter("main", "midway"), [async () => backup])),
  ).rejects.toThrow("dropped");
  expect(backup.calls).toBe(0);
  await expect(
    run(
      withFallback(adapter("main", "unavailable"), [
        async () => adapter("b", "unavailable"),
        async () => {
          throw Error("no key");
        },
      ]),
    ),
  ).rejects.toThrow(
    /Every configured model failed:\nmain\/m: main overloaded\nb\/m: b overloaded\nfallback 2: no key/,
  );
});

it("marks overload and network failures from a real transport", async () => {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai", async () => ({
    type: "api_key",
    key: "sk-test",
  }));
  const provider = await createProvider({
    provider: "openai",
    model: "gpt-5",
    credentials,
  });
  for (const [respond, expected] of [
    [() => new Response("{}", { status: 503 }), true],
    [() => new Response("{}", { status: 400 }), false],
    [
      () => {
        throw new TypeError("fetch failed");
      },
      true,
    ],
  ] as const) {
    globalThis.fetch = (async () => respond()) as typeof fetch;
    const error = await run(provider).catch((e) => e);
    expect(error.unavailable, error.message).toBe(expected);
  }
});

it("validates fallback names from config.json", () => {
  expect(FallbackConfig.parse(["openai/gpt-5"])).toEqual(["openai/gpt-5"]);
  expect(() => FallbackConfig.parse(["gpt-5"])).toThrow();
  expect(() => FallbackConfig.parse(Array(5).fill("a/b"))).toThrow();
});
