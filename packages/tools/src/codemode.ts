import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import * as z from "zod";
import type {
  Plugin,
  ToolDefinition,
  ToolResult,
} from "../../core/src/types.ts";

const DESCRIPTION =
  "Run isolated JavaScript in a worker to compose tools. print(value) emits bounded output. No Node, filesystem, or direct network. Tools use normal permissions. Await every call; failures do not roll back side effects. A tool that refuses or fails resolves with isError: true; check it before using text.";

type Schema = Record<string, unknown>;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

// Zod lists defaulted fields as required; callers may still leave them out.
const hasDefault = (schema: unknown) =>
  !!schema && typeof schema === "object" && "default" in schema;

/** A JSON Schema as a compact TypeScript type, nested at most three deep. */
export function schemaType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Schema;
  if ("const" in s) return JSON.stringify(s.const);
  if (Array.isArray(s.enum))
    return s.enum.map((value) => JSON.stringify(value)).join(" | ");
  const union = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(union))
    return [...new Set(union.map((item) => schemaType(item, depth)))].join(
      " | ",
    );
  const type = Array.isArray(s.type) ? s.type : [s.type];
  const types = type.map((name): string => {
    switch (name) {
      case "string":
      case "boolean":
      case "null":
        return name;
      case "number":
      case "integer":
        return "number";
      case "array": {
        const item = schemaType(s.items, depth + 1);
        return /[ |]/.test(item) ? `(${item})[]` : `${item}[]`;
      }
      case "object": {
        const properties = (s.properties ?? {}) as Record<string, unknown>;
        const keys = Object.keys(properties);
        if (!keys.length) return "object";
        if (depth >= 3) return "object";
        const required = new Set(
          Array.isArray(s.required) ? (s.required as string[]) : [],
        );
        return `{ ${keys
          .map(
            (key) =>
              `${IDENTIFIER.test(key) ? key : JSON.stringify(key)}${required.has(key) && !hasDefault(properties[key]) ? "" : "?"}: ${schemaType(properties[key], depth + 1)}`,
          )
          .join("; ")} }`;
      }
      default:
        return "unknown";
    }
  });
  return types.join(" | ");
}

/** The codemode description for one request: its API, typed from the tools it carries. */
export function codemodeDescription(tools: readonly ToolDefinition[]) {
  const signatures = tools
    .filter((tool) => tool.name !== "codemode" && IDENTIFIER.test(tool.name))
    .map((tool) => `  ${tool.name}(args: ${schemaType(tool.parameters)}): R;`);
  return [
    DESCRIPTION,
    "type R = Promise<{ text: string; data?: unknown; isError?: boolean }>;",
    "declare function print(...values: unknown[]): void;",
    ...(signatures.length
      ? ["declare const tools: {", ...signatures, "};"]
      : []),
  ].join("\n");
}

/** A tool call as the script wrote it, for an error message. */
function callLabel(name: string, args: unknown) {
  const text = JSON.stringify(args) ?? "";
  return `${name}(${text.length > 200 ? `${text.slice(0, 199)}…` : text})`;
}
type Printed = { text: string; capped: boolean };

/** Codemode limits; every field is optional and falls back to the default. */
export type CodemodeLimits = {
  /** Wall time for one script, in milliseconds. */
  timeoutMs: number;
  /** Tool calls in flight at once. */
  concurrency: number;
  /** Printed text returned inline; the rest goes to an artifact. */
  outputChars: number;
  /** Printed bytes kept at all; later prints are dropped. */
  outputCapBytes: number;
  /** Serialized arguments of one tool call, in bytes. */
  argumentBytes: number;
  /** Serialized result of one tool call handed back to the script, in bytes. */
  resultBytes: number;
};
export const CODEMODE_DEFAULTS: CodemodeLimits = {
  timeoutMs: 120000,
  concurrency: 8,
  outputChars: 32000,
  outputCapBytes: 4 * 1024 * 1024,
  argumentBytes: 100000,
  resultBytes: 250000,
};

/** `codemode` in config.json: any subset of the limits, within sane bounds. */
export const CodemodeConfig = z
  .object({
    /**
     * "auto": the provider's own programmatic tool calling where the model
     * has it (Anthropic), Ogma's sandbox elsewhere; "native" or "local": only one.
     */
    engine: z.enum(["auto", "native", "local"]),
    timeoutMs: z.number().int().min(1000).max(1800000),
    concurrency: z.number().int().min(1).max(64),
    outputChars: z.number().int().min(1000).max(48000),
    outputCapBytes: z
      .number()
      .int()
      .min(1024)
      .max(64 * 1024 * 1024),
    argumentBytes: z
      .number()
      .int()
      .min(1024)
      .max(16 * 1024 * 1024),
    resultBytes: z
      .number()
      .int()
      .min(1024)
      .max(16 * 1024 * 1024),
  })
  .partial()
  .strict();

