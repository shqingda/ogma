// `ogma --acp`: one stdio endpoint for both Agent Client Protocol versions.
// The official SDK's protocol router reads the client's `initialize` and hands
// the connection to the implementation for the negotiated version: ACP v1 is
// the hand-written server in acp.ts, unchanged; ACP v2 is acp-v2.ts.
//
// The router answers requests sent before `initialize` with -32600 and a JSON
// array (a batch) with a single -32600, for v1 clients too.
import { PassThrough, Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { RuntimeOptions } from "../../../packages/runtime/src/index.ts";
import { errorMessage } from "../../core/src/util.ts";
import { serveAcp } from "./acp.ts";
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
      const closed = serveAcp(options, { input, output, error }).finally(
        () => void writer.close().catch(() => {}),
      );
      return { closed };
    },
  };
}

export async function serveAcpRouter(
  options: Omit<RuntimeOptions, "approve">,
  transport: AcpTransport = {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
  },
) {
  const log = (text: string) => transport.error.write(`ogma acp: ${text}\n`);
  const v2 = createAcpV2Agent(options, log);
  const stream = acp.ndJsonStream(
    Writable.toWeb(transport.output) as WritableStream<Uint8Array>,
    Readable.toWeb(transport.input) as ReadableStream<Uint8Array>,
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
