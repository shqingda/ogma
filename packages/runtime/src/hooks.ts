// Hooks: shell commands that config.json runs on agent events.
//
//   "hooks": [
//     { "event": "tool.before", "matcher": "write_file|edit_file", "command": "./check.sh" },
//     { "event": "tool.after", "matcher": "shell", "command": "logger ogma" },
//     { "event": "run.end", "command": "say done" }
//   ]
//
// Each command gets the event as JSON on stdin and runs in the session's
// workspace with the user's permissions, outside the sandbox, like a plugin:
// only ~/.ogma/config.json can declare one. On tool.before, exit code 2 stops
// the tool and its stderr is the reason the model sees; on tool.after, exit
// code 2 gives its stderr to the model as feedback. Any other failure is a
// warning and changes nothing.
import { spawn } from "node:child_process";
import * as z from "zod";
import { cleanProcessEnv } from "../../tools/src/process.ts";

export const HooksConfig = z
  .array(
    z.object({
      event: z.enum(["tool.before", "tool.after", "run.end"]),
      /** A regular expression for the whole tool name; every tool when absent. */
      matcher: z
        .string()
        .max(500)
        .refine((value) => {
          try {
            new RegExp(value);
            return true;
          } catch {
            return false;
          }
        }, "matcher must be a regular expression")
        .optional(),
      command: z.string().min(1).max(4000),
      timeoutMs: z.number().int().min(100).max(120_000).default(10_000),
    }),
  )
  .max(50);
export type Hook = z.infer<typeof HooksConfig>[number];
type Outcome = {
  hook: Hook;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

const MAX_OUTPUT = 16 * 1024;
const MAX_INPUT_TEXT = 64 * 1024;

function runHook(
  hook: Hook,
  cwd: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
) {
  return new Promise<Outcome>((done) => {
    const timeout = AbortSignal.timeout(hook.timeoutMs);
    const child = spawn("/bin/sh", ["-c", hook.command], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...cleanProcessEnv(),
        OGMA_HOOK_EVENT: String(payload.event),
        ...(typeof payload.sessionId === "string"
          ? { OGMA_SESSION_ID: payload.sessionId }
          : {}),
        ...(typeof payload.tool === "string"
          ? { OGMA_TOOL: payload.tool }
          : {}),
      },
      signal: AbortSignal.any([signal, timeout]),
      detached: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      done({
        hook,
        code,
        stdout: stdout.slice(0, MAX_OUTPUT).trim(),
        stderr: stderr.slice(0, MAX_OUTPUT).trim(),
        timedOut: timeout.aborted,
      });
    };
    child.on("error", (error) => {
      if (!stderr) stderr = (error as Error).message;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload) + "\n");
  });
}

const describe = (outcome: Outcome) =>
  outcome.timedOut
    ? `timed out after ${outcome.hook.timeoutMs} ms`
    : `exited with ${outcome.code ?? "an error"}${outcome.stderr ? `: ${outcome.stderr}` : ""}`;

export class Hooks {
  constructor(private readonly hooks: Hook[]) {}

  get size() {
    return this.hooks.length;
  }

  private matching(event: Hook["event"], tool?: string) {
    return this.hooks.filter(
      (hook) =>
        hook.event === event &&
        (!hook.matcher ||
          tool === undefined ||
          new RegExp(`^(?:${hook.matcher})$`).test(tool)),
    );
  }

  /** Runs tool.before hooks in order; the first exit code 2 blocks the tool. */
  async before(
    tool: string,
    args: unknown,
    context: { cwd: string; sessionId: string; signal: AbortSignal },
  ) {
    const warnings: string[] = [];
    for (const hook of this.matching("tool.before", tool)) {
      const outcome = await runHook(
        hook,
        context.cwd,
        {
          event: "tool.before",
          sessionId: context.sessionId,
          cwd: context.cwd,
          tool,
          arguments: args,
        },
        context.signal,
      );
      context.signal.throwIfAborted();
      if (outcome.code === 2)
        return {
          blocked: `Blocked by a tool.before hook (${hook.command}): ${outcome.stderr || "no reason given"}`,
          warnings,
        };
      if (outcome.code !== 0)
        warnings.push(`tool.before hook ${hook.command} ${describe(outcome)}`);
    }
    return { warnings };
  }

  /** Runs tool.after hooks; exit code 2 gives the model the hook's stderr. */
  async after(
    tool: string,
    args: unknown,
    result: { text: string; isError?: boolean },
    context: { cwd: string; sessionId: string; signal: AbortSignal },
  ) {
    const notes: string[] = [];
    for (const hook of this.matching("tool.after", tool)) {
      const outcome = await runHook(
        hook,
        context.cwd,
        {
          event: "tool.after",
          sessionId: context.sessionId,
          cwd: context.cwd,
          tool,
          arguments: args,
          result: {
            text: result.text.slice(0, MAX_INPUT_TEXT),
            isError: result.isError === true,
          },
        },
        context.signal,
      );
      context.signal.throwIfAborted();
      if (outcome.code === 2)
        notes.push(
          `Feedback from a tool.after hook (${hook.command}): ${outcome.stderr || "(empty)"}`,
        );
      else if (outcome.code !== 0)
        notes.push(`tool.after hook ${hook.command} ${describe(outcome)}`);
    }
    return notes;
  }

  /** run.end hooks run in the background; their results are not waited for. */
  runEnd(payload: {
    sessionId: string;
    cwd: string;
    runId?: unknown;
    status?: unknown;
  }) {
    const hooks = this.matching("run.end");
    return Promise.all(
      hooks.map((hook) =>
        runHook(
          hook,
          payload.cwd,
          { event: "run.end", ...payload },
          AbortSignal.timeout(hook.timeoutMs),
        ),
      ),
    );
  }
}
