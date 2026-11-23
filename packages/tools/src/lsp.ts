import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";
import * as z from "zod";
import { resolvePath } from "./index.ts";
import type { Plugin } from "../../core/src/types.ts";
export const LspServers = z.record(
  z.string(),
  z.object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    extensions: z.array(z.string()),
  }),
);
class LspClient {
  private buffer = Buffer.alloc(0);
  private next = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private versions = new Map<string, number>();
  readonly diagnostics = new Map<string, any>();
  /** How many times each document's diagnostics were published. */
  private published = new Map<string, number>();
  private waiters = new Set<{
    uri: string;
    after: number;
    version: number;
    resolve: (params: any) => void;
  }>();
  private child: ChildProcessWithoutNullStreams;
  constructor(command: string, args: string[], cwd: string) {
    this.child = spawn(command, args, {
      cwd,
      stdio: "pipe",
      env: Object.fromEntries(
        ["PATH", "HOME", "TMPDIR", "LANG"].flatMap((k) =>
          process.env[k] ? [[k, process.env[k]]] : [],
        ),
      ),
    });
    this.child.stdout.on("data", (data) => {
      this.buffer = Buffer.concat([this.buffer, data]);
      if (this.buffer.length > 2_000_000) {
        this.close();
        return;
      }
      for (;;) {
        const split = this.buffer.indexOf("\r\n\r\n");
        if (split < 0) return;
        const length = Number(
          this.buffer
            .subarray(0, split)
            .toString()
            .match(/Content-Length:\s*(\d+)/i)?.[1],
        );
        if (!Number.isSafeInteger(length) || length > 1_000_000) {
          this.close();
          return;
        }
        if (this.buffer.length < split + 4 + length) return;
        const body = this.buffer.subarray(split + 4, split + 4 + length);
        this.buffer = this.buffer.subarray(split + 4 + length);
        try {
          const message = JSON.parse(body.toString());
          if (message.method === "textDocument/publishDiagnostics") {
            const uri = message.params.uri;
            this.diagnostics.set(uri, message.params);
            const count = (this.published.get(uri) ?? 0) + 1;
            this.published.set(uri, count);
            for (const waiter of this.waiters)
              if (
                waiter.uri === uri &&
                count > waiter.after &&
                (typeof message.params.version !== "number" ||
                  message.params.version >= waiter.version)
              ) {
                this.waiters.delete(waiter);
                waiter.resolve(message.params);
              }
          } else if (message.id !== undefined) {
            const p = this.pending.get(message.id);
            if (p) {
              clearTimeout(p.timer);
              this.pending.delete(message.id);
              message.error
                ? p.reject(Error(message.error.message))
                : p.resolve(message.result);
            } else if (message.method)
              this.send({ jsonrpc: "2.0", id: message.id, result: null });
          }
        } catch {
          this.close();
          return;
        }
      }
    });
    this.child.stderr.resume();
    this.child.on("error", () => this.close());
    this.child.on("exit", () => this.close());
  }
  private send(value: unknown) {
    const text = JSON.stringify(value);
    this.child.stdin.write(
      `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
    );
  }
  request(method: string, params: unknown, signal?: AbortSignal): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.send({
          jsonrpc: "2.0",
          method: "$/cancelRequest",
          params: { id },
        });
        const p = this.pending.get(id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(id);
          reject(Error("LSP request cancelled"));
        }
      };
      if (signal?.aborted) {
        reject(Error("Cancelled"));
        return;
      }
      signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", cancel);
        this.pending.delete(id);
        reject(Error(`LSP timeout: ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener("abort", cancel);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener("abort", cancel);
          reject(e);
        },
        timer,
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }
  /** Send the new text and wait for the diagnostics the server publishes for it. */
  async change(
    uri: string,
    text: string,
    languageId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ version: number; params?: any }> {
    const after = this.published.get(uri) ?? 0;
    const version = this.open(uri, text, languageId);
    let waiter: Parameters<(typeof this.waiters)["add"]>[0] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const params = await new Promise<any>((resolve, reject) => {
        waiter = { uri, after, version, resolve };
        this.waiters.add(waiter);
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      return { version, params };
    } finally {
      if (waiter) this.waiters.delete(waiter);
      clearTimeout(timer);
      if (abort) signal.removeEventListener("abort", abort);
    }
  }
  open(uri: string, text: string, languageId: string) {
    const previous = this.versions.get(uri);
    const version = (previous ?? 0) + 1;
    this.versions.set(uri, version);
    if (previous)
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    else
      this.notify("textDocument/didOpen", {
        textDocument: { uri, version, languageId, text },
      });
    return version;
  }
  close() {
    for (const waiter of this.waiters) waiter.resolve(undefined);
    this.waiters.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error("LSP connection closed"));
    }
    this.pending.clear();
    if (!this.child.killed) this.child.kill();
  }
}
const severities = ["", "error", "warning", "info", "hint"];

