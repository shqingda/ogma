// 会话设置：模型、账号、思考强度、权限和计划模式。
// 选项每次都从 Runtime 现取，这里不另存一份。
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { ModelSelection } from "@ogma/core/types";
import { errorMessage } from "@ogma/core/util";
import { permissionOptions } from "@ogma/runtime/permissions";
import { invalid, type TopSession } from "./acp-v2-connection.ts";

/** The `account` config value for a provider's default account. */
const DEFAULT_ACCOUNT = "default";

export async function configOptions(
  entry: TopSession,
): Promise<acp.SessionConfigOption[]> {
  const { runtime, selection } = entry;
  const catalog = runtime.providerCatalog();
  const current = `${selection.provider}/${selection.model}`;
  const groups: acp.SessionConfigSelectGroup[] = [];
  for (const provider of await catalog.providers().catch(() => [])) {
    if (!provider.configured) continue;
    const models = await catalog.available(provider.id).catch(() => []);
    if (models.length)
      groups.push({
        groupId: provider.id,
        name: provider.name,
        options: models.map((model) => ({
          value: `${model.provider}/${model.id}`,
          name: model.name,
        })),
      });
  }
  if (!groups.some((g) => g.options.some((o) => o.value === current)))
    groups.unshift({
      groupId: selection.provider,
      name: selection.provider,
      options: [{ value: current, name: selection.model }],
    });
  const result: acp.SessionConfigOption[] = [
    {
      type: "select",
      configId: "model",
      name: "Model",
      category: "model",
      currentValue: current,
      options: groups,
    },
  ];
  // A provider with more than one account signed in offers a choice.
  const accounts = (await catalog.accounts().catch(() => [])).filter(
    (account) => account.providerId === selection.provider,
  );
  if (accounts.length || selection.account)
    result.push({
      type: "select",
      configId: "account",
      name: "Account",
      currentValue: selection.account ?? DEFAULT_ACCOUNT,
      options: [
        { value: DEFAULT_ACCOUNT, name: "Default account" },
        ...accounts.map(({ account }) => ({ value: account, name: account })),
        ...(selection.account &&
        !accounts.some(({ account }) => account === selection.account)
          ? [{ value: selection.account, name: selection.account }]
          : []),
      ],
    });
  const levels = (await catalog.capabilities(selection).catch(() => undefined))
    ?.reasoning;
  if (levels && levels.length > 1)
    result.push({
      type: "select",
      configId: "thought_level",
      name: "Thinking",
      category: "thought_level",
      currentValue: selection.settings.reasoning ?? "auto",
      options: [
        { value: "auto", name: "Model default" },
        ...levels.map((level) => ({ value: level, name: level })),
      ],
    });
  result.push({
    type: "select",
    configId: "mode",
    name: "Permissions",
    category: "mode",
    currentValue: runtime.sessionPermissionMode(entry.session.id),
    options: permissionOptions.map((option) => ({
      value: option.value,
      name: option.label,
      description: option.description,
    })),
  });
  await runtime.planning.load(entry.session.id);
  result.push({
    type: "select",
    configId: "plan",
    name: "Plan mode",
    description: "Explore read-only and propose a plan before changing files",
    currentValue: runtime.planning.get(entry.session.id).active ? "on" : "off",
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  });
  result.push({
    type: "select",
    configId: "goal",
    name: "Goal mode",
    description: "Keep working autonomously until every requirement is verified",
    currentValue: runtime.isGoal(entry.session.id) ? "on" : "off",
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  });
  return result;
}

/** 校验并应用一项设置。值必须是刚才给出的选项之一。 */
export async function applyConfigOption(
  entry: TopSession,
  configId: string,
  value: string,
) {
  const before = await configOptions(entry);
  const option = before.find((o) => o.configId === configId);
  if (!option || option.type !== "select")
    throw invalid(`Unknown config option: ${configId}`);
  const values = (
    option.options as Array<
      acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup
    >
  ).flatMap((o) => ("options" in o ? o.options : [o]));
  if (!values.some((o) => o.value === value))
    throw invalid(`Unknown value for ${configId}: ${value}`);
  const { runtime, selection } = entry;
  try {
    if (configId === "mode") {
      runtime.setSessionPermissionMode(
        entry.session.id,
        value as "ask" | "auto" | "full",
      );
    } else if (configId === "plan") {
      if (value === "on") runtime.setGoal(entry.session, false);
      await runtime.setPlanning(entry.session, value === "on");
    } else if (configId === "goal") {
      if (value === "on" && runtime.planning.get(entry.session.id).active)
        await runtime.setPlanning(entry.session, false);
      runtime.setGoal(entry.session, value === "on");
    } else {
      const slash = configId === "model" ? value.indexOf("/") : -1;
      const next: ModelSelection =
        configId === "model"
          ? {
              provider: value.slice(0, slash),
              model: value.slice(slash + 1),
              settings: {},
            }
          : configId === "account"
            ? { ...selection }
            : {
                ...selection,
                settings: {
                  ...selection.settings,
                  reasoning:
                    value === "auto"
                      ? undefined
                      : (value as ModelSelection["settings"]["reasoning"]),
                },
              };
      const updated = await runtime.setModel(
        entry.session,
        next.provider,
        next.model,
        next.settings,
        next.baseUrl,
        next.endpointCapabilities,
        configId === "account"
          ? value === DEFAULT_ACCOUNT
            ? null
            : value
          : undefined,
      );
      entry.session = updated;
      entry.selection = updated.modelSelection ?? next;
    }
  } catch (error) {
    throw acp.RequestError.invalidRequest(undefined, errorMessage(error));
  }
}
