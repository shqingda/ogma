// One ACP v2 session as the client sees it: Ogma's agent events become v2
// session updates (whole-entity upserts and chunks keyed by ID), and the
// session's foreground state becomes `state_update` snapshots.
//
// The same translation replays history: a view built with `replay: true` is
// fed the session's stored events and sends only what the history holds,
// with no live state.
import { constants } from "node:os";
import { resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { Runtime } from "@ogma/runtime";
import type { Agent } from "@ogma/core";
import type { AgentEvent, Message } from "@ogma/core/types";
import { toolKind } from "./acp.ts";
import { toolCallDiff } from "./acp-v2-diff.ts";
import { OGMA_META } from "./acp-v2-ogma.ts";

const MAX_TOOL_TEXT = 20_000;

export type StateName = "idle" | "running" | "requires_action";

/** What a view needs from its connection. */
export type ViewContext = {
  runtime: Runtime;
  /** Queues one update for the client, in order. */
  send(sessionId: string, update: acp.SessionUpdate): void;
  /** Replays a child session's history (replay views only). */
  replayChild?(parent: SessionView, childId: string): Promise<void>;
};

export function toolTitle(name: string, args: Record<string, unknown>) {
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

export function clip(text: string) {
  return text.length > MAX_TOOL_TEXT
    ? `${text.slice(0, MAX_TOOL_TEXT)}\n… ${text.length - MAX_TOOL_TEXT} more characters`
    : text;
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const signalNames = new Map(
  Object.entries(constants.signals).map(([name, number]) => [number, name]),
);

/** A stored user message as v2 content blocks. */
export function userContent(message: Message): acp.ContentBlock[] {
  return [
    ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
    ...(message.images ?? []).map((image) => ({
      type: "image" as const,
      data: image.data,
      mimeType: image.mimeType,
    })),
  ];
}

const planStatus = (status: string): acp.PlanEntryStatus =>
  status === "pending" || status === "in_progress" || status === "completed"
    ? status
    : status === "skipped"
      ? "cancelled"
      : `_${status}`;

type Held = {
  resolve(messageId: string): void;
  reject(error: unknown): void;
};

type Terminal = { exited: boolean; dispose(): void };

export class SessionView {
  /** Tool calls that started and have not ended, by call ID. */
  readonly calls = new Map<
    string,
    { name: string; args: Record<string, unknown>; child?: string }
  >();
  /** Announced child sessions, by session ID. */
  readonly children = new Map<string, SessionView>();
  readonly terminals = new Map<string, Terminal>();
  /** Prompts accepted into Ogma's queue and not yet inserted, by command ID. */
  readonly held = new Map<string, Held>();
  /** Inserted prompts by command ID: the user message's ID. */
  readonly inserted = new Map<string, string>();
  state: StateName = "idle";
  title?: string;
  private runId?: string;
  private assistantIndex = 0;
  private lastUserSeq?: number;
  private waiting = 0;
  private compactionId?: string;
  private work: Promise<void> = Promise.resolve();
  private idleWaiters: Array<() => void> = [];
  /** Live updates held back while the session's history replays. */
  private holding?: {
    upTo: number;
    buffer: Array<[number, acp.SessionUpdate]>;
  };
  closed = false;

  constructor(
    readonly context: ViewContext,
    readonly id: string,
    readonly cwd: string,
    readonly options: {
      agent?: Agent;
      parent?: SessionView;
      task?: string;
      replay?: boolean;
    } = {},
  ) {}

  get agent() {
    return this.options.agent;
  }
  get parent() {
    return this.options.parent;
  }

  /** Sends an update, or holds it while a replay is in progress. */
  send(update: acp.SessionUpdate, seq = Number.POSITIVE_INFINITY) {
    if (this.closed && !this.options.replay) return;
    if (this.holding) this.holding.buffer.push([seq, update]);
    else this.context.send(this.id, update);
  }

  /** Holds live updates until `release`, for a replay of the history. */
  hold() {
    this.holding ??= { upTo: 0, buffer: [] };
  }
  /** Sends the held updates that the replay up to `upTo` did not cover. */
  release(upTo: number) {
    const held = this.holding;
    this.holding = undefined;
    for (const [seq, update] of held?.buffer ?? [])
      if (seq > upTo) this.context.send(this.id, update);
  }

  /** Handles events in order; translation may wait on the change journal. */
  handle(event: AgentEvent) {
    this.work = this.work
      .then(() => this.translate(event))
      .catch((error) => console.error(`acp v2: ${String(error)}`));
    return this.work;
  }

  /** Resolves once the session reports idle. */
  idle() {
    if (this.state === "idle") return Promise.resolve();
    return new Promise<void>((done) => this.idleWaiters.push(done));
  }

  background(): acp.BackgroundWork[] {
    return [...this.terminals]
      .filter(([, terminal]) => !terminal.exited)
      .map(([terminalId]) => ({ type: "terminal", terminalId }));
  }

  /** Sends the state and mirrors it on the parent's `subagent_update`. */
  sendState(state: StateName, end?: { stopReason: string; error?: acp.Error }) {
    const snapshot = {
      state,
      background: this.background(),
      ...(end?.stopReason ? { stopReason: end.stopReason } : {}),
      ...(end?.error ? { error: end.error } : {}),
    } as acp.StateUpdate;
    this.send({ sessionUpdate: "state_update", ...snapshot });
    this.parent?.send({
      sessionUpdate: "subagent_update",
      sessionId: this.id,
      state: snapshot,
      ...(state === "idle" ? { capabilities: null } : {}),
    });
  }

  private setState(state: StateName) {
    if (this.state === state) return;
    this.state = state;
    this.sendState(state);
  }

  /** A permission request now blocks this session's foreground work. */
  beginWait() {
    this.waiting++;
    if (this.state === "running") this.setState("requires_action");
  }
  endWait() {
    this.waiting = Math.max(0, this.waiting - 1);
    if (!this.waiting && this.state === "requires_action")
      this.setState("running");
  }

  private messageId() {
    return `${this.runId ?? "run"}:${this.assistantIndex}`;
  }

  private async translate(event: AgentEvent) {
    const data = event.data;
    const replay = this.options.replay;
    switch (event.type) {
      case "message": {
        const message = data.message as Message;
        if (message.role === "user") {
          this.lastUserSeq = event.seq;
          // A child's prompt comes from its parent session, not the user.
          this.send(
            this.parent
              ? {
                  sessionUpdate: "session_message",
                  messageId: String(event.seq),
                  senderSessionId: this.parent.id,
                  recipientSessionId: this.id,
                  content: userContent(message),
                }
              : {
                  sessionUpdate: "user_message",
                  messageId: String(event.seq),
                  content: userContent(message),
                },
            event.seq,
          );
        } else if (message.role === "assistant") {
          const messageId = this.messageId();
          // Whole-message upserts replace what the chunks built.
          if (message.thinking)
            this.send(
              {
                sessionUpdate: "agent_thought",
                messageId,
                content: [{ type: "text", text: message.thinking }],
              },
              event.seq,
            );
          if (message.text)
            this.send(
              {
                sessionUpdate: "agent_message",
                messageId,
                content: [{ type: "text", text: message.text }],
              },
              event.seq,
            );
          this.assistantIndex++;
        }
        return;
      }
      case "run.start": {
        this.runId = String(data.runId);
        this.assistantIndex = 0;
        const commandId =
          typeof data.commandId === "string" ? data.commandId : undefined;
        if (commandId && this.lastUserSeq !== undefined && !data.operation)
          this.inserted.set(commandId, String(this.lastUserSeq));
        if (replay) return;
        if (this.state === "idle") this.setState("running");
        const held = commandId ? this.held.get(commandId) : undefined;
        if (held && commandId) {
          this.held.delete(commandId);
          held.resolve(String(this.lastUserSeq));
        }
        return;
      }
      case "text.delta":
      case "thinking.delta":
        if (replay) return;
        this.send(
          {
            sessionUpdate:
              event.type === "text.delta"
                ? "agent_message_chunk"
                : "agent_thought_chunk",
            messageId: this.messageId(),
            content: { type: "text", text: String(data.text ?? "") },
          } as acp.SessionUpdate,
          event.seq,
        );
        return;
      case "tool.start": {
        const toolCallId = String(data.callId);
        const name = String(data.name);
        const args = (data.arguments ?? {}) as Record<string, unknown>;
        this.calls.set(toolCallId, { name, args });
        const where = locations(this.cwd, args);
        this.send(
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            name,
            title: toolTitle(name, args),
            // v1 shares toolKind and stays as it is.
            kind: name === "web_search" ? "fetch" : toolKind(name),
            status: "in_progress",
            rawInput: args,
            ...(where ? { locations: where } : {}),
          },
          event.seq,
        );
        return;
      }
      case "tool.changed": {
        // The user rewrote the command while approving the call.
        const toolCallId = String(data.callId);
        const name = String(data.name);
        const args = (data.arguments ?? {}) as Record<string, unknown>;
        const call = this.calls.get(toolCallId);
        if (call) call.args = args;
        this.send(
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: toolTitle(name, args),
            rawInput: args,
          },
          event.seq,
        );
        return;
      }
      case "tool.end":
        return this.toolEnd(event);
      case "context.compaction_skipped":
      case "run.end":
        if (this.compactionId) {
          this.send({
            sessionUpdate: "compaction_update",
            compactionId: this.compactionId,
            status: data.status === "failed" ? "failed" : "cancelled",
          }, event.seq);
          this.compactionId = undefined;
        }
        if (event.type === "run.end" && !replay) await this.runEnd(event);
        return;
      case "context.compacting":
        this.compactionId = `compaction-${event.seq}`;
        this.send(
          {
            sessionUpdate: "compaction_update",
            compactionId: this.compactionId,
            status: "in_progress",
          },
          event.seq,
        );
        return;
      case "context.checkpoint": {
        const compactionId = this.compactionId ?? `compaction-${event.seq}`;
        this.compactionId = undefined;
        this.send(
          {
            sessionUpdate: "compaction_update",
            compactionId,
            status: "completed",
            summary: [{ type: "text", text: String(data.summary ?? "") }],
          },
          event.seq,
        );
        return;
      }
    }
  }

  private async toolEnd(event: AgentEvent) {
    const data = event.data;
    const toolCallId = String(data.callId);
    const call = this.calls.get(toolCallId);
    this.calls.delete(toolCallId);
    const name = String(data.name);
    const result = (data.result ?? {}) as {
      text?: unknown;
      data?: Record<string, unknown>;
    };
    const status: acp.ToolCallStatus =
      data.status === "completed"
        ? "completed"
        : data.status === "cancelled"
          ? "cancelled"
          : "failed";
    const content: acp.ToolCallContent[] = [];
    if (
      status === "completed" &&
      (name === "write_file" || name === "edit_file")
    ) {
      const diff = await toolCallDiff(
        this.context.runtime,
        this.id,
        this.cwd,
        toolCallId,
      ).catch(() => undefined);
      if (diff) content.push(diff);
    }
    const text = clip(String(result.text ?? ""));
    if (text)
      content.push({ type: "content", content: { type: "text", text } });
    const terminalId =
      name === "terminal_start" && typeof result.data?.id === "string"
        ? result.data.id
        : undefined;
    if (terminalId) {
      this.showTerminal(terminalId, event.seq);
      content.push({ type: "terminal", terminalId });
    }
    const childId =
      name === "subagent" && typeof result.data?.sessionId === "string"
        ? result.data.sessionId
        : call?.child;
    if (childId && this.options.replay && !this.children.has(childId))
      await this.context.replayChild?.(this, childId);
    if (childId && this.children.has(childId))
      content.push({ type: "session", sessionId: childId });
    this.send(
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
        content,
        ...(call?.child && !this.options.replay ? { capabilities: null } : {}),
      },
      event.seq,
    );
    const plan = result.data?.plan as
      { id: string; steps: string[] } | undefined;
    if (name === "submit_plan" && status === "completed" && plan)
      this.send(
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: plan.id,
            entries: plan.steps.map((step) => ({
              content: step,
              priority: "medium",
              status: "pending",
            })),
          },
        },
        event.seq,
      );
    const progress = result.data?.progress as
      | { planId: string; steps: Array<{ text: string; status: string }> }
      | undefined;
    if (name === "update_plan_step" && status === "completed" && progress)
      this.send(
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: progress.planId,
            entries: progress.steps.map((step) => ({
              content: step.text,
              priority: "medium",
              status: planStatus(step.status),
            })),
          },
        },
        event.seq,
      );
  }

  /**
   * Reports a terminal the session started. Live, it also streams the
   * terminal's output and exit until the process ends.
   */
  showTerminal(terminalId: string, seq?: number) {
    const runtime = this.context.runtime;
    const record = runtime.terminals.records.get(terminalId);
    const saved = runtime
      .terminalList(this.id)
      .find((terminal) => terminal.id === terminalId);
    const exited = !record || record.exitCode !== undefined;
    const exitStatus =
      record?.exitCode !== undefined
        ? {
            exitCode: record.exitCode,
            signal: record.exitSignal
              ? (signalNames.get(record.exitSignal) ??
                String(record.exitSignal))
              : null,
          }
        : saved?.exitCode !== undefined
          ? { exitCode: saved.exitCode }
          : undefined;
    this.send(
      {
        sessionUpdate: "terminal_update",
        terminalId,
        cwd: this.cwd,
        ...(record || saved
          ? { command: record?.command ?? saved!.command }
          : {}),
        output: { data: base64(record?.preview ?? saved?.output ?? "") },
        ...(exitStatus ? { exitStatus } : {}),
        capabilities: !exited && !this.options.replay ? { cancel: {} } : null,
      },
      seq,
    );
    if (this.options.replay || exited || this.terminals.has(terminalId)) return;
    const output = record.pty.onData((chunk) =>
      this.send({
        sessionUpdate: "terminal_output_chunk",
        terminalId,
        data: base64(chunk),
      }),
    );
    const exit = record.pty.onExit((event) => {
      terminal.exited = true;
      terminal.dispose();
      this.send({
        sessionUpdate: "terminal_update",
        terminalId,
        exitStatus: {
          exitCode: event.exitCode,
          signal: event.signal
            ? (signalNames.get(event.signal) ?? String(event.signal))
            : null,
        },
        capabilities: null,
      });
      // The background list changed; an idle session says so again.
      if (this.state === "idle") this.sendState("idle");
    });
    const terminal: Terminal = {
      exited: false,
      dispose() {
        output.dispose();
        exit.dispose();
      },
    };
    this.terminals.set(terminalId, terminal);
  }

  private async runEnd(event: AgentEvent) {
    const data = event.data;
    // Queued prompts keep the foreground busy: no idle between them.
    if (this.agent?.pendingPrompts().some((prompt) => !prompt.recovered))
      return;
    const error = typeof data.error === "string" ? data.error : undefined;
    const end =
      data.status === "cancelled"
        ? { stopReason: "cancelled" }
        : data.status === "failed"
          ? /Turn limit reached|Shared model-call budget exhausted/.test(error ?? "")
            ? { stopReason: "max_turn_requests" }
            : {
                stopReason: "error",
                error: { code: -32603, message: error ?? "The run failed" },
              }
          : { stopReason: "end_turn" };
    // The run's spend goes out before the run ends, without waiting on
    // anything: a client closes the turn's books on "idle", and usage sent
    // after it landed on the next turn. _meta carries the agent's cumulative
    // token counts, which ACP's usage_update has no field for.
    const spent = data.usage as
      | {
          input?: unknown;
          output?: unknown;
          cost?: unknown;
          cacheRead?: unknown;
          cacheWrite?: unknown;
        }
      | undefined;
    const cost = spent?.cost;
    const tokens =
      typeof spent?.input === "number" && typeof spent?.output === "number"
        ? {
            input: spent.input,
            output: spent.output,
            ...(typeof spent.cacheRead === "number" && spent.cacheRead > 0
              ? { cacheRead: spent.cacheRead }
              : {}),
            ...(typeof spent.cacheWrite === "number" && spent.cacheWrite > 0
              ? { cacheWrite: spent.cacheWrite }
              : {}),
          }
        : undefined;
    if (this.agent && (typeof cost === "number" || tokens))
      this.send({
        sessionUpdate: "usage_update",
        ...(typeof cost === "number"
          ? { cost: { amount: cost, currency: "USD" } }
          : {}),
        ...(tokens ? { _meta: { [OGMA_META]: { tokens } } } : {}),
      } as acp.SessionUpdate);
    this.state = "idle";
    this.waiting = 0;
    this.sendState("idle", end);
    for (const done of this.idleWaiters.splice(0)) done();
    if (!this.agent) return;
    // How full the context is takes counting; it follows the idle.
    const usage = await this.agent.contextUsage().catch(() => undefined);
    if (usage)
      this.send({
        sessionUpdate: "usage_update",
        used: usage.used,
        size: usage.contextWindow,
      });
    const stored = await this.context.runtime.store
      .session(this.id)
      .catch(() => undefined);
    // Track stored title locally without emitting raw provisional prompt as a
    // session_info_update; autoTitle() emits the final LLM title (or fallback)
    // once after turn 1 so the title never flips mid-conversation.
    if (stored && stored.title !== this.title) {
      this.title = stored.title;
    }
  }

  /** Stops watching terminals; the processes keep running. */
  dispose() {
    this.closed = true;
    for (const terminal of this.terminals.values()) terminal.dispose();
    for (const child of this.children.values()) child.dispose();
    for (const done of this.idleWaiters.splice(0)) done();
  }
}
