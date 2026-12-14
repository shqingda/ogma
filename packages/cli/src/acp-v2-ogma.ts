// Ogma's own operations over ACP v2, as `_ogma/*` extension methods. They are
// listed in `initialize` under
// `capabilities._meta["dev.ogma/extensions"].methods`; the wire
// format is in docs/specs/acp-ogma-extensions.md.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as z from "zod";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { Runtime, RuntimeOptions } from "@ogma/runtime";
import type { AuthEvent, AuthPrompt } from "@ogma/provider/types";
import { errorMessage, sleep } from "@ogma/core/util";
import type { TopSession } from "./acp-v2-connection.ts";

const ACCOUNT_LABEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_NAME =
  /^[A-Za-z0-9][\w.-]{0,63}(?:@[a-z0-9]+(?:-[a-z0-9]+)*)?\/[^\s/][^\s]{0,199}$/;
const FallbackConfig = z
  .array(
    z.string().regex(/^[^/\s@]+(?:@[a-z0-9-]+)?\/\S+$/, "Use provider/model"),
  )
  .max(4);
const ModelRoleConfig = z.string().regex(MODEL_NAME);

/** The `_meta` key in `initialize` capabilities that lists the methods. */
export const OGMA_META = "dev.ogma/extensions";
export const OGMA_METHODS = [
  "_ogma/accounts/list",
  "_ogma/accounts/quota",
  "_ogma/accounts/login",
  "_ogma/accounts/logout",
  "_ogma/changes/list",
  "_ogma/changes/diff",
  "_ogma/changes/rollback",
  "_ogma/changes/redo",
  "_ogma/changes/amend",
  "_ogma/session/fork_points",
  "_ogma/session/fork",
  "_ogma/session/clear_mode",
  "_ogma/plan/get",
  "_ogma/plan/approve",
  "_ogma/session/compact",
  "_ogma/context/usage",
  "_ogma/session/steer",
  "_ogma/session/retitle",
  "_ogma/session/rewind",
  "_ogma/resources/list",
  "_ogma/resources/reload",
  "_ogma/settings/get",
  "_ogma/settings/set",
  "_ogma/session/suggest",
  "_ogma/session/side_question",
  "_ogma/worktree/list",
  "_ogma/worktree/create",
] as const;
/** Agent → client notification: a fallback model answered in a session. */
export const OGMA_FALLBACK = "_ogma/session/fallback";
/** Agent → client notification: the next piece of a side question's answer. */
export const OGMA_SIDE_CHUNK = "_ogma/session/side_question_chunk";
/** Agent → client notification: what became of a steering message. */
export const OGMA_STEERED = "_ogma/session/steered";
/** Agent → client request that has the client run its hooks for a tool. */
export const OGMA_HOOKS = "_ogma/hooks/run";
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
  /** Reports steering messages their run ended without using. */
  settleSteering(entry: TopSession): Promise<void>;
  /** Generates the session's title; undefined when there is nothing yet. */
  retitle(entry: TopSession, signal?: AbortSignal): Promise<string | undefined>;
  /** Every workspace's runtime on this connection. */
  runtimes(): Promise<Runtime[]>;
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
/** A label for another account of a provider (see `accountKey`). */
const accountLabel = z
  .string()
  .max(32)
  .regex(ACCOUNT_LABEL, "Use lowercase letters, digits and single hyphens")
  .refine((label) => label !== "default", "default names the default account");
