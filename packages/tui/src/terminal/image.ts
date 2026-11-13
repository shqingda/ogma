// Terminal capabilities and inline images: detection of the Kitty and iTerm2
// image protocols, OSC 8 hyperlinks and truecolor; image encoding, sizing in
// cells, Kitty placement, cropping and deletion; image dimensions from PNG,
// JPEG, GIF and WebP headers. Ported from pi-tui 1.5.2 (MIT, Copyright (c)
// 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE) and behaves the same
// (tests/tui-image-parity.test.ts). Ogma's half-block fallback lives in
// ../image-preview.ts.
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isImageLine } from "../text/ansi.ts";

export { isImageLine };

export type ImageProtocol = "kitty" | "iterm2" | null;
export type TerminalCapabilities = {
  images: ImageProtocol;
  trueColor: boolean;
  hyperlinks: boolean;
};
export type CellDimensions = { widthPx: number; heightPx: number };
export type ImageDimensions = { widthPx: number; heightPx: number };
export type ImageCellSize = { columns: number; rows: number };
export type ImageRenderOptions = {
  maxWidthCells?: number;
  maxHeightCells?: number;
  preserveAspectRatio?: boolean;
  /** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
  imageId?: number;
  /** Whether Kitty should apply its default cursor movement after placement. */
  moveCursor?: boolean;
};
export type KittyImageMetadata = ImageCellSize & {
  imageId: number;
  widthPx: number;
  heightPx: number;
};
export type KittyImagePlacement = {
  imageId: number;
  transmissionGeneration: number;
  transmissionBytes: number;
  estimatedDecodedBytes: number;
  rows: number;
  sequence: string;
  replacementLine: string;
};

/**
 * The render loop that owns the terminal's image state. Until Ogma's own
 * loop replaces pi-tui's (D7), kernel.ts links pi-tui's here: its TUI
 * measures the cell size, its alternate screen switches image support off
 * and on, and its layout crops and re-places the Kitty images registered
 * through renderImage. Reading and registering through the link keeps one
 * state for both.
 */
export type ImageKernel = {
  getCapabilities(): TerminalCapabilities;
  getCellDimensions(): CellDimensions;
  registerKittyImageMetadata(metadata: KittyImageMetadata): void;
};
let kernel: ImageKernel | undefined;
export function linkImageKernel(link: ImageKernel | undefined) {
  kernel = link;
}

let cachedCapabilities: TerminalCapabilities | null = null;
let capabilityOverrides: Partial<TerminalCapabilities> = {};
// Default cell dimensions, updated when the terminal answers the size query.
let cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 };

export function getCellDimensions(): CellDimensions {
  return kernel ? kernel.getCellDimensions() : cellDimensions;
}
export function setCellDimensions(dims: CellDimensions) {
  cellDimensions = dims;
}

/**
 * Whether the attached tmux client forwards OSC 8 hyperlinks: tmux re-emits
 * them only when its `client_termfeatures` lists `hyperlinks`.
 */
function probeTmuxHyperlinks() {
  try {
    const features = execSync(
      "tmux display-message -p '#{client_termfeatures}'",
      { encoding: "utf8", timeout: 250, stdio: ["ignore", "pipe", "ignore"] },
    );
    return features
      .split(",")
      .map((feature) => feature.trim())
      .includes("hyperlinks");
  } catch {
    return false;
  }
}

