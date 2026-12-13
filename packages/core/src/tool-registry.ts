import * as z from "zod";
import type { Tool } from "./types.ts";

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
  search(query: string) {
    const matches = [...this.tools.values()]
      .filter((t) =>
        (t.name + " " + t.description)
          .toLowerCase()
          .includes(query.toLowerCase()),
      )
      .slice(0, 12);
    for (const t of matches) t.deferred = false;
    return this.definitions().filter((t) =>
      matches.some((m) => m.name === t.name),
    );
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
