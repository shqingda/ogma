import type { Command } from "@ogma/protocol";
import { rpcReadMethods } from "@ogma/protocol/contracts";
import { sha256Hex } from "@ogma/core/util";

// Autosaved question drafts use their own revision CAS, not task receipts.
// This classification does not grant read-only clients mutation permission.
export const isMutation = (method: string) =>
  !rpcReadMethods.has(method) && method !== "questions.draft.save";

/** Object key order is irrelevant; array order and all JSON values are significant. */
export function commandDigest(command: Command): string {
  const canonical = JSON.stringify(
    { method: command.method, params: command.params },
    (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
  );
  return sha256Hex(canonical);
}
