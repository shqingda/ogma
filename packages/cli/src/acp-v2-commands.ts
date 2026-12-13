import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { errorMessage } from "@ogma/core/util";
import { checkGitRef, initPrompt, reviewPrompt } from "@ogma/tui/work-prompts";
import { invalid } from "./acp-v2-connection.ts";
import { expandPromptCommand, promptCompletions } from "./prompt-commands.ts";

export async function availableCommands(
  home: string | undefined,
  cwd: string,
): Promise<acp.AvailableCommand[]> {
  const { commands } = await promptCompletions(home, cwd);
  return [
    {
      type: "command",
      name: "init",
      description: "Draft an AGENTS.md for this repository",
    },
    {
      type: "command",
      name: "review",
      description: "Review uncommitted changes, or the branch since BASE",
      input: { type: "text", hint: "[BASE]" },
    },
    ...commands.map((command) => ({
      type: "command" as const,
      name: command.name,
      description: command.description,
      input: { type: "text" as const, hint: "[ARGUMENTS]" },
    })),
  ];
}

/** A `/name args` prompt becomes the text its command sends. */
export async function expandCommand(
  home: string | undefined,
  cwd: string,
  text: string,
) {
  const match = /^\/([A-Za-z0-9_.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return text;
  const [, name, rest = ""] = match;
  if (name === "init") return initPrompt();
  if (name === "review") {
    try {
      return reviewPrompt(rest.trim() ? checkGitRef(rest.trim()) : undefined);
    } catch (error) {
      throw invalid(errorMessage(error));
    }
  }
  return (await expandPromptCommand(home, cwd, name!, rest)) ?? text;
}