/** The script's result: printed text within bounds, failures listed last. */
async function finalize(
  printed: Printed,
  failures: string[],
  outputDirectory: string | undefined,
  limits: CodemodeLimits,
): Promise<ToolResult> {
  let text = printed.text;
  const notes: string[] = [];
  if (printed.capped)
    notes.push(
      `Printing stopped at ${Math.round(limits.outputCapBytes / 1024)} KB; later prints were dropped.`,
    );
  let artifact: string | undefined;
  if (text.length > limits.outputChars) {
    if (outputDirectory) {
      artifact = join(outputDirectory, `codemode-${randomUUID()}.txt`);
      try {
        await writeFile(artifact, text, { flag: "wx", mode: 0o600 });
      } catch {
        artifact = undefined;
      }
    }
    notes.push(
      `Output truncated at ${limits.outputChars} of ${text.length} characters${artifact ? `; complete output: ${artifact}` : ""}.`,
    );
    text = text.slice(0, limits.outputChars);
  }
  if (failures.length)
    notes.push(
      `${failures.length} tool call${failures.length === 1 ? "" : "s"} failed:\n${failures.slice(0, 5).join("\n")}${failures.length > 5 ? `\n… ${failures.length - 5} more` : ""}`,
    );
  return {
    text: [text, ...notes].join("\n\n"),
    ...(artifact ? { data: { artifact } } : {}),
  };
}

const timedOut = (ms: number) =>
  `Codemode timed out after ${ms < 10000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s; split the work, or raise codemode.timeoutMs in config.json`;

export function codemodePlugin(options: Partial<CodemodeLimits> = {}): Plugin {
  const limits = { ...CODEMODE_DEFAULTS, ...options };
  return {
    id: "ogma.codemode",
    apiVersion: 1,
    setup(host) {
      host.registerTool({
        name: "codemode",
        description: codemodeDescription([]),
        describe: codemodeDescription,
        schema: z.object({ code: z.string().max(32000) }),
        async execute({ code }, ctx) {
          const { timeoutMs } = limits;
          const abortBuffer = new SharedArrayBuffer(4);
          const abortFlag = new Int32Array(abortBuffer);
          const child = new AbortController();
          const worker = new Worker(
            new URL("./codemode-worker.mjs", import.meta.url),
            {
              workerData: {
                code,
                timeoutMessage: timedOut(timeoutMs),
                abortBuffer,
                timeoutMs,
                concurrency: limits.concurrency,
                outputCap: limits.outputCapBytes,
                argumentBytes: limits.argumentBytes,
              },
              resourceLimits: { maxOldGenerationSizeMb: 64 },
            },
          );
          let completed = false;
          const tasks = new Set<Promise<void>>();
          /** Failed calls, reported after the output even if the script ignored them. */
          const failures: string[] = [];
          try {
            const raw = await new Promise<Printed>((resolve, reject) => {
              const finish = (error: unknown, result?: Printed) => {
                if (completed) return;
                completed = true;
                clearTimeout(timer);
                ctx.signal.removeEventListener("abort", cancel);
                child.abort();
                Atomics.store(abortFlag, 0, 1);
                error ? reject(error) : resolve(result!);
              };
              const cancel = () => finish(Error("Codemode cancelled"));
              const timer = setTimeout(
                () => finish(Error(timedOut(timeoutMs))),
                timeoutMs + 1000,
              );
              ctx.signal.addEventListener("abort", cancel, { once: true });
              if (ctx.signal.aborted) {
                cancel();
                return;
              }
              worker.on("message", (message) => {
                if (completed) return;
                if (message.type === "done") {
                  finish(
                    message.error ? Error(message.error) : undefined,
                    message.result && {
                      ...message.result,
                      capped: message.capped === true,
                    },
                  );
                  return;
                }
                if (
                  message.type !== "invoke" ||
                  typeof message.name !== "string" ||
                  !Number.isSafeInteger(message.id)
                ) {
                  finish(Error("Invalid codemode worker request"));
                  return;
                }
                const task = ctx
                  .invoke(message.name, message.args, child.signal)
                  .then(
                    (result) => {
                      if (result.isError) {
                        const label = `${callLabel(message.name, message.args)} failed: `;
                        failures.push(
                          label +
                            result.text.replace(/\s+/g, " ").slice(0, 300),
                        );
                        result = { ...result, text: label + result.text };
                      }
                      if (!completed) {
                        const bounded = JSON.stringify(result);
                        worker.postMessage(
                          bounded.length > limits.resultBytes
                            ? {
                                type: "result",
                                id: message.id,
                                error: `${callLabel(message.name, message.args)} returned ${bounded.length} bytes, over the ${limits.resultBytes}-byte limit for scripts${result.data && typeof result.data === "object" && "artifact" in result.data ? `; its complete result: ${String(result.data.artifact)}` : ""}`,
                              }
                            : { type: "result", id: message.id, result },
                        );
                      }
                    },
                    (error) => {
                      if (!completed)
                        worker.postMessage({
                          type: "result",
                          id: message.id,
                          error: `${callLabel(message.name, message.args)} failed: ${error instanceof Error ? error.message : String(error)}`,
                        });
                    },
                  )
                  .finally(() => tasks.delete(task));
                tasks.add(task);
              });
              worker.once("error", (error) => finish(error));
              worker.once("exit", (code) => {
                if (!completed)
                  finish(Error(`Codemode worker exited (${code})`));
              });
            });
            return await finalize(raw, failures, ctx.outputDirectory, limits);
          } finally {
            child.abort();
            Atomics.store(abortFlag, 0, 1);
            await worker.terminate();
            await Promise.race([
              Promise.allSettled(tasks),
              new Promise((resolve) => {
                const timer = setTimeout(resolve, 500);
                timer.unref();
              }),
            ]);
          }
        },
      });
    },
  };
}