function detectFromEnvironment(
  tmuxForwardsHyperlink: () => boolean,
): TerminalCapabilities {
  const env = process.env;
  const termProgram = env.TERM_PROGRAM?.toLowerCase() || "";
  const terminalEmulator = env.TERMINAL_EMULATOR?.toLowerCase() || "";
  const term = env.TERM?.toLowerCase() || "";
  const colorTerm = env.COLORTERM?.toLowerCase() || "";
  const trueColorHint =
    colorTerm === "truecolor" || colorTerm === "24bit" || term.endsWith("-direct");
  const all = { images: "kitty", trueColor: true, hyperlinks: true } as const;
  // Image protocols are unreliable under tmux; links only when it forwards them.
  if (env.TMUX || term.startsWith("tmux"))
    return { images: null, trueColor: trueColorHint, hyperlinks: tmuxForwardsHyperlink() };
  if (term.startsWith("screen"))
    return { images: null, trueColor: trueColorHint, hyperlinks: false };
  // Before the outer-terminal checks: KITTY_WINDOW_ID and the like leak into herdr panes.
  if (termProgram === "herdr")
    return { images: "kitty", trueColor: trueColorHint, hyperlinks: true };
  if (termProgram === "rex") return all;
  // Orca advertises Kitty graphics only through ORCA_IMAGE_PROTOCOL.
  if (termProgram === "orca" && env.ORCA_IMAGE_PROTOCOL === "kitty") return all;
  if (env.KITTY_WINDOW_ID || termProgram === "kitty") return all;
  if (termProgram === "ghostty" || term.includes("ghostty") || env.GHOSTTY_RESOURCES_DIR)
    return all;
  if (env.WEZTERM_PANE || termProgram === "wezterm") return all;
  if (termProgram === "warpterminal" || env.WARP_SESSION_ID || env.WARP_TERMINAL_SESSION_UUID)
    return all;
  if (env.ITERM_SESSION_ID || termProgram === "iterm.app")
    return { images: "iterm2", trueColor: true, hyperlinks: true };
  if (env.WT_SESSION) return { images: null, trueColor: true, hyperlinks: true };
  // Alacritty sets no TERM_PROGRAM, only TERM=alacritty or ALACRITTY_WINDOW_ID.
  if (
    termProgram === "alacritty" ||
    term.startsWith("alacritty") ||
    env.ALACRITTY_WINDOW_ID ||
    termProgram === "vscode" ||
    termProgram === "zed"
  )
    return { images: null, trueColor: true, hyperlinks: true };
  if (terminalEmulator === "jetbrains-jediterm")
    return { images: null, trueColor: true, hyperlinks: false };
  // Windows consoles without WT_SESSION still do truecolor.
  if (process.platform === "win32")
    return { images: null, trueColor: true, hyperlinks: false };
  // Unknown terminal: a swallowed OSC 8 would hide the URL, so keep `text (url)`.
  return { images: null, trueColor: trueColorHint, hyperlinks: false };
}

const booleanOverride = (value: string | undefined) =>
  value === "1" ? true : value === "0" ? false : undefined;

/** Capabilities from the environment; PI_IMAGE_PROTOCOL, PI_TRUE_COLOR and PI_HYPERLINKS override. */
export function detectCapabilities(
  tmuxForwardsHyperlink: () => boolean = probeTmuxHyperlinks,
): TerminalCapabilities {
  const hyperlinks = booleanOverride(process.env.PI_HYPERLINKS);
  const detected = detectFromEnvironment(
    hyperlinks === undefined ? tmuxForwardsHyperlink : () => hyperlinks,
  );
  const protocol = process.env.PI_IMAGE_PROTOCOL?.toLowerCase();
  const images =
    protocol === "kitty" || protocol === "iterm2"
      ? protocol
      : protocol === "none" || protocol === "0"
        ? null
        : undefined;
  const trueColor = booleanOverride(process.env.PI_TRUE_COLOR);
  return {
    ...detected,
    ...(images !== undefined ? { images } : {}),
    ...(trueColor !== undefined ? { trueColor } : {}),
    ...(hyperlinks !== undefined ? { hyperlinks } : {}),
  };
}

export function getCapabilities(): TerminalCapabilities {
  if (kernel) return kernel.getCapabilities();
  if (!cachedCapabilities) {
    const hyperlinks = capabilityOverrides.hyperlinks;
    cachedCapabilities = {
      ...detectCapabilities(hyperlinks === undefined ? undefined : () => hyperlinks),
      ...capabilityOverrides,
    };
  }
  return cachedCapabilities;
}

