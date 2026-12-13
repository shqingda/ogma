// 由命令发起、响应之后还在继续的工作：一轮对话和压缩。
//
// 响应只表示“已接受”。结果写进命令回执，客户端断线后用 `command.receipt` 查询，
// 不需要重发命令。
import * as z from "zod";
import type { Agent, Session } from "@ogma/core";
import { errorMessage } from "@ogma/core/util";
import { publicSession } from "@ogma/protocol";
import type { CommandContext } from "./rpc-commands.ts";
import type { RpcHost } from "./rpc-host.ts";

/** 记下由这条命令引起的那一轮的 ID。 */
function watchRun(
  agent: Agent,
  matches: (data: Record<string, unknown>) => boolean,
) {
  const run = { id: undefined as string | undefined, stop: () => {} };
  run.stop = agent.subscribe((event) => {
    if (event.type === "run.start" && matches(event.data))
      run.id = String(event.data.runId);
  });
  return run;
}

export async function startPrompt(
  host: RpcHost,
  context: CommandContext,
  rawText: unknown,
) {
  const { id, scope, state, outcome, params: p, requireUncancelled } = context;
  const { scopes, approvals } = host;
  if (!state.agent || !state.session) throw Error("No session selected");
  const text = z.string().max(100000).parse(rawText);
  const images = z
    .array(
      z.object({
        mimeType: z.enum([
          "image/png",
          "image/jpeg",
          "image/webp",
          "image/gif",
        ]),
        data: z.string().max(900000),
      }),
    )
    .max(4)
    .optional()
    .parse(p.images);
  if (images?.length) {
    const { validateImageInputs } = await import("@ogma/runtime/attachments");
    validateImageInputs(images);
  }
  const files = z
    .array(
      z
        .object({
          name: z.string().max(255),
          mimeType: z.literal("application/octet-stream"),
          data: z.string().max(900000),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
    )
    .max(8)
    .optional()
    .parse(p.files);
  if (files?.length) {
    const { validateFileInputs } = await import("@ogma/runtime/attachments");
    validateFileInputs(files);
  }
  if (!text.trim() && !images?.length && !files?.length)
    throw Error("Prompt is empty");
  const { agent, session } = state;
  requireUncancelled();
  approvals.owners.set(session.id, scope);
  const run = watchRun(
    agent,
    (data) => data.commandId === id && data.scope === scope,
  );
  scopes.own(state.work, agent);
  let accepted: Awaited<ReturnType<Agent["enqueuePrompt"]>>;
  try {
    accepted = await agent.enqueuePrompt(
      text,
      images,
      {
        scope,
        commandId: id,
      },
      files,
    );
  } catch (error) {
    run.stop();
    scopes.release(scope, state.work, agent);
    throw error;
  }
  host.track(
    accepted.completion
      .then(async () => {
        await outcome.finish("completed", {
          sessionId: session.id,
          runId: run.id,
        });
      })
      .catch(async (error) => {
        try {
          if (!outcome.settled)
            await outcome.finish("failed", {
              error: String(error).slice(0, 4096),
              runId: run.id,
            });
        } catch (storageError) {
          outcome.uncertain(storageError);
          return;
        }
        host.send({
          type: "error",
          scope,
          error: String(error),
          commandId: id,
        });
      })
      .finally(() => {
        run.stop();
        scopes.release(scope, state.work, agent);
      }),
  );
  return { accepted: true };
}

export function startCompaction(
  host: RpcHost,
  context: CommandContext,
  session: Session,
  agent: Agent,
  focus: string | undefined,
) {
  const { id, scope, state, outcome, command } = context;
  const { scopes, shared, runtime } = host;
  const { operationId } = outcome;
  if (state.work.operations.size >= 8)
    throw Error("Client operation capacity exceeded");
  const controller = new AbortController();
  const run = watchRun(
    agent,
    (data) =>
      data.operation === "compact" &&
      data.commandId === id &&
      data.scope === scope,
  );
  state.work.operations.add(controller);
  scopes.own(state.work, agent);
  host.track(
    runtime
      .compact(session, controller.signal, {
        scope,
        commandId: id,
        focus,
      })
      .then(
        async (next) => {
          // compact resolves only after the continuation is committed.
          await outcome.finish("completed", {
            sessionId: next.id,
            runId: run.id,
          });
          try {
            if (shared && !controller.signal.aborted)
              await runtime.store.setSessionAccess(
                runtime.options.cwd,
                next.id,
                scope,
                "owner",
              );
            await scopes.bind(scope, state, next, {
              sessionId: session.id,
              signal: controller.signal,
            });
          } catch (error) {
            if (scopes.live.get(scope) === state && !host.closing())
              host.send({
                type: "error",
                scope,
                commandId: id,
                error: `Compaction completed, but opening the continuation failed: ${errorMessage(error)}`,
              });
          }
          if (scopes.live.get(scope) === state && !host.closing())
            host.send({
              type: "operation.completed",
              scope,
              operationId,
              method: command.method,
              result: publicSession(next),
            });
        },
        async (error) => {
          await outcome.finish("failed", {
            error: String(error).slice(0, 4096),
            runId: run.id,
          });
          if (scopes.live.get(scope) === state)
            host.send({
              type: "operation.failed",
              scope,
              operationId,
              method: command.method,
              error: errorMessage(error),
            });
        },
      )
      .catch((error) => outcome.uncertain(error))
      .finally(() => {
        run.stop();
        state.work.operations.delete(controller);
        scopes.release(scope, state.work, agent);
      }),
  );
  return { accepted: true, operationId };
}
