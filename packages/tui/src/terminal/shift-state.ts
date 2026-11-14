// Whether Shift is held right now (macOS only), through Ogma's addon
// (../../native/shift-state.c). Terminal.app sends the same bytes for Enter
// and Shift+Enter; this tells them apart. Loaded on first use (about 2 ms
// warm), never on the startup path. Elsewhere, or without the addon, Shift
// reads as not held and Enter stays Enter.
import { createRequire } from "node:module";

type ShiftState = { shiftPressed(): boolean };
let addon: ShiftState | null | undefined;

function load(): ShiftState | null {
  if (process.platform !== "darwin") return null;
  try {
    // Beside the source in development, beside dist/ogma.mjs when bundled.
    const loaded = createRequire(import.meta.url)("./shift-state.node") as Partial<ShiftState>;
    return typeof loaded.shiftPressed === "function" ? (loaded as ShiftState) : null;
  } catch {
    return null;
  }
}

export function isShiftPressed() {
  if (addon === undefined) addon = load();
  if (!addon) return false;
  try {
    return addon.shiftPressed() === true;
  } catch {
    return false;
  }
}
