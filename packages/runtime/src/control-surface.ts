import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runtime } from "./index.ts";
import { FallbackConfig, ModelRoleConfig } from "./models.ts";
import { readConfigFile, updateConfigFile } from "./config-file.ts";
import { loadAgentRoles } from "./agent-roles.ts";

export type ModelRoleSettings = {
  subagentModel: string | null;
  lightModel: string | null;
  fallback: string[];
};

export type ModelRoleSettingsPatch = {
  subagentModel?: string | null;
  lightModel?: string | null;
  fallback?: string[];
};

export type SanitizedMcpServer =
  | { name: string; command: string; args: unknown[] }
  | { name: string; url: string };

export async function readModelRoleSettings(
  home: string,
): Promise<ModelRoleSettings> {
  const config = await readConfigFile(
    home,
    AbortSignal.timeout(10_000),
  ).catch(() => ({}) as Record<string, unknown>);
  return {
    subagentModel:
      ModelRoleConfig.catch(undefined).parse(config.subagentModel) ?? null,
    lightModel:
      ModelRoleConfig.catch(undefined).parse(config.lightModel) ?? null,
    fallback: FallbackConfig.catch([]).parse(config.fallback ?? []),
  };
}

export async function writeModelRoleSettings(
  home: string,
  patch: ModelRoleSettingsPatch,
  runtimes: readonly Runtime[],
  signal: AbortSignal,
): Promise<ModelRoleSettings> {
  await updateConfigFile(home, signal, (config) => {
    for (const key of ["subagentModel", "lightModel", "fallback"] as const) {
      const value = patch[key];
      if (value === null) delete config[key];
      else if (value !== undefined) config[key] = value;
    }
  });
  const settings = await readModelRoleSettings(home);
  for (const runtime of runtimes) {
    runtime.subagentModel = settings.subagentModel ?? undefined;
    runtime.lightModel = settings.lightModel ?? undefined;
    runtime.fallbackModels = settings.fallback;
  }
  return settings;
}

export async function inspectWorkspaceResources(
  runtime: Runtime,
  options: {
    home: string;
    cwd: string;
    promptTemplates?: Array<{ name: string; description?: string }>;
  },
) {
  const config = await readFile(join(options.home, "config.json"), "utf8")
    .then((text) => JSON.parse(text) as Record<string, any>)
    .catch(() => ({}) as Record<string, any>);
  const { roles } = await loadAgentRoles(options.home, options.cwd);
  const servers = (config.mcpServers ?? {}) as Record<string, any>;
  // Commands and URLs only: environment values may be secrets.
  const mcpServers: SanitizedMcpServer[] = Object.entries(servers).map(
    ([name, server]) =>
      typeof server?.command === "string"
        ? {
            name,
            command: server.command,
            args: Array.isArray(server.args) ? server.args : [],
          }
        : { name, url: String(server?.url ?? "") },
  );
  return {
    skills: runtime.resources.skills.map(({ name, description, path }) => ({
      name,
      description,
      path,
    })),
    instructions: runtime.resources.instructions,
    roles: roles.map(({ name, description, model, tools, path }) => ({
      name,
      description,
      ...(model ? { model } : {}),
      ...(tools ? { tools } : {}),
      path,
    })),
    promptTemplates: options.promptTemplates ?? [],
    hooks: Array.isArray(config.hooks) ? config.hooks : [],
    mcpServers,
  };
}
