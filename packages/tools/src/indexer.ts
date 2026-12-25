import * as z from "zod";
import { isUtf8 } from "node:buffer";
import { runProcess, resolvePath } from "./index.ts";
import { sensitivePath } from "./workspace.ts";
import { readFileBytes, isFileTooLarge } from "./secure-files.ts";
import { cleanProcessEnv } from "./process.ts";
import type { Plugin, ToolContext } from "@ogma/core/types";
import { sha256Hex } from "@ogma/core/util";
export type Chunk = {
  id: string;
  workspace: string;
  path: string;
  line: number;
  text: string;
  hash: string;
  vector?: number[];
  model?: string;
};
export interface IndexStore {
  indexReplace(workspace: string, path: string, chunks: Chunk[]): Promise<void>;
  indexFiles(workspace: string): Promise<Array<{ path: string; hash: string }>>;
  indexPrune(workspace: string, paths: string[]): Promise<void>;
  indexSearch(
    workspace: string,
    query: string,
    vector?: number[],
    model?: string,
  ): Promise<Chunk[]>;
}
/** Index quotas; the storage worker's vector scan uses the same chunk cap. */
export const INDEX_MAX_FILES = 2000;
export const INDEX_MAX_CHUNKS = 10000;
export const EmbeddingConfig = z.object({
  url: z.url(),
  model: z.string(),
  apiKeyEnv: z.string().optional(),
});
export function indexPlugin(
  store: IndexStore,
  embedding?: z.infer<typeof EmbeddingConfig>,
): Plugin {
  return {
    id: "ogma.index",
    apiVersion: 1,
    setup(host) {
      const embed = async (texts: string[], ctx: ToolContext) => {
        if (!embedding) return undefined;
        const key = embedding.apiKeyEnv
          ? process.env[embedding.apiKeyEnv]
          : undefined;
        const response = await fetch(embedding.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({ model: embedding.model, input: texts }),
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok)
          throw Error(`Embedding provider returned ${response.status}`);
        const body = (await response.json()) as any;
        const data = (body.data as any[])
          ?.sort((a, b) => a.index - b.index)
          .map((row) => row.embedding);
        if (
          !Array.isArray(data) ||
          data.length !== texts.length ||
          data.some(
            (v) =>
              !Array.isArray(v) ||
              !v.length ||
              v.length > 4096 ||
              v.some((n) => typeof n !== "number" || !Number.isFinite(n)),
          )
        )
          throw Error("Invalid embedding response");
        return data as number[][];
      };
      host.registerTool({
        name: "index_codebase",
        description: `Build or refresh an optional local search index. Respects ignore files, caps ${INDEX_MAX_FILES} files / ${INDEX_MAX_CHUNKS} chunks, and excludes common secret/binary files. Configured embeddings send chunks to the selected provider only after approval; unchanged files are not sent again.`,
        schema: z.object({}),
        async execute(_, ctx) {
          if (
            embedding &&
            !(await ctx.approve(
              `Send indexed code chunks to embedding endpoint ${embedding.url}`,
            ))
          )
            throw Error("Permission denied");
          const files = await runProcess(
            "rg",
            [
              "--no-config",
              "--no-require-git",
              "--files",
              "-0",
              "-g",
              "!.env*",
              "-g",
              "!*.pem",
              "-g",
              "!*.key",
              "-g",
              "!pnpm-lock.yaml",
              "-g",
              "!package-lock.json",
            ],
            ctx,
            { limit: 200000, env: cleanProcessEnv() },
          );
          ctx.signal.throwIfAborted();
          // ripgrep exits with 1 when the workspace has no matching files.
          if (
            files.isError &&
            ((files.data as { exitCode?: number })?.exitCode !== 1 ||
              files.text !== "")
          )
            throw Error(files.text || "File enumeration failed");
          if (files.text && !files.text.endsWith("\0"))
            throw Error(
              "Index file list is incomplete; narrow the workspace and retry.",
            );
          const paths = files.text.split("\0").filter(Boolean);
          if (paths.length > INDEX_MAX_FILES)
            throw Error(
              `Index quota exceeded: narrow the workspace or ignore generated files (maximum ${INDEX_MAX_FILES} files).`,
            );
          const previous = new Map(
            (await store.indexFiles(ctx.cwd)).map((f) => [f.path, f.hash]),
          );
          const indexedPaths: string[] = [];
          let count = 0,
            updated = 0;
          for (const path of paths) {
            ctx.signal.throwIfAborted();
            const target = await resolvePath(ctx.cwd, path);
            if (
              !target.inside ||
              sensitivePath.test(path) ||
              sensitivePath.test(target.path)
            )
              continue;
            let text: string;
            try {
              const bytes = await readFileBytes(
                target.path,
                ctx.signal,
                256000,
              );
              if (!isUtf8(bytes) || bytes.includes(0)) continue;
              text = bytes.toString("utf8");
            } catch (error) {
              if (isFileTooLarge(error)) continue;
              throw error;
            }
            indexedPaths.push(path);
            const hash = sha256Hex(text);
            const lines = text.split("\n");
            const chunks: Chunk[] = [];
            for (let i = 0; i < lines.length; i += 60) {
              if (++count > INDEX_MAX_CHUNKS)
                throw Error(
                  `Index quota exceeded: maximum ${INDEX_MAX_CHUNKS} chunks`,
                );
              chunks.push({
                id: sha256Hex(ctx.cwd + "\0" + path + "\0" + i),
                workspace: ctx.cwd,
                path,
                line: i + 1,
                text: lines
                  .slice(i, i + 80)
                  .join("\n")
                  .slice(0, 12000),
                hash,
              });
            }
            if (previous.get(path) === hash) continue;
            if (embedding) {
              for (let offset = 0; offset < chunks.length; offset += 16) {
                const batch = chunks.slice(offset, offset + 16);
                const vectors = await embed(
                  batch.map((c) => c.text),
                  ctx,
                );
                batch.forEach((chunk, i) => {
                  chunk.vector = vectors![i];
                  chunk.model = embedding.model;
                });
              }
            }
            await store.indexReplace(ctx.cwd, path, chunks);
            updated++;
          }
          ctx.signal.throwIfAborted();
          await store.indexPrune(ctx.cwd, indexedPaths);
          return {
            text: `Indexed ${count} chunks; updated ${updated} files. ${embedding ? "Hybrid keyword/vector" : "Keyword"} search available.`,
          };
        },
      });
      host.registerTool({
        name: "semantic_search",
        parallel: true,
        description:
          "Search the local code index with source paths and line numbers. Rejects stale results. Run index_codebase first.",
        schema: z.object({ query: z.string().min(1).max(2000) }),
        async execute({ query }, ctx) {
          if (
            embedding &&
            !(await ctx.approve(
              `Send search query to embedding endpoint ${embedding.url}`,
            ))
          )
            throw Error("Permission denied");
          const vector = (await embed([query], ctx))?.[0];
          const matches = await store.indexSearch(
            ctx.cwd,
            query,
            vector,
            embedding?.model,
          );
          const fresh: Chunk[] = [];
          for (const hit of matches) {
            try {
              const target = await resolvePath(ctx.cwd, hit.path);
              if (
                !target.inside ||
                sensitivePath.test(hit.path) ||
                sensitivePath.test(target.path)
              )
                continue;
              const bytes = await readFileBytes(
                target.path,
                ctx.signal,
                256000,
              );
              if (!isUtf8(bytes) || bytes.includes(0)) continue;
              const text = bytes.toString("utf8");
              if (sha256Hex(text) === hit.hash) fresh.push(hit);
            } catch {}
          }
          return {
            text:
              fresh.map((h) => `${h.path}:${h.line}\n${h.text}`).join("\n\n") ||
              "No current results. Refresh the index if files changed.",
            data: fresh.map(({ vector, ...rest }) => rest),
          };
        },
      });
    },
  };
}
