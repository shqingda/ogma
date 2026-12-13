import * as z from "zod";
import type { ModelSelection } from "@ogma/core";
import { normalizeEndpointUrl } from "@ogma/provider/endpoint";
import type { RuntimeOptions } from "./index.ts";

/**
 * A model named `provider/model` or `provider@account/model`, as a selection
 * with no settings.
 */
export function namedModel(name: string): ModelSelection {
  const slash = name.indexOf("/");
  const [provider, account] = name.slice(0, slash).split("@") as [
    string,
    string?,
  ];
  return {
    provider,
    model: name.slice(slash + 1),
    settings: {},
    ...(account ? { account } : {}),
  };
}
/** The name `namedModel` reads. */
export function modelName(selection: Omit<ModelSelection, "settings">) {
  return `${selection.provider}${selection.account ? `@${selection.account}` : ""}/${selection.model}`;
}
/** 是否同一个模型。设置不算，地址先规范化再比。 */
export function sameModel(
  a: Pick<ModelSelection, "provider" | "model" | "baseUrl" | "account">,
  b: Pick<ModelSelection, "provider" | "model" | "baseUrl" | "account">,
) {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.account === b.account &&
    (a.baseUrl ? normalizeEndpointUrl(a.baseUrl) : undefined) ===
      (b.baseUrl ? normalizeEndpointUrl(b.baseUrl) : undefined)
  );
}
/** `fallback` in config.json: up to four `provider/model` names. */
export const FallbackConfig = z
  .array(
    z.string().regex(/^[^/\s@]+(?:@[a-z0-9-]+)?\/\S+$/, "Use provider/model"),
  )
  .max(4);
/** `subagentModel` and `lightModel` in config.json. */
export const ModelRoleConfig = z
  .string()
  .regex(
    /^[^/\s@]+(?:@[a-z0-9-]+)?\/\S+$/,
    "Use provider/model or provider@account/model",
  )
  .optional();

/** `budget` in config.json. */
export const BudgetConfig = z
  .object({
    dailyUsd: z.number().positive(),
    monthlyUsd: z.number().positive(),
  })
  .partial()
  .strict();

/**
 * 启动参数没有写的部分，用保存的默认模型补上。
 *
 * 只有服务商、模型和地址都与默认模型相同，才沿用它的设置。换了模型再带上
 * 旧设置可能不被支持。
 */
export function withSavedModel<T extends Omit<RuntimeOptions, "approve">>(
  options: T,
  selected: ModelSelection | undefined,
): T {
  if (!selected) return options;
  const provider = options.provider ?? selected.provider;
  const model =
    options.model ??
    (provider === selected.provider ? selected.model : undefined);
  const baseUrl =
    options.baseUrl ??
    (provider === selected.provider && model === selected.model
      ? selected.baseUrl
      : undefined);
  const same =
    model !== undefined && sameModel(selected, { provider, model, baseUrl });
  return {
    ...options,
    provider,
    model,
    settings: options.settings ?? (same ? selected.settings : undefined),
    baseUrl,
    endpointCapabilities:
      options.endpointCapabilities ??
      (same ? selected.endpointCapabilities : undefined),
  };
}
