// Ogma's own operations over ACP v2, as `_ogma/*` extension methods. They are
// listed in `initialize` under
// `capabilities._meta["dev.ogma/extensions"].methods`; the wire
// format is in docs/specs/acp-ogma-extensions.md.
import { randomUUID } from "node:crypto";
import * as z from "zod";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type {
  Runtime,
  RuntimeOptions,
} from "../../../packages/runtime/src/index.ts";
import type {
  AuthEvent,
  AuthPrompt,
} from "../../../packages/provider/src/types.ts";
import { errorMessage } from "../../core/src/util.ts";
import { changeContent } from "./acp-v2-diff.ts";
import type { TopSession } from "./acp-v2.ts";

/** The `_meta` key in `initialize` capabilities that lists the methods. */
export const OGMA_META = "dev.ogma/extensions";
export const OGMA_METHODS = [
  "_ogma/accounts/list",
  "_ogma/accounts/login",
  "_ogma/accounts/logout",
  "_ogma/changes/list",
  "_ogma/changes/diff",
  "_ogma/changes/rollback",
  "_ogma/changes/redo",
  "_ogma/session/fork_points",
  "_ogma/session/fork",
  "_ogma/session/compact",
  "_ogma/context/usage",
] as const;
/** Agent → client request that asks the user during a login. */
export const OGMA_LOGIN_PROMPT = "_ogma/accounts/prompt";
/** Agent → client notification with login progress. */
export const OGMA_LOGIN_EVENT = "_ogma/accounts/event";

const CHANGE_PAGE = 100;

type Dependencies = {
  options: Omit<RuntimeOptions, "approve">;
  log(text: string): void;
  top(sessionId: string): TopSession;
  runtimeFor(cwd: string): Promise<Runtime>;
  configOptions(entry: TopSession): Promise<acp.SessionConfigOption[]>;
  tops: Map<string, TopSession>;
  send(sessionId: string, update: acp.SessionUpdate): void;
};

/** Params parser that answers bad params with -32602. */
const parser = <T extends z.ZodType>(schema: T) => ({
  parse(params: unknown): z.infer<T> {
    const parsed = schema.safeParse(params ?? {});
    if (!parsed.success)
      throw acp.RequestError.invalidParams(
        undefined,
        z.prettifyError(parsed.error),
      );
    return parsed.data;
  },
});

const sessionParams = z.object({ sessionId: z.string().min(1) });
const changeParams = sessionParams.extend({ changeId: z.string().uuid() });
const failed = (error: unknown) =>
  error instanceof acp.RequestError
    ? error
    : acp.RequestError.internalError(undefined, errorMessage(error));