export function resetCapabilitiesCache() {
  cachedCapabilities = null;
}

/** Override selected auto-detected capabilities. */
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>) {
  if (
    capabilityOverrides.images === overrides.images &&
    capabilityOverrides.trueColor === overrides.trueColor &&
    capabilityOverrides.hyperlinks === overrides.hyperlinks
  )
    return;
  capabilityOverrides = { ...overrides };
  cachedCapabilities = null;
}

/** Replace the cached capabilities, as the alternate screen and tests do. */
export function setCapabilities(caps: TerminalCapabilities) {
  cachedCapabilities = caps;
}

const KITTY_PREFIX = "\x1b_G";

/** A random Kitty image ID in [1, 0xffffffff], so separate modules don't collide. */
export function allocateImageId() {
  return Math.floor(Math.random() * 0xfffffffe) + 1;
}

const KITTY_CHUNK = 4096;

export function encodeKitty(
  base64Data: string,
  options: { columns?: number; rows?: number; imageId?: number; moveCursor?: boolean } = {},
) {
  let params = "a=T,f=100,q=2";
  if (options.moveCursor === false) params += ",C=1";
  if (options.columns) params += `,c=${options.columns}`;
  if (options.rows) params += `,r=${options.rows}`;
  if (options.imageId) params += `,i=${options.imageId}`;
  const length = base64Data.length;
  if (length <= KITTY_CHUNK) return `\x1b_G${params};${base64Data}\x1b\\`;
  const parts = new Array<string>(Math.ceil(length / KITTY_CHUNK));
  parts[0] = `\x1b_G${params},m=1;${base64Data.slice(0, KITTY_CHUNK)}\x1b\\`;
  for (let offset = KITTY_CHUNK, i = 1; offset < length; offset += KITTY_CHUNK, i++)
    parts[i] =
      (offset + KITTY_CHUNK < length ? "\x1b_Gm=1;" : "\x1b_Gm=0;") +
      base64Data.slice(offset, offset + KITTY_CHUNK) +
      "\x1b\\";
  return parts.join("");
}

