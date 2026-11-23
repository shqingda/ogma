// ~/.ogma/keybindings.json: user keys for the editor, list and transcript
// bindings, by binding id, for example { "tui.editor.undo": ["ctrl+-", "ctrl+z"] }.
// An empty list turns a binding off. Read once when the TUI starts.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  KeybindingsManager,
  setKeybindings,
  TUI_KEYBINDINGS,
  type KeybindingsConfig,
} from "./input/keybindings.ts";

const KEY = /^(?:(?:ctrl|alt|shift|super)\+)*(?:[^\s+]+|\+)$/i;

/** Valid bindings and one line per problem; nothing here throws. */
export function parseKeybindings(text: string) {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      bindings: {},
      problems: [`not valid JSON: ${(error as Error).message}`],
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return {
      bindings: {},
      problems: ["must be an object of binding id to keys"],
    };
  const bindings: KeybindingsConfig = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!(id in TUI_KEYBINDINGS)) {
      problems.push(`unknown binding ${id}`);
      continue;
    }
    const keys = typeof value === "string" ? [value] : value;
    if (
      !Array.isArray(keys) ||
      keys.length > 8 ||
      !keys.every(
        (key) => typeof key === "string" && key.length <= 40 && KEY.test(key),
      )
    ) {
      problems.push(`${id}: use a key such as "ctrl+k", or a list of keys`);
      continue;
    }
    bindings[id] = keys.map((key: string) => key.toLowerCase());
  }
  return { bindings, problems };
}

/** Apply the user's file; returns a notice when something was skipped or conflicts. */
export async function loadKeybindingsFile(home: string) {
  const path = join(home, "keybindings.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `${path}: ${(error as Error).message}`;
  }
  const { bindings, problems } = parseKeybindings(text);
  const manager = new KeybindingsManager(TUI_KEYBINDINGS, bindings);
  setKeybindings(manager);
  for (const conflict of manager.getConflicts())
    problems.push(
      `${conflict.key} is bound to ${conflict.keybindings.join(" and ")}`,
    );
  return problems.length
    ? `${path}:\n${problems.slice(0, 8).join("\n")}${problems.length > 8 ? `\n… ${problems.length - 8} more` : ""}`
    : undefined;
}
