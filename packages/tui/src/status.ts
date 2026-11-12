import { truncateToWidth, visibleWidth } from "./primitives.ts";
import { accent, bold, muted, error } from "./theme.ts";
import { sanitize } from "./text.ts";

/** UI-only projection. Missing backend metadata is intentionally not inferred. */
export type ViewStatus = {
  connection: "connected" | "disconnected" | "synchronizing";
  model: string;
  permission: string;
  cwd: string;
  branch?: string;
  sessionTitle?: string;
  usage?: { input: number; output: number; cost: number };
  contextWindow?: number;
  reasoning?: string;
  speed?: string;
};

const single = (text: string) => sanitize(text).replace(/[\r\n\t]+/g, " ");
const fit = (text: string, width: number) =>
  truncateToWidth(text, Math.max(0, width));

export function renderHeader(status: ViewStatus, width: number, attention = 0) {
  // Other sessions waiting on the user stay visible while the sidebar is hidden.
  const badge = attention
    ? `  ${accent(`! ${attention} needs attention · Ctrl+O`)}`
    : "";
  const room = Math.max(0, width - 2 - visibleWidth(badge));
  const title = accent(bold("ogma"));
  const workspace = single(
    status.cwd.replace(/\/$/, "").split("/").at(-1) ?? "",
  );
  const context = fit(
    `${workspace}${status.branch ? ` / ${single(status.branch)}` : ""}${status.sessionTitle && status.sessionTitle !== "New session" ? ` · ${single(status.sessionTitle)}` : ""}`,
    Math.max(0, room - 8),
  );
  return [fit(` ${title}  ${muted(context)}${badge}`, width)];
}

export function renderStatus(
  status: ViewStatus,
  phase: string,
  showUsage: boolean,
  width: number,
) {
  const room = Math.max(1, width - 2);
  const state =
    status.connection === "disconnected"
      ? "Disconnected"
      : status.connection === "synchronizing"
        ? "Synchronizing"
        : single(phase);
  const permission = status.permission
    ? `Permissions: ${single(status.permission)}`
    : "";
  const style = (text: string) =>
    status.permission === "Full Access"
      ? text
          .split("Full Access")
          .map(muted)
          .join(error(bold("Full Access")))
      : muted(text);
  const model = single(status.model);
  const usage = status.usage;
  const extra = showUsage
    ? [
        ...(usage
          ? [`↑${usage.input} ↓${usage.output} est $${usage.cost.toFixed(3)}`]
          : []),
        ...(status.contextWindow
          ? [`Context: ${Math.round(status.contextWindow / 1000)}k`]
          : []),
        ...(status.reasoning ? [`Reasoning: ${single(status.reasoning)}`] : []),
        ...(status.speed && status.speed !== "default"
          ? [single(status.speed)]
          : []),
      ].join(" · ")
    : "";
  let right = [model, permission, extra].filter(Boolean).join("  │  ");
  if (visibleWidth(state + right) + 3 > room)
    right = [model, permission].filter(Boolean).join("  │  ");
  if (visibleWidth(state + right) + 3 > room) right = permission;
  if (visibleWidth(state + right) + 3 <= room) {
    return [
      ` ${bold(state)}${" ".repeat(Math.max(1, room - visibleWidth(state + right)))}${style(right)}`,
    ];
  }
  // Permission and connection state survive even when model/usage cannot fit.
  return [
    ` ${bold(fit(state, room))}`,
    ` ${style(fit(permission || model, room))}`,
  ];
}
