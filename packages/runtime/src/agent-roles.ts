// Subagent roles: Markdown files in ~/.ogma/agents and .ogma/agents. The front
// matter may name a `model` (provider/model) and limit `tools` (comma
// separated); the text after it becomes the child's role instructions.
import { loadMarkdownDefinitions, frontMatter } from "./prompt-templates.ts";

export type AgentRole = {
  name: string;
  description: string;
  model?: string;
  tools?: string[];
  instructions: string;
  path: string;
};

/** `provider/model`, or `provider@account/model` for another account. */
export const MODEL_NAME =
  /^[A-Za-z0-9][\w.-]{0,63}(?:@[a-z0-9]+(?:-[a-z0-9]+)*)?\/[^\s/][^\s]{0,199}$/;

export async function loadAgentRoles(home: string, cwd: string) {
  const { files, problems } = await loadMarkdownDefinitions(
    home,
    cwd,
    "agents",
  );
  const roles: AgentRole[] = [];
  for (const file of files) {
    const { fields, body } = frontMatter(file.text);
    if (fields.model && !MODEL_NAME.test(fields.model)) {
      problems.push(`${file.path}: model must be provider/model`);
      continue;
    }
    const tools = fields.tools
      ?.split(",")
      .map((tool) => tool.trim())
      .filter(Boolean);
    roles.push({
      name: file.name,
      description: (fields.description ?? "").slice(0, 200),
      ...(fields.model ? { model: fields.model } : {}),
      ...(tools?.length ? { tools } : {}),
      instructions: body,
      path: file.path,
    });
  }
  return { roles, problems };
}