/** Errors and warnings first, at most 20 lines; info and hints are only counted. */
export function formatDiagnostics(
  name: string,
  language: string,
  diagnostics: Array<{
    range?: { start?: { line?: number; character?: number } };
    severity?: number;
    message?: string;
    source?: string;
  }>,
) {
  const level = (d: { severity?: number }) =>
    d.severity && d.severity >= 1 && d.severity <= 4 ? d.severity : 1;
  const count = (test: (n: number) => boolean) =>
    diagnostics.filter((d) => test(level(d))).length;
  const errors = count((n) => n === 1);
  const warnings = count((n) => n === 2);
  const other = count((n) => n > 2);
  const summary =
    [
      errors && `${errors} error${errors === 1 ? "" : "s"}`,
      warnings && `${warnings} warning${warnings === 1 ? "" : "s"}`,
      other && `${other} info/hint`,
    ]
      .filter(Boolean)
      .join(", ") || "no problems";
  const shown = diagnostics
    .filter((d) => level(d) <= 2)
    .sort((a, b) => level(a) - level(b))
    .slice(0, 20)
    .map((d) => {
      const at = d.range?.start ?? {};
      const message = String(d.message ?? "")
        .split("\n")[0]!
        .slice(0, 300);
      return `  ${(at.line ?? 0) + 1}:${(at.character ?? 0) + 1} ${severities[level(d)]}: ${message}${d.source ? ` [${d.source}]` : ""}`;
    });
  const hidden = errors + warnings - shown.length;
  return [
    `LSP diagnostics for ${name} (${language}): ${summary}`,
    ...shown,
    ...(hidden > 0 ? [`  … ${hidden} more`] : []),
  ].join("\n");
}

/** Configured language servers, started on first use with approval. */
export class LanguageServers {
  private clients = new Map<string, LspClient>();
  private starting = new Map<string, Promise<LspClient>>();
  /** Sessions that declined to start a server: edits do not ask again. */
  private declined = new Set<string>();
  constructor(private readonly servers: z.infer<typeof LspServers>) {}

  find(path: string) {
    return Object.entries(this.servers).find(([, v]) =>
      v.extensions.some((ext) => path.endsWith(ext)),
    );
  }

  async client(
    language: string,
    cwd: string,
    approve: (reason: string) => Promise<boolean>,
    signal: AbortSignal,
  ) {
    const existing = this.clients.get(language);
    if (existing) return existing;
    let pending = this.starting.get(language);
    if (!pending) {
      const config = this.servers[language]!;
      if (
        !(await approve(
          `Start language server ${config.command}. This configured server has host access.`,
        ))
      )
        throw Error("Permission denied");
      pending = (async () => {
        const client = new LspClient(config.command, config.args, cwd);
        try {
          await client.request(
            "initialize",
            {
              processId: process.pid,
              rootUri: pathToFileURL(cwd).href,
              capabilities: {
                textDocument: {
                  publishDiagnostics: { versionSupport: true },
                },
              },
            },
            signal,
          );
          client.notify("initialized", {});
          this.clients.set(language, client);
          return client;
        } catch (e) {
          client.close();
          throw e;
        }
      })().finally(() => this.starting.delete(language));
      this.starting.set(language, pending);
    }
    return pending;
  }

