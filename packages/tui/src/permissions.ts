import type { OgmaView } from "./index.ts";
import {
  permissionOptions,
  type PermissionMode,
} from "../../runtime/src/permissions.ts";

/** Operations "Allow for this session" remembered, and how to forget them. */
export type SessionGrants = {
  list: () => Promise<Array<{ key: string; label: string }>>;
  revoke: (key?: string) => Promise<void>;
};

export async function openPermissions(
  view: OgmaView,
  current: PermissionMode,
  apply: (mode: PermissionMode) => Promise<void>,
  grants?: SessionGrants,
) {
  const { panel, signal, close } = view.openModelPanel();
  try {
    for (;;) {
      const remembered = (await grants?.list()) ?? [];
      signal.throwIfAborted();
      const selected = await panel.choose(
        "Permissions · this workspace",
        [
          ...permissionOptions.map((option) => ({
            ...option,
            label: `${option.value === current ? "● " : ""}${option.label}`,
          })),
          ...(remembered.length
            ? [
                {
                  value: "grants",
                  label: `Allowed for this session (${remembered.length})`,
                  description:
                    "Review or revoke operations allowed until the session ends",
                },
              ]
            : []),
        ],
        "",
        "↑↓ select · Enter apply and save · Esc close",
        { search: false, selectedValue: current, enterAction: "apply" },
      );
      if (selected.value !== "grants") {
        await apply(selected.value as PermissionMode);
        return;
      }
      const choice = await panel.choose(
        "Allowed for this session",
        [
          {
            value: "*",
            label: "Revoke all",
            description: "Ask again for each of these",
          },
          ...remembered.map((grant) => ({
            value: grant.key,
            label: grant.label,
          })),
        ],
        "Each entry is one exact operation. Enter revokes it; it is asked again next time.",
        "↑↓ select · Enter revoke · Esc close",
        { search: remembered.length > 8 },
      );
      await grants!.revoke(choice.value === "*" ? undefined : choice.value);
      view.notice(
        choice.value === "*"
          ? "Revoked every operation allowed for this session."
          : `Revoked: ${remembered.find((grant) => grant.key === choice.value)?.label ?? choice.value}`,
      );
    }
  } catch (error) {
    if (!signal.aborted) view.setError(String(error));
  } finally {
    close();
  }
}