/** Delete a Kitty image by ID, freeing its data too. */
export const deleteKittyImage = (imageId: number) =>
  `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
/** Delete every visible Kitty image, freeing their data too. */
export const deleteAllKittyImages = () => "\x1b_Ga=d,d=A,q=2\x1b\\";
/** Delete every visible Kitty placement, keeping the uploaded data. */
export const deleteAllKittyPlacements = () => "\x1b_Ga=d,d=a,q=2\x1b\\";

export function encodeITerm2(
  base64Data: string,
  options: {
    width?: number | string;
    height?: number | string;
    name?: string;
    preserveAspectRatio?: boolean;
    inline?: boolean;
  } = {},
) {
  let params = `inline=${options.inline !== false ? 1 : 0};size=${Buffer.byteLength(base64Data, "base64")}`;
  if (options.width !== undefined) params += `;width=${options.width}`;
  if (options.height !== undefined) params += `;height=${options.height}`;
  if (options.name) params += `;name=${Buffer.from(options.name).toString("base64")}`;
  if (options.preserveAspectRatio === false) params += ";preserveAspectRatio=0";
  return `\x1b]1337;File=${params}:${base64Data}\x07`;
}

type RegisteredKittyImage = KittyImageMetadata & { transmissionGeneration: number };
const kittyImages = new Map<number, RegisteredKittyImage>();
let transmissionGeneration = 0;
// Tallest registered image: bounds backward searches for image lines above a viewport.
let maxKittyImageRows = 0;

export function registerKittyImageMetadata(metadata: KittyImageMetadata) {
  transmissionGeneration += 1;
  maxKittyImageRows = Math.max(maxKittyImageRows, metadata.rows);
  kittyImages.delete(metadata.imageId);
  kittyImages.set(metadata.imageId, { ...metadata, transmissionGeneration });
  if (kittyImages.size > 1000) {
    const oldest = kittyImages.keys().next().value;
    if (oldest !== undefined) kittyImages.delete(oldest);
  }
  kernel?.registerKittyImageMetadata(metadata);
}

/** The row height of the tallest Kitty image registered so far. */
export const getMaxKittyImageRows = () => maxKittyImageRows;

const CONTROLS = /\x1b_G([^;]*);/;
const IMAGE_ID = /(?:^|,)i=(\d+)(?:,|$)/;
const ROWS = /(?:^|,)r=(\d+)(?:,|$)/;
const MORE = /(?:^|,)m=1(?:,|$)/;

function registeredFromControls(controls: string) {
  const id = IMAGE_ID.exec(controls)?.[1];
  return id === undefined ? undefined : kittyImages.get(Number.parseInt(id, 10));
}

function explicitRows(controls: string) {
  const value = ROWS.exec(controls)?.[1];
  if (value === undefined) return undefined;
  const rows = Number.parseInt(value, 10);
  return rows > 0 ? rows : undefined;
}

export function getKittyImageMetadata(line: string): KittyImageMetadata | undefined {
  const controls = CONTROLS.exec(line)?.[1];
  const found = controls === undefined ? undefined : registeredFromControls(controls);
  if (!found) return undefined;
  const { imageId, columns, rows, widthPx, heightPx } = found;
  return { imageId, columns, rows, widthPx, heightPx };
}

const PLACEMENT_KEYS = new Set([
  "i", "p", "x", "y", "w", "h", "X", "Y", "c", "r", "C", "U", "z", "P", "Q", "H", "V",
]);

/** The rows an image placement covers, read without scanning its payload. */
export function getKittyImagePlacementRows(line: string) {
  const controls = CONTROLS.exec(line)?.[1];
  if (controls === undefined) return undefined;
  return explicitRows(controls) ?? registeredFromControls(controls)?.rows;
}

/** A placement-only command for an image line that renderImage emitted. */
export function getKittyImagePlacement(line: string): KittyImagePlacement | undefined {
  const match = CONTROLS.exec(line);
  if (!match) return undefined;
  const controls = match[1]!;
  const metadata = registeredFromControls(controls);
  if (!metadata) return undefined;
  let commandStart = match.index;
  let commandControls = controls;
  let transmissionEnd: number;
  for (;;) {
    const terminator = line.indexOf("\x1b\\", commandStart + KITTY_PREFIX.length);
    if (terminator === -1) return undefined;
    transmissionEnd = terminator + 2;
    if (!MORE.test(commandControls)) break;
    commandStart = transmissionEnd;
    if (!line.startsWith(KITTY_PREFIX, commandStart)) return undefined;
    const controlsEnd = line.indexOf(";", commandStart + KITTY_PREFIX.length);
    if (controlsEnd === -1) return undefined;
    commandControls = line.slice(commandStart + KITTY_PREFIX.length, controlsEnd);
  }
  const kept = controls
    .split(",")
    .filter((control) => PLACEMENT_KEYS.has(control.split("=", 1)[0] ?? ""));
  const sequence = `\x1b_Ga=p,q=2,${kept.join(",")}\x1b\\`;
  return {
    imageId: metadata.imageId,
    transmissionGeneration: metadata.transmissionGeneration,
    transmissionBytes: transmissionEnd - match.index,
    estimatedDecodedBytes: metadata.widthPx * metadata.heightPx * 4,
    rows: explicitRows(controls) ?? metadata.rows,
    sequence,
    replacementLine: line.slice(0, match.index) + sequence + line.slice(transmissionEnd),
  };
}

/** An image line showing only `visibleRows` rows after `hiddenRows`. */
export function cropKittyImageLine(line: string, hiddenRows: number, visibleRows: number) {
  const metadata = getKittyImageMetadata(line);
  const match = CONTROLS.exec(line);
  if (!metadata || !match || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0)
    return line;
  const rows = Math.min(visibleRows, metadata.rows - hiddenRows);
  if (hiddenRows === 0 && rows === metadata.rows) return line;
  const sourceY = Math.floor((metadata.heightPx * hiddenRows) / metadata.rows);
  const sourceEnd = Math.ceil((metadata.heightPx * (hiddenRows + rows)) / metadata.rows);
  const sourceHeight = Math.max(1, Math.min(metadata.heightPx, sourceEnd) - sourceY);
  const controls = match[1]!.split(",").filter((control) => !/^[yhr]=/.test(control));
  controls.push(`y=${sourceY}`, `h=${sourceHeight}`, `r=${rows}`);
  return `${line.slice(0, match.index)}\x1b_G${controls.join(",")};${line.slice(match.index + match[0].length)}`;
}

function lessDistorted(upper: number, ideal: number) {
  if (upper <= 1) return upper;
  const lower = upper - 1;
  const upperDistortion = Math.max(upper / ideal, ideal / upper);
  const lowerDistortion = Math.max(lower / ideal, ideal / lower);
  return lowerDistortion < upperDistortion ? lower : upper;
}

export function calculateImageCellSize(
  image: ImageDimensions,
  maxWidthCells: number,
  maxHeightCells?: number,
  cell: CellDimensions = { widthPx: 9, heightPx: 18 },
  optimizeAspectRatio = false,
): ImageCellSize {
  const maxWidth = Math.max(1, Math.floor(maxWidthCells));
  const maxHeight =
    maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
  const imageWidth = Math.max(1, image.widthPx);
  const imageHeight = Math.max(1, image.heightPx);
  const widthScale = (maxWidth * cell.widthPx) / imageWidth;
  const heightScale =
    maxHeight === undefined ? widthScale : (maxHeight * cell.heightPx) / imageHeight;
  const scale = Math.min(widthScale, heightScale);
  let columns = Math.max(
    1,
    Math.min(maxWidth, Math.ceil((imageWidth * scale) / cell.widthPx)),
  );
  let rows = Math.max(1, Math.ceil((imageHeight * scale) / cell.heightPx));
  if (maxHeight !== undefined) rows = Math.min(maxHeight, rows);
  if (!optimizeAspectRatio) return { columns, rows };
  if (widthScale <= heightScale)
    rows = lessDistorted(
      rows,
      (columns * cell.widthPx * imageHeight) / (imageWidth * cell.heightPx),
    );
  else
    columns = lessDistorted(
      columns,
      (rows * cell.heightPx * imageWidth) / (imageHeight * cell.widthPx),
    );
  return { columns, rows };
}

export const calculateImageRows = (
  image: ImageDimensions,
  targetWidthCells: number,
  cell: CellDimensions = { widthPx: 9, heightPx: 18 },
) => calculateImageCellSize(image, targetWidthCells, undefined, cell).rows;

/**
 * At least the first `bytes` decoded bytes of base64 data: the header only,
 * unless whitespace or padding inside it makes the short decode come up short.
 */
function head(base64Data: string, bytes: number) {
  const end = Math.ceil(bytes / 3) * 4;
  const buffer = Buffer.from(base64Data.slice(0, end), "base64");
  return buffer.length >= bytes || base64Data.length <= end
    ? buffer
    : Buffer.from(base64Data, "base64");
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
  const buffer = head(base64Data, 24);
  if (buffer.length < 24) return null;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47)
    return null;
  return { widthPx: buffer.readUInt32BE(16), heightPx: buffer.readUInt32BE(20) };
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
  // The size sits in a frame header after any number of segments: decode it all.
  const buffer = Buffer.from(base64Data, "base64");
  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buffer.length - 9) {
    if (buffer[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buffer[offset + 1]!;
    if (marker >= 0xc0 && marker <= 0xc2)
      return {
        widthPx: buffer.readUInt16BE(offset + 7),
        heightPx: buffer.readUInt16BE(offset + 5),
      };
    if (offset + 3 >= buffer.length) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
  const buffer = head(base64Data, 10);
  if (buffer.length < 10) return null;
  const signature = buffer.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  return { widthPx: buffer.readUInt16LE(6), heightPx: buffer.readUInt16LE(8) };
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
  const buffer = head(base64Data, 30);
  if (buffer.length < 30) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WEBP")
    return null;
  const chunk = buffer.toString("ascii", 12, 16);
  if (chunk === "VP8 ")
    return {
      widthPx: buffer.readUInt16LE(26) & 0x3fff,
      heightPx: buffer.readUInt16LE(28) & 0x3fff,
    };
  if (chunk === "VP8L") {
    const bits = buffer.readUInt32LE(21);
    return { widthPx: (bits & 0x3fff) + 1, heightPx: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X")
    return {
      widthPx: (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16)) + 1,
      heightPx: (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16)) + 1,
    };
  return null;
}

export function getImageDimensions(base64Data: string, mimeType: string) {
  if (mimeType === "image/png") return getPngDimensions(base64Data);
  if (mimeType === "image/jpeg") return getJpegDimensions(base64Data);
  if (mimeType === "image/gif") return getGifDimensions(base64Data);
  if (mimeType === "image/webp") return getWebpDimensions(base64Data);
  return null;
}

export function renderImage(
  base64Data: string,
  image: ImageDimensions,
  options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number } | null {
  const protocol = getCapabilities().images;
  if (!protocol) return null;
  // Kitty: reduce its cell-aligned distortion; iTerm2 keeps its reservation.
  const size = calculateImageCellSize(
    image,
    options.maxWidthCells ?? 80,
    options.maxHeightCells,
    getCellDimensions(),
    protocol === "kitty",
  );
  if (protocol === "kitty") {
    if (options.imageId !== undefined)
      registerKittyImageMetadata({
        imageId: options.imageId,
        columns: size.columns,
        rows: size.rows,
        widthPx: image.widthPx,
        heightPx: image.heightPx,
      });
    const sequence = encodeKitty(base64Data, {
      columns: size.columns,
      rows: size.rows,
      imageId: options.imageId,
      moveCursor: options.moveCursor,
    });
    return { sequence, columns: size.columns, rows: size.rows, imageId: options.imageId };
  }
  const sequence = encodeITerm2(base64Data, {
    width: size.columns,
    height: "auto",
    preserveAspectRatio: options.preserveAspectRatio ?? true,
  });
  return { sequence, columns: size.columns, rows: size.rows };
}

/** `text` as an OSC 8 hyperlink; terminals without OSC 8 show the text alone. */
export const hyperlink = (text: string, url: string) =>
  `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

function shortenPath(filename: string) {
  const home = homedir();
  if (
    home &&
    (filename === home || filename.startsWith(`${home}/`) || filename.startsWith(`${home}\\`))
  )
    return `~${filename.slice(home.length)}`;
  return filename;
}

/**
 * Text for an image the terminal cannot draw: home paths shortened to ~/…,
 * linked to their file:// URL when hyperlinks work.
 */
export function imageFallback(
  mimeType: string,
  dimensions?: ImageDimensions | null,
  filename?: string,
) {
  const parts: string[] = [];
  if (filename) {
    const display = shortenPath(filename);
    parts.push(
      getCapabilities().hyperlinks && isAbsolute(filename)
        ? hyperlink(display, pathToFileURL(filename).href)
        : display,
    );
  }
  parts.push(`[${mimeType}]`);
  if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
  return `[Image: ${parts.join(" ")}]`;
}
