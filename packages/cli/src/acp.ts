// `ogma --acp`: the Agent Client Protocol over stdio, so that an editor such
// as Zed can drive Ogma. Each message is one line of JSON-RPC 2.0. Stdout
// carries only protocol messages; logs go to stderr.
//
// Supported: initialize, session/new, session/prompt, session/cancel, the
// session/update notifications for text, thinking and tool calls, and
// session/request_permission for Ogma's approval prompts. Each session/new
// starts a new Ogma session in the given workspace. session/load is not
// offered. MCP servers that the client sends are not connected; Ogma uses the
// servers in config.json (`ogma mcp add`).
//
// 导读：这是 ACP v1，单独一套实现，不与 acp-v2*.ts 共用代码，因为两版的消息和
// 回执时机都不同。`promptInput` 把客户端内容转成 Ogma 的输入，`sessionUpdate`
// 把 Ogma 事件翻译成通知，其余是方法分发。新功能加在 v2，这里只保持兼容。
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import metadata from "../../../package.json" with { type: "json" };
import { Runtime, type RuntimeOptions } from "@ogma/runtime";
import type { Agent } from "@ogma/core";
import type {
  AgentEvent,
  ApprovalAnswer,
  ImageInput,
  PermissionRequest,
  Session,
} from "@ogma/core/types";
import { errorMessage } from "@ogma/core/util";

export const ACP_PROTOCOL_VERSION = 1;
const MAX_LINE = 32 * 1024 * 1024;
const MAX_TOOL_TEXT = 20_000;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const invalid = (message: string) => new RpcError(-32602, message);

type AcpSession = {
  runtime: Runtime;
  session: Session;
  agent: Agent;
  /** Tool calls that started and have not ended, by call ID. */
  calls: Map<string, { name: string; args: Record<string, unknown> }>;
  running: boolean;
  cancelled: boolean;
  lastRun?: { status?: unknown; error?: unknown };
  unsubscribe: () => void;
};

/** ACP's tool kinds, so that the client can choose an icon. */
export function toolKind(name: string) {
  if (
    [
      "read_file",
      "list_files",
      "git_diff",
      "git_status",
      "terminal_read",
      "lsp",
      "list_jobs",
    ].includes(name)
  )
    return "read";
  if (name === "write_file" || name === "edit_file") return "edit";
  if (["search", "semantic_search", "tool_search"].includes(name))
    return "search";
  if (
    ["shell", "terminal_start", "terminal_send", "terminal_stop"].includes(name)
  )
    return "execute";
  if (name === "web_fetch") return "fetch";
  if (name === "submit_plan" || name === "update_plan_step") return "think";
  return "other";
}

function toolTitle(name: string, args: Record<string, unknown>) {
  const target = [args.path, args.command, args.url, args.pattern, args.query]
    .find((value) => typeof value === "string" && value.trim())
    ?.toString()
    .split("\n")[0];
  return (target ? `${name}: ${target}` : name).slice(0, 200);
}

function locations(cwd: string, args: Record<string, unknown>) {
  if (typeof args.path !== "string" || !args.path || args.path.startsWith("~"))
    return undefined;
  return [{ path: resolve(cwd, args.path) }];
}

function clip(text: string) {
  return text.length > MAX_TOOL_TEXT
    ? `${text.slice(0, MAX_TOOL_TEXT)}\n… ${text.length - MAX_TOOL_TEXT} more characters`
    : text;
}

type Block = {
  type?: unknown;
  text?: unknown;
  uri?: unknown;
  name?: unknown;
  data?: unknown;
  mimeType?: unknown;
  resource?: {
    uri?: unknown;
    text?: unknown;
    blob?: unknown;
    mimeType?: unknown;
  };
};

const fileOrUri = (uri: string) => {
  try {
    return uri.startsWith("file:") ? fileURLToPath(uri) : uri;
  } catch {
    return uri;
  }
};

/** ACP content blocks to the text and images of one Ogma prompt. */
export function promptInput(blocks: unknown) {
  if (!Array.isArray(blocks) || !blocks.length)
    throw invalid("prompt must be a non-empty array of content blocks");
  const parts: string[] = [];
  const images: ImageInput[] = [];
  const image = (data: unknown, mimeType: unknown) => {
    if (
      typeof data !== "string" ||
      typeof mimeType !== "string" ||
      !mimeType.startsWith("image/")
    )
      throw invalid("An image block needs base64 data and an image mimeType");
    images.push({ mimeType, data });
  };
  for (const block of blocks as Block[]) {
    switch (block?.type) {
      case "text":
        if (typeof block.text !== "string")
          throw invalid("A text block needs text");
        parts.push(block.text);
        break;
      case "resource_link": {
        if (typeof block.uri !== "string")
          throw invalid("A resource_link block needs a uri");
        parts.push(`[Resource: ${fileOrUri(block.uri)}]`);
        break;
      }
      case "resource": {
        const resource = block.resource;
        if (typeof resource?.uri !== "string")
          throw invalid("A resource block needs resource.uri");
        const where = fileOrUri(resource.uri);
        if (typeof resource.text === "string")
          parts.push(
            `<resource uri="${where.replaceAll('"', "%22")}">\n${resource.text}\n</resource>`,
          );
        else if (
          typeof resource.mimeType === "string" &&
          resource.mimeType.startsWith("image/")
        )
          image(resource.blob, resource.mimeType);
        else parts.push(`[Binary resource not included: ${where}]`);
        break;
      }
      case "image":
        image(block.data, block.mimeType);
        break;
      case "audio":
        throw invalid("Ogma does not accept audio");
      default:
        throw invalid(`Unknown content block type: ${String(block?.type)}`);
    }
  }
  return { text: parts.join("\n\n"), images };
}