/** `provider/model` or `provider@account/model`; null clears the setting. */
const modelSetting = z
  .string()
  .regex(MODEL_NAME, "Use provider/model or provider@account/model")
  .nullable()
  .optional();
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
        // `$/cancel_request` is answered as a cancellation, not a failure.
        if (context.signal.aborted) throw acp.RequestError.requestCancelled();
        throw failed(error);
      }
    };

  /**
   * Refuses while the session works. The agent lets go of a run just after
   * the client hears `idle`, so a client that acts at once waits for that.
   */
  const settled = async (entry: TopSession, signal: AbortSignal) => {
    const until = Date.now() + 5000;
    while (entry.view.state === "idle" && Date.now() < until) {
      if (!entry.view.agent?.busy) return;
      signal.throwIfAborted();
      await sleep(10);
    }
    throw acp.RequestError.invalidRequest(
      undefined,
      "Stop the running work first",
    );
  };

  // Accounts: the providers Ogma can sign in to, shared by every workspace.
  app.onRequest(
    "_ogma/accounts/list",
    parser(z.object({}).passthrough()),
    guard(async () => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      const catalog = runtime.providerCatalog();
      return {
        providers: await catalog.providers(),
        accounts: await catalog.accounts(),
      };
    }),
  );

  app.onRequest(
    "_ogma/accounts/quota",
    parser(
      z.object({
        providerId: z.string().min(1),
        account: accountLabel.optional(),
      }),
    ),
    guard(async ({ params, signal }) => {
      const [runtime, { accountQuota }] = await Promise.all([
        deps.runtimeFor(deps.options.cwd),
        import("@ogma/provider/quota"),
      ]);
      return accountQuota(
        runtime.providerCatalog().credentials,
        params.providerId,
        params.account,
        signal,
      );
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
        account: accountLabel.optional(),
      }),
    ),
    guard(async ({ params, signal, client }) => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      const loginId = randomUUID();
      await runtime.providerCatalog().login(
        params.providerId,
        params.method,
        {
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
        },
        params.account,
      );
      await credentialsChanged();
      return {
        providerId: params.providerId,
        ...(params.account ? { account: params.account } : {}),
      };
    }),
  );

  app.onRequest(
    "_ogma/accounts/logout",
    parser(
      z.object({
        providerId: z.string().min(1),
        account: accountLabel.optional(),
      }),
    ),
    guard(async ({ params, signal }) => {
      const runtime = await deps.runtimeFor(deps.options.cwd);
      await runtime
        .providerCatalog()
        .logout(params.providerId, signal, params.account);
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
          before: change.before,
          after: change.after,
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
    parser(changeParams.extend({ full: z.boolean().optional() })),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const { changeContent } = await import("./acp-v2-diff.ts");
      const diff = await changeContent(
        entry.runtime,
        entry.view.id,
        entry.view.cwd,
        params.changeId,
      ).catch(() => undefined);
      if (!diff)
        throw acp.RequestError.invalidParams(undefined, "Unknown change");
      if (!params.full) return { diff };
      const { before, after } = await entry.runtime.changes.detail(
        entry.view.id,
        params.changeId,
      );
      return { diff, before: before ?? null, after };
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

  app.onRequest(
    "_ogma/changes/amend",
    parser(changeParams.extend({ text: z.string().max(16 * 1024 * 1024) })),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      await entry.runtime.amendChange(
        entry.session,
        params.changeId,
        params.text,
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
        cwd: z
          .string()
          .refine((path) => isAbsolute(path), "Must be absolute")
          .optional(),
      }),
    ),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const branch = await entry.runtime.fork(
        entry.session,
        params.beforeSeq,
        params.cwd,
      );
      return { sessionId: branch.id };
    }),
  );

  // `session/set_config_option` can choose a mode but not go back to none,
  // which also asks before workspace edits and sandboxed commands.
  app.onRequest(
    "_ogma/session/clear_mode",
    parser(sessionParams),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      entry.runtime.setSessionPermissionMode(entry.session.id, undefined);
      return { configOptions: await deps.configOptions(entry) };
    }),
  );

  app.onRequest(
    "_ogma/plan/get",
    parser(sessionParams),
    guard(async ({ params }) => {
      const { runtime, session } = top(params.sessionId);
      await runtime.planning.load(session.id);
      return {
        ...runtime.planning.get(session.id),
        progress: await runtime.planProgress(session.id),
      };
    }),
  );
  app.onRequest(
    "_ogma/plan/approve",
    parser(sessionParams.extend({ planId: z.string().uuid() })),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      await settled(entry, signal);
      const [{ planExecutionPrompt }, plan] = await Promise.all([
        import("@ogma/runtime/planning"),
        entry.runtime.approvePlan(entry.session, params.planId),
      ]);
      return {
        prompt: planExecutionPrompt(plan),
        configOptions: await deps.configOptions(entry),
      };
    }),
  );

  app.onRequest(
    "_ogma/session/compact",
    parser(sessionParams.extend({ focus: z.string().max(2000).optional() })),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      await settled(entry, signal);
      let summary = "";
      const next = await entry.runtime.compact(entry.session, signal, {
        ...(params.focus ? { focus: params.focus } : {}),
        onSummary: (text) => {
          summary = text;
        },
      });
      return { sessionId: next.id, summary };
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

  app.onRequest(
    "_ogma/session/steer",
    parser(
      sessionParams.extend({
        text: z
          .string()
          .max(100_000)
          .refine((text) => text.trim().length > 0, "Cannot be empty"),
      }),
    ),
    guard(async ({ params }) => {
      const entry = top(params.sessionId);
      const agent = entry.view.agent!;
      const { runId } = agent.snapshot();
      const before = new Set(agent.pendingSteering().map(({ id }) => id));
      let steeringId: string;
      try {
        if (!runId) throw Error("No run is active; send a prompt instead");
        // Bound to this run: it never reaches a later, unrelated one.
        steeringId = await agent.steer(params.text, undefined, runId);
      } catch (error) {
        // The run ended while the message was being saved.
        for (const item of agent.pendingSteering())
          if (!before.has(item.id) && item.recovered)
            await agent.removeSteering(item.id).catch(() => {});
        throw acp.RequestError.invalidRequest(undefined, errorMessage(error));
      }
      entry.steering.add(steeringId);
      if (agent.snapshot().runId !== runId || !agent.busy)
        await deps.settleSteering(entry);
      return { steeringId };
    }),
  );

  app.onRequest(
    "_ogma/session/retitle",
    parser(sessionParams),
    guard(async ({ params, signal }) => {
      const title = await deps.retitle(top(params.sessionId), signal);
      if (!title)
        throw acp.RequestError.invalidRequest(
          undefined,
          "The session has no conversation to title yet",
        );
      return { title };
    }),
  );

  app.onRequest(
    "_ogma/session/rewind",
    parser(
      sessionParams.extend({
        beforeSeq: z.number().int().positive(),
        action: z.enum(["code", "conversation", "both", "summarize"]),
      }),
    ),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      await settled(entry, signal);
      const points = await entry.runtime.forkPoints(entry.session);
      if (!points.some((point) => point.seq === params.beforeSeq))
        throw acp.RequestError.invalidParams(
          undefined,
          "beforeSeq must name one of the session's prompts",
        );
      // The turns from the prompt on become a summary; files stay.
      if (params.action === "summarize") {
        const next = await entry.runtime.compact(entry.session, signal, {
          fromSeq: params.beforeSeq,
        });
        return { rolledBack: [], sessionId: next.id };
      }
      const code =
        params.action === "conversation"
          ? { rolledBack: [] as string[] }
          : await entry.runtime.rewindCode(
              entry.session,
              params.beforeSeq,
              signal,
            );
      // A conflict leaves the conversation as it is.
      const branch =
        params.action !== "code" && !("conflict" in code && code.conflict)
          ? await entry.runtime.fork(entry.session, params.beforeSeq)
          : undefined;
      return { ...code, ...(branch ? { sessionId: branch.id } : {}) };
    }),
  );

  const resourceFields = z.object({
    cwd: z
      .string()
      .refine(isAbsolute, "cwd must be an absolute path")
      .optional(),
  });
  const resourceParams = parser(resourceFields);
  const reloadParams = parser(
    resourceFields.extend({
      skills: z
        .object({
          directories: z
            .array(
              z.string().refine(isAbsolute, "directories must be absolute"),
            )
            .max(100),
          disabled: z.array(z.string().min(1)).max(1000),
        })
        .optional(),
    }),
  );
  app.onRequest(
    "_ogma/resources/list",
    resourceParams,
    guard(async ({ params }) => {
      const cwd = params.cwd ?? deps.options.cwd;
      const home = deps.options.home ?? join(homedir(), ".ogma");
      const runtime = await deps.runtimeFor(cwd);
      const config = await readFile(join(home, "config.json"), "utf8")
        .then((text) => JSON.parse(text) as Record<string, any>)
        .catch(() => ({}) as Record<string, any>);
      const [{ loadAgentRoles }, { promptCompletions }] = await Promise.all([
        import("@ogma/runtime/agent-roles"),
        import("./prompt-commands.ts"),
      ]);
      const { roles } = await loadAgentRoles(home, cwd);
      const { commands } = await promptCompletions(home, cwd);
      const servers = (config.mcpServers ?? {}) as Record<string, any>;
      return {
        skills: runtime.resources.skills.map(({ name, description, path }) => ({
          name,
          description,
          path,
        })),
        instructions: runtime.resources.instructions,
        roles: roles.map(({ name, description, model, tools, path }) => ({
          name,
          description,
          ...(model ? { model } : {}),
          ...(tools ? { tools } : {}),
          path,
        })),
        promptTemplates: commands.map((command) => ({
          name: command.name,
          ...(command.description ? { description: command.description } : {}),
        })),
        hooks: Array.isArray(config.hooks) ? config.hooks : [],
        // Commands and URLs only: environment values may be secrets.
        mcpServers: Object.entries(servers).map(([name, server]) => ({
          name,
          ...(typeof server?.command === "string"
            ? { command: server.command, args: server.args ?? [] }
            : { url: String(server?.url ?? "") }),
        })),
      };
    }),
  );

  app.onRequest(
    "_ogma/resources/reload",
    reloadParams,
    guard(async ({ params }) => {
      const runtime = await deps.runtimeFor(params.cwd ?? deps.options.cwd);
      await runtime.reloadResources(params.skills);
      return {};
    }),
  );

  // Model roles in config.json, for every workspace of this connection.
  const home = () => deps.options.home ?? join(homedir(), ".ogma");
  const settingsOf = async () => {
    const { readConfigFile } = await import("@ogma/runtime/config-file");
    const config = await readConfigFile(
      home(),
      AbortSignal.timeout(10000),
    ).catch(() => ({}) as Record<string, unknown>);
    return {
      subagentModel:
        ModelRoleConfig.catch(undefined).parse(config.subagentModel) ?? null,
      lightModel:
        ModelRoleConfig.catch(undefined).parse(config.lightModel) ?? null,
      fallback: FallbackConfig.catch([]).parse(config.fallback ?? []),
    };
  };
  app.onRequest(
    "_ogma/settings/get",
    parser(z.object({})),
    guard(() => settingsOf()),
  );
  app.onRequest(
    "_ogma/settings/set",
    parser(
      z.object({
        subagentModel: modelSetting,
        lightModel: modelSetting,
        fallback: FallbackConfig.optional(),
      }),
    ),
    guard(async ({ params, signal }) => {
      const { updateConfigFile } = await import("@ogma/runtime/config-file");
      await updateConfigFile(home(), signal, (config) => {
        for (const key of [
          "subagentModel",
          "lightModel",
          "fallback",
        ] as const) {
          const value = params[key];
          if (value === null) delete config[key];
          else if (value !== undefined) config[key] = value;
        }
      });
      const settings = await settingsOf();
      for (const runtime of await deps.runtimes()) {
        runtime.subagentModel = settings.subagentModel ?? undefined;
        runtime.lightModel = settings.lightModel ?? undefined;
        runtime.fallbackModels = settings.fallback;
      }
      return settings;
    }),
  );

  app.onRequest(
    "_ogma/session/suggest",
    parser(sessionParams),
    guard(async ({ params, signal }) => {
      const entry = top(params.sessionId);
      const suggestion = await entry.runtime.suggestNext(entry.session, signal);
      return { suggestion: suggestion ?? null };
    }),
  );

  app.onRequest(
    "_ogma/session/side_question",
    parser(
      sessionParams.extend({
        question: z.string().min(1).max(16000),
        questionId: z.string().min(1).max(200).optional(),
      }),
    ),
    guard(async ({ params, signal, client }) => {
      const { sessionId, questionId } = params;
      const entry = top(sessionId);
      return {
        answer: await entry.runtime.sideQuestion(
          entry.session,
          params.question,
          signal,
          // Only a client that named the question can tell its pieces apart.
          questionId === undefined
            ? undefined
            : (text) =>
                client.notify(OGMA_SIDE_CHUNK, { sessionId, questionId, text }),
        ),
      };
    }),
  );

  const worktreeParams = z.object({
    cwd: z.string().refine(isAbsolute, "cwd must be an absolute path"),
  });
  const gitFailure = (error: unknown) =>
    acp.RequestError.invalidRequest(undefined, errorMessage(error));
  app.onRequest(
    "_ogma/worktree/list",
    parser(worktreeParams),
    guard(async ({ params }) => {
      const { listWorktrees } = await import("@ogma/runtime/worktree");
      return {
        worktrees: await listWorktrees(params.cwd).catch((error) => {
          throw gitFailure(error);
        }),
      };
    }),
  );
  app.onRequest(
    "_ogma/worktree/create",
    parser(worktreeParams.extend({ name: z.string().min(1).max(100) })),
    guard(async ({ params }) => {
      const { createWorktree } = await import("@ogma/runtime/worktree");
      return createWorktree(params.cwd, params.name).catch((error) => {
        throw gitFailure(error);
      });
    }),
  );
}
