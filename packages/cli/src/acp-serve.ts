// `ogma --acp`: one stdio endpoint for both Agent Client Protocol versions.
// The official SDK's protocol router reads the client's `initialize` and hands
// the connection to the implementation for the negotiated version: ACP v1 is
// the hand-written server in acp.ts, unchanged; ACP v2 is acp-v2.ts.
//
// The router answers requests sent before `initialize` with -32600 and a JSON
// array (a batch) with a single -32600, for v1 clients too.
import { PassThrough, Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { RuntimeOptions } from "@ogma/runtime";
import { errorMessage } from "@ogma/core/util";
import { createAcpV2Agent } from "./acp-v2.ts";

export type AcpTransport = {
  input: Readable;
  output: Writable;
  error: Writable;
};

/**
 * The v1 server as a router implementation: messages from the router become
 * the JSON lines serveAcp reads, and its JSON lines become messages again.
 */
export function v1Connector(
  options: Omit<RuntimeOptions, "approve">,
  error: Writable,
): acp.AgentConnector {
  return {
    connect(stream) {
      const input = new PassThrough();
      const output = new PassThrough();
      const writer = stream.writable.getWriter();
      let rest = "";
      output.on("data", (chunk: Buffer) => {
        rest += chunk.toString("utf8");
        const lines = rest.split("\n");
        rest = lines.pop()!;
        for (const line of lines)
          if (line.trim())
            void writer
              .write(JSON.parse(line) as acp.AnyMessage)
              .catch(() => {});
      });
      void (async () => {
        const reader = stream.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            input.write(JSON.stringify(value) + "\n");
          }
        } catch {
          // The connection ended; serveAcp stops at the end of its input.
        } finally {
          input.end();
        }
      })();
      const closed = import("./acp.ts")
        .then(({ serveAcp }) => serveAcp(options, { input, output, error }))
        .finally(() => void writer.close().catch(() => {}));
      return { closed };
    },
  };
}

/**
 * The bytes of `input` as a web stream that never pauses it.
 * With `Readable.toWeb`, Bun 1.4.5 on a busy machine sometimes left a
 * request unread in stdin, and the client waited for its answer forever;
 * Node did not. `toWeb` pauses and resumes its source around the chunks,
 * the likely cause, so this only listens. What queues here is what the
 * client has sent and Ogma has not read yet.
 */
export function flowingInput(input: Readable): ReadableStream<Uint8Array> {
  let ended = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const end = (error?: Error) => {
        if (ended) return;
        ended = true;
        if (error) controller.error(error);
        else controller.close();
      };
      input.on("data", (chunk: Uint8Array | string) => {
        if (ended) return;
        controller.enqueue(
          typeof chunk === "string" ? Buffer.from(chunk) : chunk,
        );
      });
      input.once("end", () => end());
      input.once("close", () => end());
      input.once("error", end);
    },
    cancel() {
      ended = true;
      input.destroy();
    },
  });
}

export async function serveAcpRouter(
  options: Omit<RuntimeOptions, "approve">,
  transport: AcpTransport = {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
  },
) {
  process.env.OGMA_INLINE_STORAGE ??= "1";
  const log = (text: string) => transport.error.write(`ogma acp: ${text}\n`);
  const v2 = createAcpV2Agent(options, log);
  const bunGC = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
  const gcTimer = bunGC ? setTimeout(() => bunGC(true), 600) : undefined;
  gcTimer?.unref?.();
  const stream = acp.ndJsonStream(
    Writable.toWeb(transport.output) as WritableStream<Uint8Array>,
    flowingInput(transport.input),
  );
  const connection = acp
    .agentProtocolRouter()
    .withV1(v1Connector(options, transport.error))
    .withV2(v2.app)
    .connect(stream);
  try {
    await connection.closed;
  } catch (error) {
    log(errorMessage(error));
  } finally {
    await v2.close();
  }
}
