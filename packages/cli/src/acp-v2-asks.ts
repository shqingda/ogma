// 需要用户回答的两种请求：审批（`session/request_permission`）和
// 结构化提问（表单）。等待期间会话处于 `requires_action` 状态。
//
// 客户端没有回答、断线或请求出错，一律按拒绝处理。只有本轮被取消时才抛错。
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import {
  COMMAND_TOOLS,
  type ApprovalAnswer,
  type PermissionRequest,
} from "@ogma/core/types";
import { errorMessage } from "@ogma/core/util";
import type { Runtime } from "@ogma/runtime";
import type { Questions } from "@ogma/runtime/planning";
import type { Connection } from "./acp-v2-connection.ts";
import { OGMA_META } from "./acp-v2-ogma.ts";

/** A refusal's reason goes to the model, in full up to this length. */
const MAX_REASON = 4000;

export async function requestApproval(
  connection: Connection,
  runtime: Runtime,
  request: PermissionRequest,
  signal: AbortSignal,
): Promise<ApprovalAnswer> {
  const { client, log } = connection;
  const view = connection.asking(runtime, request.sessionId);
  if (!view || !client || view.closed) {
    log(`denied ${request.tool}: no client session for ${request.sessionId}`);
    return false;
  }
  const call = [...view.calls]
    .reverse()
    .find(([, running]) => running.name === request.tool);
  const command =
    typeof request.arguments.command === "string"
      ? request.arguments.command
      : undefined;
  const path =
    typeof request.arguments.path === "string"
      ? request.arguments.path
      : undefined;
  const title =
    request.tool === "shell"
      ? "Run this command?"
      : request.tool === "terminal_start"
        ? "Start this terminal?"
        : request.tool === "write_file" || request.tool === "edit_file"
          ? `Allow changes to ${path ?? "a file"}?`
          : `Allow ${request.tool}?`;
  const subject: acp.RequestPermissionSubject | undefined =
    command && (request.tool === "shell" || request.tool === "terminal_start")
      ? {
          type: "command",
          command,
          cwd: view.cwd,
          ...(call ? { toolCallId: call[0] } : {}),
        }
      : call
        ? { type: "tool_call", toolCall: { toolCallId: call[0] } }
        : undefined;
  const offered: acp.PermissionOption[] = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    ...(request.grantable
      ? [
          {
            optionId: "allow_session",
            name: "Allow for this session",
            kind: "allow_always" as const,
          },
        ]
      : []),
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];
  const editable =
    command !== undefined && COMMAND_TOOLS.includes(request.tool);
  view.beginWait();
  try {
    const answer = await client.request(
      acp.methods.client.session.requestPermission,
      {
        sessionId: view.id,
        title,
        description: request.reason,
        ...(subject ? { subject } : {}),
        options: offered,
        _meta: {
          [OGMA_META]: {
            accepts: editable ? ["reason", "command"] : ["reason"],
          },
        },
      },
      { cancellationSignal: signal, stopWaitingOnCancel: true },
    );
    // Only an offered allow option is approval.
    const outcome = answer.outcome;
    if (outcome.outcome !== "selected") return false;
    const option = offered.find((o) => o.optionId === outcome.optionId);
    const allowed =
      option?.kind === "allow_once" || option?.kind === "allow_always";
    const said = (answer._meta?.[OGMA_META] ?? {}) as {
      reason?: unknown;
      command?: unknown;
    };
    if (!allowed) {
      const reason =
        option && typeof said.reason === "string" ? said.reason.trim() : "";
      return reason
        ? { allow: false, reason: reason.slice(0, MAX_REASON) }
        : false;
    }
    const session = option.kind === "allow_always";
    if (said.command === undefined || said.command === command)
      return session ? "session" : true;
    // The user allowed something else than was asked: never fall back to
    // running the original.
    if (!editable || typeof said.command !== "string" || !said.command.trim()) {
      log(`denied ${request.tool}: the changed command cannot be used`);
      return false;
    }
    return { allow: true, command: said.command, session };
  } catch (error) {
    signal.throwIfAborted();
    log(`permission request failed: ${errorMessage(error)}`);
    return false;
  } finally {
    view.endWait();
  }
}

/**
 * `ask_user` as a form elicitation, when the client advertised form
 * support. Otherwise the tool fails as it does without a UI.
 */
export async function askUser(
  connection: Connection,
  runtime: Runtime,
  questions: Questions,
  signal: AbortSignal,
  sessionId: string,
): Promise<Record<string, string> | undefined> {
  const { client } = connection;
  const view = connection.asking(runtime, sessionId);
  if (
    !connection.capabilities?.elicitation?.form ||
    !client ||
    !view ||
    view.closed
  )
    throw Error("Structured questions require an interactive client");
  const call = [...view.calls]
    .reverse()
    .find(([, running]) => running.name === "ask_user");
  const properties: Record<string, acp.ElicitationPropertySchema> = {};
  for (const question of questions)
    properties[question.id] = {
      type: "string",
      title: question.question,
      ...(question.options ? { enum: question.options } : {}),
    } as acp.ElicitationPropertySchema;
  view.beginWait();
  try {
    const answer = await client.request(
      acp.methods.client.elicitation.create,
      {
        mode: "form",
        sessionId: view.id,
        ...(call ? { toolCallId: call[0] } : {}),
        message:
          questions.length === 1
            ? questions[0]!.question
            : "The agent has some questions.",
        requestedSchema: {
          type: "object",
          properties,
          required: questions.map((question) => question.id),
        },
      } as acp.CreateElicitationRequest,
      { cancellationSignal: signal, stopWaitingOnCancel: true },
    );
    // Declined or dismissed: the questions were cancelled.
    if (answer.action !== "accept") return undefined;
    const content =
      (answer as { content?: Record<string, unknown> | null }).content ?? {};
    const answers: Record<string, string> = {};
    for (const question of questions) {
      const value = content[question.id];
      if (value == null) continue;
      answers[question.id] = Array.isArray(value)
        ? value.join(", ")
        : String(value);
    }
    return answers;
  } finally {
    view.endWait();
  }
}
