import { it, expect } from "vitest";
import { createServer } from "node:http";
import { createProvider } from "../packages/provider/src/index.ts";

it("streams a custom endpoint through Ogma's Chat Completions transport", async () => {
  let request: any;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    request = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const base = {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "local-test",
    };
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as any).port;
    const provider = await createProvider({
      provider: "local",
      model: "local-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    const events = [];
    for await (const event of provider.stream({
      system: "test",
      messages: [{ role: "user", text: "Hi", timestamp: 1 }],
      tools: [],
      signal: AbortSignal.timeout(5000),
    }))
      events.push(event);
    expect(request.model).toBe("local-test");
    expect(
      events
        .filter((e) => e.type === "text")
        .map((e) => e.text)
        .join(""),
    ).toBe("Hello 你好");
    const done = events.find((e) => e.type === "done");
    expect(done).toMatchObject({
      message: { text: "Hello 你好" },
      truncated: true,
      usage: { input: 3, output: 4 },
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}, 10000);
