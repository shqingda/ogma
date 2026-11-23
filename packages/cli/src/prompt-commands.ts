// Prompt templates as slash commands in both TUIs. Files are read again at
// each use, so a new or edited template works without a restart; only the
// completion list is built when the session view opens.
import { homedir } from "node:os";
import { join } from "node:path";
import { commandNames } from "../../tui/src/commands.ts";
import {
  expandTemplate,
  loadPromptTemplates,
} from "../../runtime/src/prompt-templates.ts";

const reserved = new Set([
  ...commandNames("native"),
  ...commandNames("attached"),
]);

export function promptTemplates(home: string | undefined, cwd: string) {
  return loadPromptTemplates(home ?? join(homedir(), ".ogma"), cwd, reserved);
}

/** Completion entries, and a notice for files that could not be used. */
export async function promptCompletions(home: string | undefined, cwd: string) {
  const { templates, problems } = await promptTemplates(home, cwd).catch(
    (error) => ({
      templates: [],
      problems: [`Prompt templates: ${(error as Error).message}`],
    }),
  );
  return {
    commands: templates.map((template) => ({
      name: template.name,
      description: (
        (template.argumentHint ? `${template.argumentHint} · ` : "") +
        (template.description || `Prompt from ${template.source} templates`)
      ).slice(0, 120),
    })),
    notice: problems.length
      ? `Some prompt templates were skipped:\n${problems.slice(0, 5).join("\n")}${problems.length > 5 ? `\n… ${problems.length - 5} more` : ""}`
      : undefined,
  };
}

/** The message `/NAME ARGS` sends, or undefined when no template has that name. */
export async function expandPromptCommand(
  home: string | undefined,
  cwd: string,
  name: string,
  args: string,
) {
  const { templates } = await promptTemplates(home, cwd);
  const template = templates.find((t) => t.name === name);
  return template && expandTemplate(template.body, args);
}