/** One agent event as an ACP session update; undefined when ACP has none. */
export function sessionUpdate(event: AgentEvent, state: AcpSession) {
  const data = event.data;
  if (event.type === "text.delta" || event.type === "thinking.delta")
    return {
      sessionUpdate:
        event.type === "text.delta"
          ? "agent_message_chunk"
          : "agent_thought_chunk",
      content: { type: "text", text: String(data.text ?? "") },
    };
  if (event.type === "tool.start") {
    const callId = String(data.callId);
    const name = String(data.name);
    const args = (data.arguments ?? {}) as Record<string, unknown>;
    state.calls.set(callId, { name, args });
    const where = locations(state.session.cwd, args);
    return {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: toolTitle(name, args),
      kind: toolKind(name),
      status: "in_progress",
      rawInput: args,
      ...(where ? { locations: where } : {}),
    };
  }
  if (event.type === "tool.end") {
    const callId = String(data.callId);
    state.calls.delete(callId);
    const result = (data.result ?? {}) as { text?: unknown };
    return {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: data.status === "completed" ? "completed" : "failed",
      content: [
        {
          type: "content",
          content: { type: "text", text: clip(String(result.text ?? "")) },
        },
      ],
    };
  }
  if (event.type === "run.end")
    state.lastRun = { status: data.status, error: data.error };
  return undefined;
}

