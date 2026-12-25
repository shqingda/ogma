import * as z from "zod";
import type { Tool } from "./types.ts";

/** 查询里不说明要找什么的词。 */
const FILLER = new Set(
  "a an the to of for in on with and or my tool tools".split(" "),
);

/**
 * 一个 Runtime 里的全部工具。
 *
 * 顺序就是注册顺序，也是发给模型的顺序。改变顺序会让服务商的提示词缓存失效。
 * `deferred` 的工具先不发给模型，`search` 找到后才公开。
 */
export class ToolRegistry {
  private tools = new Map<string, Tool>();
  register(tool: Tool) {
    this.registerAll([tool]);
  }
  registerAll(tools: Tool[]) {
    const names = new Set<string>();
    for (const tool of tools) {
      if (this.tools.has(tool.name) || names.has(tool.name))
        throw Error(`Duplicate tool: ${tool.name}`);
      names.add(tool.name);
    }
    for (const tool of tools) this.tools.set(tool.name, tool);
  }
  get(name: string) {
    return this.tools.get(name);
  }
  names() {
    return new Set(this.tools.keys());
  }
  remove(name: string) {
    this.tools.delete(name);
  }
  /**
   * 按词查找，名称里的词比说明里的重要。有工具包含全部的词时只要这些，
   * 否则退到包含最多的，免得一次公开太多。最合适的排在前面。
   */
  search(query: string) {
    const phrase = query.trim().toLowerCase();
    const all = phrase.match(/[\p{L}\p{N}]+/gu) ?? [];
    const useful = all.filter((w) => !FILLER.has(w));
    const words = [...new Set(useful.length ? useful : all)];
    const found = [...this.tools.values()].map((tool) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      let hits = 0;
      let score = 0;
      for (const word of words) {
        const named = name.includes(word);
        if (!named && !description.includes(word)) continue;
        hits++;
        score += named ? 3 : 1;
      }
      if (`${name} ${description}`.includes(phrase)) {
        hits = words.length;
        score += 1;
      }
      return { tool, hits, score };
    });
    const most = Math.max(0, ...found.map((f) => f.hits));
    const matches = found
      .filter((f) => f.hits === most && (most > 0 || !words.length))
      .sort((a, b) => b.score - a.score)
      .slice(0, 12)
      .map((f) => f.tool);
    for (const t of matches) t.deferred = false;
    const definitions = new Map(this.definitions().map((d) => [d.name, d]));
    return matches.flatMap((t) => definitions.get(t.name) ?? []);
  }
  /** 还没公开给模型的工具名。 */
  deferredNames() {
    return [...this.tools.values()]
      .filter((t) => t.deferred)
      .map((t) => t.name);
  }
  definitions() {
    return [...this.tools.values()]
      .filter((t) => !t.deferred)
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters:
          t.parameters ?? (z.toJSONSchema(t.schema) as Record<string, unknown>),
      }));
  }
}
