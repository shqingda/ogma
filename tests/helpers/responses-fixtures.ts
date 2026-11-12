// Fixtures for parity tests of OpenAI Responses transports: a local server
// that records each request and replies with a scripted event stream, builders
// for the stream's events, and helpers that normalize a finished turn.
import { trackServer } from "./pi-recording.ts";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { expect } from "vitest";
import type {
  AssistantMessage,
  ToolDefinition,
  TranscriptMessage,
  TransportEvent,
} from "../../packages/provider/src/types.ts";

export type Reply = (res: ServerResponse) => void;
export type Captured = { url: string; headers: IncomingHttpHeaders; body: any };

const servers: ReturnType<typeof createServer>[] = [];

/** Closes every server the test started; call from afterEach. */
export async function closeServers() {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
}

export async function server(reply: Reply) {
  const captured: Captured[] = [];
  trackServer(captured);
  const instance = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    captured.push({
      url: req.url!,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    reply(res);
  });
  servers.push(instance);
  await new Promise<void>((resolve) =>
    instance.listen(0, "127.0.0.1", resolve),
  );
  const address = instance.address();
  if (!address || typeof address === "string") throw Error("no port");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, captured };
}

/** A Responses event stream: each event is sent with its type as the SSE event name. */
export const sse =
  (...events: (Record<string, unknown> | string)[]): Reply =>
  (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of events)
      res.write(
        typeof event === "string"
          ? event
          : `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    res.end();
  };

export const usage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 200 },
  output_tokens: 300,
  output_tokens_details: { reasoning_tokens: 120 },
  total_tokens: 1500,
};
export const created = { type: "response.created", response: { id: "resp_1" } };
export const completed = (extra: Record<string, unknown> = {}) => ({
  type: "response.completed",
  response: { id: "resp_1", status: "completed", usage, ...extra },
});
export const message = (index: number, text: string, id = `msg_${index}`) => [
  {
    type: "response.output_item.added",
    output_index: index,
    item: { type: "message", id, role: "assistant", content: [] },
  },
  { type: "response.output_text.delta", output_index: index, delta: text },
  {
    type: "response.output_item.done",
    output_index: index,
    item: {
      type: "message",
      id,
      role: "assistant",
      content: [{ type: "output_text", text }],
    },
  },
];
export const reasoning = (index: number, summary: string) => [
  {
    type: "response.output_item.added",
    output_index: index,
    item: { type: "reasoning", id: `rs_${index}`, summary: [] },
  },
  {
    type: "response.reasoning_summary_text.delta",
    output_index: index,
    delta: summary,
  },
  { type: "response.reasoning_summary_part.done", output_index: index },
  {
    type: "response.output_item.done",
    output_index: index,
    item: {
      type: "reasoning",
      id: `rs_${index}`,
      summary: [{ type: "summary_text", text: summary }],
      encrypted_content: "opaque",
    },
  },
];
export const call = (index: number, name: string, args: string) => [
  {
    type: "response.output_item.added",
    output_index: index,
    item: {
      type: "function_call",
      id: `fc_${index}`,
      call_id: `call_${index}`,
      name,
      arguments: "",
    },
  },
  {
    type: "response.function_call_arguments.delta",
    output_index: index,
    delta: args.slice(0, 5),
  },
  {
    type: "response.function_call_arguments.delta",
    output_index: index,
    delta: args.slice(5),
  },
  {
    type: "response.function_call_arguments.done",
    output_index: index,
    arguments: args,
  },
  {
    type: "response.output_item.done",
    output_index: index,
    item: {
      type: "function_call",
      id: `fc_${index}`,
      call_id: `call_${index}`,
      name,
      arguments: args,
    },
  },
];

export type Turn = {
  deltas: string[];
  end: { type: string; reason: string; message: AssistantMessage };
};

/**
 * The turn's deltas and end, with its timing zeroed. `timed` requires a
 * duration: Ogma always reports one, while pi-ai leaves it out when a
 * failure's message was made in an earlier millisecond than its stream.
 */
export function settle(events: TransportEvent[], timed = true): Turn {
  const deltas: string[] = [];
  let end: Turn["end"] | undefined;
  for (const event of events) {
    if (event.type === "text_delta") deltas.push(`text:${event.delta}`);
    else if (event.type === "thinking_delta")
      deltas.push(`thinking:${event.delta}`);
    else if (event.type === "done")
      end = { type: "done", reason: event.reason, message: event.message };
    else end = { type: "error", reason: event.reason, message: event.error };
  }
  if (!end) throw Error("turn did not end");
  if (timed) expect(end.message.durationMs).toBeTypeOf("number");
  return {
    deltas,
    end: { ...end, message: { ...end.message, timestamp: 0, durationMs: 0 } },
  };
}

export const user = (text: string, timestamp = 1): TranscriptMessage => ({
  role: "user",
  content: text,
  timestamp,
});
export const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export const tools: ToolDefinition[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "shell",
    description: "Run a command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
    },
  },
];
