import * as z from "zod";
import type { Tool, ToolRegistry } from "@ogma/core";

/**
 * 按名称和说明找工具。找到的工具从下一轮起公开给模型。
 *
 * `visible` 排除其他会话的客户端工具，它们不应该被看到。
 */
export function toolSearchTool(
  tools: ToolRegistry,
  visible: (tool: string, sessionId: string) => boolean,
): Tool {
  return {
    name: "tool_search",
    description: "Find available tools and their exact argument schemas.",
    schema: z.object({ query: z.string() }),
    async execute({ query }, ctx) {
      const matches = tools
        .search(query)
        .filter((tool) => visible(tool.name, ctx.sessionId));
      return { text: JSON.stringify(matches), data: matches };
    },
  };
}