export async function serveAcp(
  options: Omit<RuntimeOptions, "approve">,
  transport: { input: Readable; output: Writable; error: Writable } = {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
  },
) {
  let closed = false;
  const log = (text: string) => transport.error.write(`ogma acp: ${text}\n`);
  const send = (message: Record<string, unknown>) => {
    if (closed) return;
    // JSON.stringify escapes newlines, so each message stays on one line.
    transport.output.write(
      JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n",
    );
  };
  const sessions = new Map<string, AcpSession>();
  const runtimes = new Map<string, Promise<Runtime>>();
  const waiting = new Map<string, (message: Record<string, any>) => void>();
  let nextId = 0;

  /** Sends a request to the client; the signal stops waiting for the answer. */
  const ask = (method: string, params: unknown, signal: AbortSignal) =>
    new Promise<any>((done, fail) => {
      const id = `ogma-${++nextId}`;
      const stop = () => {
        waiting.delete(id);
        fail(signal.reason);
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      waiting.set(id, (message) => {
        signal.removeEventListener("abort", stop);
        waiting.delete(id);
        if (message.error)
          fail(Error(String(message.error.message ?? "Client error")));
        else done(message.result);
      });
      send({ id, method, params });
    });

  const approve = async (
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> => {
    // A subagent asks with its own session; the client knows only the parent.
    let state: AcpSession | undefined;
    for (const candidate of sessions.values())
      if (
        candidate.session.id ===
        candidate.runtime.approvalAuthority(request.sessionId)
      )
        state = candidate;
    if (!state) {
      log(`denied ${request.tool}: no client session for ${request.sessionId}`);
      return false;
    }
    const running =
      request.sessionId === state.session.id
        ? [...state.calls]
            .reverse()
            .find(([, call]) => call.name === request.tool)
        : undefined;
    const toolCall = running
      ? {
          toolCallId: running[0],
          status: "pending",
          content: [
            {
              type: "content",
              content: { type: "text", text: request.reason },
            },
          ],
        }
      : {
          toolCallId: `permission-${request.id}`,
          title: request.reason.slice(0, 300) || request.tool,
          kind: toolKind(request.tool),
          status: "pending",
          rawInput: request.arguments,
        };
    const choices = [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      ...(request.grantable
        ? [
            {
              optionId: "allow_session",
              name: "Allow for this session",
              kind: "allow_always",
            },
          ]
        : []),
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ];
    let answer: any;
    try {
      answer = await ask(
        "session/request_permission",
        { sessionId: state.session.id, toolCall, options: choices },
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      log(`permission request failed: ${errorMessage(error)}`);
      return false;
    }
    // Anything other than a selected allow option is a refusal.
    const outcome = answer?.outcome;
    if (outcome?.outcome !== "selected") return false;
    if (outcome.optionId === "allow_once") return true;
    if (outcome.optionId === "allow_session" && request.grantable)
      return "session";
    return false;
  };

  const runtimeFor = (cwd: string) => {
    let opening = runtimes.get(cwd);
    if (!opening) {
      opening = Runtime.open({ ...options, cwd, approve });
      runtimes.set(cwd, opening);
      opening.catch(() => runtimes.delete(cwd));
    }
    return opening;
  };

  const found = (params: any) => {
    const state = sessions.get(params?.sessionId);
    if (!state) throw new RpcError(-32002, "Session not found");
    return state;
  };

  const methods: Record<string, (params: any) => Promise<unknown>> = {
    async initialize(params) {
      if (!Number.isInteger(params?.protocolVersion))
        throw invalid("protocolVersion must be an integer");
      return {
        protocolVersion: ACP_PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: true,
          },
          mcpCapabilities: { http: false, sse: false },
        },
        authMethods: [],
        agentInfo: { name: "ogma", title: "Ogma", version: metadata.version },
      };
    },
    async authenticate() {
      throw invalid("Ogma has no authentication methods; use provider keys");
    },
    async "session/new"(params) {
      const cwd = params?.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd))
        throw invalid("cwd must be an absolute path");
      if (Array.isArray(params.mcpServers) && params.mcpServers.length)
        log(
          `${params.mcpServers.length} MCP server(s) from the client are not connected; add them with: ogma mcp add`,
        );
      const runtime = await runtimeFor(cwd);
      const session = await runtime.session();
      const agent = await runtime.agent(session);
      const state: AcpSession = {
        runtime,
        session,
        agent,
        calls: new Map(),
        running: false,
        cancelled: false,
        unsubscribe: () => {},
      };
      state.unsubscribe = agent.subscribe((event) => {
        const update = sessionUpdate(event, state);
        if (update)
          send({
            method: "session/update",
            params: { sessionId: session.id, update },
          });
      });
      sessions.set(session.id, state);
      return { sessionId: session.id };
    },
    async "session/prompt"(params) {
      const state = found(params);
      if (state.running)
        throw new RpcError(
          -32600,
          "A prompt is already running in this session; cancel it first",
        );
      const { text, images } = promptInput(params.prompt);
      state.running = true;
      state.cancelled = false;
      state.lastRun = undefined;
      // run.end events set lastRun while the prompt runs.
      const finished = (): AcpSession["lastRun"] => state.lastRun;
      try {
        await state.agent.prompt(text, images.length ? images : undefined);
      } catch (error) {
        if (!state.cancelled && finished()?.status !== "cancelled")
          throw new RpcError(-32603, errorMessage(error));
      } finally {
        state.running = false;
      }
      const run = finished();
      if (state.cancelled || run?.status === "cancelled")
        return { stopReason: "cancelled" };
      if (run?.status === "failed") {
        const error = String(run.error ?? "The run failed");
        if (/Turn limit reached|Shared model-call budget exhausted/.test(error))
          return { stopReason: "max_turn_requests" };
        throw new RpcError(-32603, error);
      }
      return { stopReason: "end_turn" };
    },
  };

  const cancel = (params: any) => {
    const state = sessions.get(params?.sessionId);
    if (!state) return;
    if (state.running) state.cancelled = true;
    state.agent.cancel();
  };

  const receive = (message: any) => {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0")
      return send({
        id: null,
        error: { code: -32600, message: "Not a JSON-RPC 2.0 message" },
      });
    if (message.method === undefined) {
      // A response to one of Ogma's requests.
      if (message.id !== undefined) waiting.get(String(message.id))?.(message);
      return;
    }
    const isRequest = message.id !== undefined && message.id !== null;
    const id = message.id;
    if (message.method === "session/cancel") {
      cancel(message.params);
      if (isRequest) send({ id, result: null });
      return;
    }
    if (!isRequest) return; // Unknown notifications are ignored.
    const method = methods[message.method];
    if (!method)
      return send({
        id,
        error: {
          code: -32601,
          message: `Method not found: ${String(message.method)}`,
        },
      });
    method(message.params).then(
      (result) => send({ id, result }),
      (error) =>
        send({
          id,
          error: {
            code: error instanceof RpcError ? error.code : -32603,
            message: errorMessage(error),
          },
        }),
    );
  };

  let buffer = "";
  let scanned = 0;
  const decoder = new TextDecoder("utf-8");
  const read = (chunk: Buffer | string) => {
    buffer +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n", scanned)) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      scanned = 0;
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        send({ id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      receive(message);
    }
    scanned = buffer.length;
    if (buffer.length > MAX_LINE) {
      buffer = "";
      scanned = 0;
      send({ id: null, error: { code: -32600, message: "Message too large" } });
    }
  };

  await new Promise<void>((done) => {
    transport.input.on("data", read);
    transport.input.once("end", done);
    transport.input.once("close", done);
    transport.input.once("error", (error) => {
      log(errorMessage(error));
      done();
    });
  });
  transport.input.off("data", read);
  closed = true;
  for (const state of sessions.values()) {
    state.unsubscribe();
    state.agent.cancel();
  }
  const opened = await Promise.allSettled(runtimes.values());
  await Promise.allSettled(
    opened.map((result) =>
      result.status === "fulfilled" ? result.value.close() : undefined,
    ),
  );
}
