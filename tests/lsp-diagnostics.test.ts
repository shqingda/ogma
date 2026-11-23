import { it, expect, afterEach, vi } from "vitest";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDiagnostics } from "../packages/tools/src/lsp.ts";

// A language server that reports an error for each "BAD" and a warning for each "WARN".
const fakeServer = String.raw`
let buffer = Buffer.alloc(0);
const send = (message) => {
  const text = JSON.stringify(message);
  process.stdout.write("Content-Length: " + Buffer.byteLength(text) + "\r\n\r\n" + text);
};
process.stdin.on("data", (data) => {
  buffer = Buffer.concat([buffer, data]);
  for (;;) {
    const split = buffer.indexOf("\r\n\r\n");
    if (split < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, split).toString())[1]);
    if (buffer.length < split + 4 + length) return;
    const message = JSON.parse(buffer.subarray(split + 4, split + 4 + length).toString());
    buffer = buffer.subarray(split + 4 + length);
    handle(message);
  }
});
function handle(message) {
  if (message.method === "initialize")
    return send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
  if (message.method === "textDocument/didOpen" || message.method === "textDocument/didChange") {
    const doc = message.params.textDocument;
    const text = doc.text ?? message.params.contentChanges[0].text;
    const diagnostics = text.split("\n").flatMap((line, i) => {
      const at = (word) => ({ start: { line: i, character: line.indexOf(word) }, end: { line: i, character: line.indexOf(word) + word.length } });
      return line.includes("BAD")
        ? [{ range: at("BAD"), severity: 1, message: "BAD is not allowed", source: "fake" }]
        : line.includes("WARN")
          ? [{ range: at("WARN"), severity: 2, message: "careful" }]
          : [];
    });
    return send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: doc.uri, version: doc.version, diagnostics } });
  }
  if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: null });
}
`;

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});

async function workspace(
  permissionMode: "ask" | "full",
  approve: () => Promise<boolean>,
) {
  const { Runtime } = await import("../packages/runtime/src/index.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-lsp-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "work");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(join(root, "server.mjs"), fakeServer);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      lspServers: {
        fake: {
          command: process.execPath,
          args: [join(root, "server.mjs")],
          extensions: [".fake"],
        },
      },
    }),
  );
  const runtime = await Runtime.open({
    home,
    cwd,
    demo: true,
    permissionMode,
    approve,
  });
  cleanup.unshift(() => runtime.close());
  const agent = await runtime.agent(await runtime.session());
  const call = (name: string, args: Record<string, unknown>) =>
    agent.invoke(name, args, new AbortController().signal);
  return { cwd, call };
}

it("reports the language server's diagnostics after write_file and edit_file", async () => {
  const { call } = await workspace("full", async () => true);
  const written = await call("write_file", {
    path: "main.fake",
    content: "ok\nthis is BAD\nWARN here\n",
  });
  expect(written.isError).toBeFalsy();
  expect(written.text).toContain(
    "LSP diagnostics for main.fake (fake): 1 error, 1 warning",
  );
  expect(written.text).toContain("2:9 error: BAD is not allowed [fake]");
  expect(written.text).toContain("3:1 warning: careful");
  const edited = await call("edit_file", {
    path: "main.fake",
    edits: [
      { oldText: "BAD", newText: "fine" },
      { oldText: "WARN", newText: "calm" },
    ],
  });
  expect(edited.text).toContain(
    "LSP diagnostics for main.fake (fake): no problems",
  );
  // Files without a configured server are left alone.
  const other = await call("write_file", { path: "notes.txt", content: "BAD" });
  expect(other.text).not.toContain("LSP");
});

it("asks once to start the server and stops asking in that session after a refusal", async () => {
  const approve = vi.fn(async () => false);
  const { call } = await workspace("ask", approve);
  for (const content of ["BAD", "still BAD"]) {
    const result = await call("write_file", {
      path: "main.fake",
      content,
      ...(content === "BAD" ? {} : { expected: "BAD" }),
    });
    expect(result.isError).toBeFalsy();
    expect(result.text).not.toContain("LSP");
  }
  const asked = approve.mock.calls.filter(
    ([request]: any) => request.tool === "lsp_start",
  );
  expect(asked).toHaveLength(1);
});

it("summarizes many diagnostics without listing info and hints", () => {
  const text = formatDiagnostics("a.ts", "ts", [
    ...Array.from({ length: 25 }, (_, i) => ({
      range: { start: { line: i, character: 0 } },
      severity: 1,
      message: `error ${i}\nsecond line`,
    })),
    { severity: 3, message: "info" },
    { severity: 4, message: "hint" },
  ]);
  expect(text).toContain("25 errors, 2 info/hint");
  expect(text).toContain("… 5 more");
  expect(text).not.toContain("second line");
  expect(text).not.toMatch(/info:|hint:/);
});
