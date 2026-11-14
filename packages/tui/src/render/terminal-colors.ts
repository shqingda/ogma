// Replies to the terminal color queries (OSC 10 foreground, OSC 11
// background, OSC 4 palette) and color-scheme change reports (DSR 997).
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE); compared in tests/tui-kernel-parity.test.ts.

export type RgbColor = { r: number; g: number; b: number };
export type TerminalColorScheme = "light" | "dark";
export type TerminalColors = {
  foreground: RgbColor | undefined;
  background: RgbColor | undefined;
  /** ANSI colors 0-15, only when the terminal reported all of them. */
  palette: RgbColor[] | undefined;
};

const HEX_CHANNEL = /^[0-9a-f]+$/i;
const HEX6 = /^[0-9a-f]{6}$/i;
const HEX12 = /^[0-9a-f]{12}$/i;
const OSC_COLOR_RESPONSE = /^\x1b\](?:(1[01])|4;(\d{1,3}));([^\x07\x1b]*)(?:\x07|\x1b\\)$/i;
const COLOR_SCHEME_REPORT = /^(?:\x1b\[\?997;(1|2)n)+$/;
const RGB_PREFIX = /^rgba?:/i;

/** A hex channel of any length scaled to 0-255. */
function hexChannel(channel: string) {
  if (!HEX_CHANNEL.test(channel)) return undefined;
  const max = 16 ** channel.length - 1;
  if (max <= 0) return undefined;
  return Math.round((Number.parseInt(channel, 16) / max) * 255);
}

function rgbOf(r: number | undefined, g: number | undefined, b: number | undefined) {
  return r !== undefined && g !== undefined && b !== undefined ? { r, g, b } : undefined;
}

function parseColorValue(raw: string): RgbColor | undefined {
  const value = raw.trim();
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (HEX6.test(hex))
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
      };
    if (HEX12.test(hex))
      return rgbOf(hexChannel(hex.slice(0, 4)), hexChannel(hex.slice(4, 8)), hexChannel(hex.slice(8, 12)));
    return undefined;
  }
  const [red, green, blue] = value.replace(RGB_PREFIX, "").split("/");
  if (red === undefined || green === undefined || blue === undefined) return undefined;
  return rgbOf(hexChannel(red), hexChannel(green), hexChannel(blue));
}

/**
 * An OSC 10, 11 or 4 reply, or undefined when `data` is none; `rgb` is
 * undefined for a reply whose color does not parse.
 */
export function parseOscColorResponse(data: string) {
  const match = OSC_COLOR_RESPONSE.exec(data);
  if (!match) return undefined;
  const target: "foreground" | "background" | number =
    match[1] === "10" ? "foreground" : match[1] === "11" ? "background" : Number.parseInt(match[2]!, 10);
  return { target, rgb: parseColorValue(match[3]!) };
}

export function parseTerminalColorSchemeReport(data: string): TerminalColorScheme | undefined {
  const match = COLOR_SCHEME_REPORT.exec(data);
  if (!match) return undefined;
  return match[1] === "2" ? "light" : "dark";
}