export function registerOgmaExtensions(app: acp.AgentApp, deps: Dependencies) {
  const { top } = deps;
  const guard =
    <P, R>(
      handler: (context: {
        params: P;
        signal: AbortSignal;
        client: acp.AgentContext;
      }) => Promise<R>,
    ) =>
    async (context: {
      params: P;
      signal: AbortSignal;
      client: acp.AgentContext;
    }) => {
      try {
        return await handler(context);
      } catch (error) {
        throw failed(error);
      }
    };

  // Accounts: the providers Ogma can sign in to, shared by every workspace.
  app.onRequest(
    "_ogma/accounts/list",
    parser(z.object({}).passthrough()),
    guard(async () => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      return { providers: await runtime.providerCatalog().providers() };
    }),
  );

  const credentialsChanged = async () => {
    for (const entry of deps.tops.values()) {
      entry.runtime.reloadProviderCatalog();
      deps.send(entry.view.id, {
        sessionUpdate: "config_option_update",
        configOptions: await deps.configOptions(entry),
      });
    }
  };

  app.onRequest(
    "_ogma/accounts/login",
    parser(
      z.object({
        providerId: z.string().min(1),
        method: z.enum(["api_key", "oauth"]),
      }),
    ),
    guard(async ({ params, signal, client }) => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      const loginId = randomUUID();
      await runtime.providerCatalog().login(params.providerId, params.method, {
        signal,
        async prompt(prompt: AuthPrompt) {
          const { signal: promptSignal, ...shown } = prompt;
          const answer = await client.request<{ value?: unknown }>(
            OGMA_LOGIN_PROMPT,
            { loginId, providerId: params.providerId, prompt: shown },
            {
              cancellationSignal: promptSignal
                ? AbortSignal.any([signal, promptSignal])
                : signal,
              stopWaitingOnCancel: true,
            },
          );
          if (typeof answer?.value !== "string")
            throw Error("The client returned no value");
          return answer.value;
        },
        notify(event: AuthEvent) {
          void client
            .notify(OGMA_LOGIN_EVENT, {
              loginId,
              providerId: params.providerId,
              event,
            })
            .catch((error) => deps.log(errorMessage(error)));
        },
      });
      await credentialsChanged();
      return { providerId: params.providerId };
    }),
  );

  app.onRequest(
    "_ogma/accounts/logout",
    parser(z.object({ providerId: z.string().min(1) })),
    guard(async ({ params, signal }) => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      await runtime.providerCatalog().logout(params.providerId, signal);
      await credentialsChanged();
      return {};
    }),
  );

  // File changes the session's tools made: list, diff, undo and redo.
  app.onRequest(
    "_ogma/changes/list",
    parser(sessionParams.extend({ cursor: z.string().optional() })),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const offset = params.cursor
        ? Number(Buffer.from(params.cursor, "base64url").toString("utf8"))
        : 0;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw acp.RequestError.invalidParams(undefined, "Unknown cursor");
      const all = await entry.runtime.changes.list(entry.view.id);
      const page = all.slice(offset, offset + CHANGE_PAGE);
      return {
        changes: page.map((change) => ({
          changeId: change.id,
          path: change.path,
          operation: change.before === null ? "add" : "modify",
          state: change.state,
          timestamp: change.timestamp,
          ...(change.runId ? { runId: change.runId } : {}),
          ...(change.origin?.callId
            ? { toolCallId: change.origin.callId }
            : {}),
        })),
        ...(offset + CHANGE_PAGE < all.length
          ? {
              nextCursor: Buffer.from(String(offset + CHANGE_PAGE)).toString(
                "base64url",
              ),
            }
          : {}),
      };
    }),
  );

  app.onRequest(
    "_ogma/changes/diff",
    parser(changeParams),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const diff = await changeContent(
        entry.runtime,
        entry.view.id,
        entry.view.cwd,
        params.changeId,
      ).catch(() => undefined);
      if (!diff)
        throw acp.RequestError.invalidParams(undefined, "Unknown change");
      return { diff };
    }),
  );

  for (const action of ["rollback", "redo"] as const)
    app.onRequest(
      `_ogma/changes/${action}`,
      parser(changeParams),
      guard(async ({ params, signal }) => {
        const entry = top(params.sessionId);
        if (action === "rollback")
          await entry.runtime.rollbackChange(
            entry.session,
            params.changeId,
            signal,
          );
        else
          await entry.runtime.redoChange(
            entry.session,
            params.changeId,
            signal,
          );
        return {};
      }),
    );

  // Branching and compaction make new sessions; resume them to use them.
  app.onRequest(
    "_ogma/session/fork_points",
    parser(sessionParams),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      return { points: await entry.runtime.forkPoints(entry.session) };
    }),
  );

  app.onRequest(
    "_ogma/session/fork",
    parser(
      sessionParams.extend({
        beforeSeq: z.number().int().positive().optional(),
      }),
    ),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const branch = await entry.runtime.fork(entry.session, params.beforeSeq);
      return { sessionId: branch.id };
    }),
  );

  app.onRequest(
    "_ogma/session/compact",
    parser(sessionParams.extend({ focus: z.string().max(2000).optional() })),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      const next = await entry.runtime.compact(entry.session, signal, {
        ...(params.focus ? { focus: params.focus } : {}),
      });
      return { sessionId: next.id };
    }),
  );

  app.onRequest(
    "_ogma/context/usage",
    parser(sessionParams),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      return { usage: await entry.view.agent!.contextUsage() };
    }),
  );
}