  /**
   * Diagnostics for a file just written, or undefined when no server is
   * configured for it or the user declined to start one in this session.
   */
  async afterWrite(
    path: string,
    context: {
      cwd: string;
      sessionId: string;
      signal: AbortSignal;
      approve: (reason: string) => Promise<boolean>;
    },
    timeoutMs = 4000,
  ) {
    const resolved = await resolvePath(context.cwd, path);
    if (!resolved.inside) return undefined;
    const entry = this.find(resolved.path);
    if (!entry) return undefined;
    const [language] = entry;
    const key = `${context.sessionId}\0${language}`;
    if (this.declined.has(key)) return undefined;
    let client: LspClient;
    try {
      client = await this.client(
        language,
        context.cwd,
        context.approve,
        context.signal,
      );
    } catch (error) {
      if ((error as Error).message === "Permission denied") {
        this.declined.add(key);
        return undefined;
      }
      throw error;
    }
    const content = await readFile(resolved.path, "utf8");
    if (content.length > 1_000_000) return undefined;
    const name = relative(context.cwd, resolved.path);
    const { params } = await client.change(
      pathToFileURL(resolved.path).href,
      content,
      language,
      timeoutMs,
      context.signal,
    );
    if (!params)
      return `LSP diagnostics for ${name} (${language}): none reported within ${timeoutMs / 1000} s`;
    return formatDiagnostics(name, language, params.diagnostics ?? []);
  }

  close() {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}

export function lspPlugin(
  servers: z.infer<typeof LspServers> | LanguageServers,
): Plugin {
  const manager =
    servers instanceof LanguageServers ? servers : new LanguageServers(servers);
  return {
    id: "ogma.lsp",
    apiVersion: 1,
    setup(host) {
      host.registerTool({
        name: "lsp",
        description:
          "Get definitions, references, symbols, or diagnostics from an explicitly configured language server. Lines/columns are 1-based; results use LSP 0-based positions.",
        schema: z.object({
          path: z.string(),
          operation: z.enum([
            "definition",
            "references",
            "symbols",
            "diagnostics",
          ]),
          line: z.number().int().min(1).default(1),
          column: z.number().int().min(1).default(1),
        }),
        async execute(args, ctx) {
          const resolved = await resolvePath(ctx.cwd, args.path);
          if (!resolved.inside)
            throw Error("LSP file must be inside the workspace");
          const entry = manager.find(resolved.path);
          if (!entry)
            throw Error("No configured language server for this file");
          const [language] = entry;
          const client = await manager.client(
            language,
            ctx.cwd,
            (reason) => ctx.approve(reason),
            ctx.signal,
          );
          const uri = pathToFileURL(resolved.path).href;
          const content = await readFile(resolved.path, "utf8");
          if (content.length > 1_000_000)
            throw Error("File exceeds LSP input limit");
          const version = client.open(uri, content, language);
          const params = {
            textDocument: { uri },
            position: { line: args.line - 1, character: args.column - 1 },
            context: { includeDeclaration: true },
          };
          let result: unknown;
          if (args.operation === "diagnostics") {
            await client.request(
              "textDocument/documentSymbol",
              { textDocument: { uri } },
              ctx.signal,
            );
            const diagnostics = client.diagnostics.get(uri);
            result = {
              ...diagnostics,
              requestedVersion: version,
              stale: diagnostics?.version !== version,
            };
          } else
            result = await client.request(
              `textDocument/${args.operation === "symbols" ? "documentSymbol" : args.operation}`,
              params,
              ctx.signal,
            );
          return {
            text: JSON.stringify(result ?? null),
            data: { uri, version, result },
          };
        },
      });
      return async () => manager.close();
    },
  };
}
