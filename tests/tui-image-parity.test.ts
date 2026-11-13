// Ogma's terminal capabilities and image encoding against pi-tui 1.5.2's:
// the same environments, images, sizes and lines must give the same results.
import { homedir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as pi from "@earendil-works/pi-tui/dist/terminal-image.js";
import * as own from "../packages/tui/src/terminal/image.ts";

const ENV_KEYS = [
  "TERM_PROGRAM", "TERMINAL_EMULATOR", "TERM", "COLORTERM", "TMUX", "ORCA_IMAGE_PROTOCOL",
  "KITTY_WINDOW_ID", "GHOSTTY_RESOURCES_DIR", "WEZTERM_PANE", "WARP_SESSION_ID",
  "WARP_TERMINAL_SESSION_UUID", "ITERM_SESSION_ID", "WT_SESSION", "ALACRITTY_WINDOW_ID",
  "PI_HYPERLINKS", "PI_IMAGE_PROTOCOL", "PI_TRUE_COLOR",
];
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const setEnv = (env: Record<string, string>) => {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
};

const ENVIRONMENTS: Record<string, string>[] = [
  {},
  { TERM: "xterm-256color" },
  { TERM: "xterm-direct" },
  { COLORTERM: "truecolor" },
  { COLORTERM: "24bit", TERM: "xterm" },
  { TMUX: "/tmp/tmux", TERM_PROGRAM: "ghostty", COLORTERM: "truecolor" },
  { TERM: "tmux-256color" },
  { TERM: "screen-256color", KITTY_WINDOW_ID: "1" },
  { TERM_PROGRAM: "herdr", KITTY_WINDOW_ID: "1" },
  { TERM_PROGRAM: "herdr", COLORTERM: "truecolor" },
  { TERM_PROGRAM: "rex" },
  { TERM_PROGRAM: "orca" },
  { TERM_PROGRAM: "Orca", ORCA_IMAGE_PROTOCOL: "kitty" },
  { KITTY_WINDOW_ID: "3" },
  { TERM_PROGRAM: "kitty" },
  { TERM_PROGRAM: "ghostty" },
  { TERM: "xterm-ghostty" },
  { GHOSTTY_RESOURCES_DIR: "/x" },
  { WEZTERM_PANE: "0" },
  { TERM_PROGRAM: "WezTerm" },
  { TERM_PROGRAM: "WarpTerminal" },
  { WARP_SESSION_ID: "1" },
  { WARP_TERMINAL_SESSION_UUID: "u" },
  { ITERM_SESSION_ID: "w0" },
  { TERM_PROGRAM: "iTerm.app" },
  { WT_SESSION: "s" },
  { TERM_PROGRAM: "alacritty" },
  { TERM: "alacritty" },
  { ALACRITTY_WINDOW_ID: "1" },
  { TERM_PROGRAM: "vscode" },
  { TERM_PROGRAM: "zed" },
  { TERMINAL_EMULATOR: "JetBrains-JediTerm" },
  { TERM_PROGRAM: "Apple_Terminal" },
];
const OVERRIDES: Record<string, string>[] = [
  {},
  { PI_HYPERLINKS: "1" },
  { PI_HYPERLINKS: "0" },
  { PI_HYPERLINKS: "yes" },
  { PI_IMAGE_PROTOCOL: "kitty" },
  { PI_IMAGE_PROTOCOL: "ITERM2" },
  { PI_IMAGE_PROTOCOL: "none" },
  { PI_IMAGE_PROTOCOL: "0" },
  { PI_IMAGE_PROTOCOL: "sixel" },
  { PI_TRUE_COLOR: "1" },
  { PI_TRUE_COLOR: "0" },
  { PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty", PI_TRUE_COLOR: "0" },
];

const base64 = (bytes: number[] | Buffer) => Buffer.from(bytes).toString("base64");
const png = (width: number, height: number, extra = 40) => {
  const buffer = Buffer.alloc(24 + extra, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
};
const jpeg = (width: number, height: number, segments = 2) => {
  const parts = [Buffer.from([0xff, 0xd8])];
  for (let i = 0; i < segments; i++)
    parts.push(Buffer.from([0xff, 0xe0 + i, 0x00, 0x06, 1, 2, 3, 4]));
  const frame = Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 0, 0, 0, 3, 0, 0, 0]);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  parts.push(frame, Buffer.alloc(8));
  return Buffer.concat(parts);
};
const gif = (width: number, height: number) => {
  const buffer = Buffer.alloc(16);
  buffer.write("GIF89a", 0, "ascii");
  buffer.writeUInt16LE(width, 6);
  buffer.writeUInt16LE(height, 8);
  return buffer;
};
const webp = (chunk: string, fill: (buffer: Buffer) => void) => {
  const buffer = Buffer.alloc(40);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write(chunk, 12, "ascii");
  fill(buffer);
  return buffer;
};
const IMAGES: [string, string][] = [
  ["image/png", base64(png(640, 480))],
  ["image/png", base64(png(1, 1, 0))],
  ["image/png", base64(png(0xffffffff, 3))],
  ["image/png", base64(png(10, 20)).replace(/(.{8})/g, "$1\n")],
  ["image/png", base64(png(10, 20)).slice(0, 30)],
  ["image/png", "not base64 at all!"],
  ["image/jpeg", base64(jpeg(1920, 1080))],
  ["image/jpeg", base64(jpeg(3, 4, 0))],
  ["image/jpeg", base64(jpeg(3, 4).subarray(0, 12))],
  ["image/jpeg", base64([0xff, 0xd8, 0x00, 0xff, 0xe0, 0x00, 0x01, 0, 0, 0, 0, 0, 0])],
  ["image/gif", base64(gif(320, 200))],
  ["image/gif", base64(Buffer.from("GIF88a0000000000"))],
  ["image/webp", base64(webp("VP8 ", (b) => (b.writeUInt16LE(0xc123, 26), b.writeUInt16LE(77, 28))))],
  ["image/webp", base64(webp("VP8L", (b) => b.writeUInt32LE((99 << 14) | 199, 21)))],
  ["image/webp", base64(webp("VP8X", (b) => b.set([1, 2, 3, 4, 5, 6], 24)))],
  ["image/webp", base64(webp("VP8Z", () => {}))],
  ["image/webp", base64(webp("VP8 ", () => {}).subarray(0, 29))],
  ["image/bmp", base64(png(5, 5))],
];

const SIZES = [
  { widthPx: 1, heightPx: 1 },
  { widthPx: 0, heightPx: 0 },
  { widthPx: 640, heightPx: 480 },
  { widthPx: 480, heightPx: 640 },
  { widthPx: 4000, heightPx: 30 },
  { widthPx: 30, heightPx: 4000 },
  { widthPx: 1366, heightPx: 768 },
];
const CELLS = [
  { widthPx: 9, heightPx: 18 },
  { widthPx: 7, heightPx: 15 },
  { widthPx: 12, heightPx: 27 },
];

beforeAll(() => own.linkImageKernel(undefined));
afterAll(() => {
  setEnv(saved as Record<string, string>);
  pi.resetCapabilitiesCache();
  own.resetCapabilitiesCache();
});

describe("terminal image", () => {
  it("detects the same capabilities", () => {
    for (const env of ENVIRONMENTS)
      for (const overrides of OVERRIDES)
        for (const tmux of [true, false]) {
          setEnv({ ...env, ...overrides });
          const forwards = () => tmux;
          expect(own.detectCapabilities(forwards), JSON.stringify(env)).toEqual(
            pi.detectCapabilities(forwards),
          );
        }
  });

  it("caches and overrides the same way", () => {
    setEnv({ TERM_PROGRAM: "ghostty" });
    const steps: [string, Partial<pi.TerminalCapabilities>?][] = [
      ["get"], ["override", { hyperlinks: false }], ["get"], ["override", { hyperlinks: false }],
      ["get"], ["override", { images: null, trueColor: false }], ["get"], ["reset"], ["get"],
      ["set", { images: "iterm2", trueColor: true, hyperlinks: true }], ["get"],
      ["override", {}], ["get"],
    ];
    for (const [step, value] of steps) {
      if (step === "override") {
        pi.setCapabilityOverrides(value!);
        own.setCapabilityOverrides(value!);
      } else if (step === "set") {
        pi.setCapabilities(value as pi.TerminalCapabilities);
        own.setCapabilities(value as own.TerminalCapabilities);
      } else if (step === "reset") {
        pi.resetCapabilitiesCache();
        own.resetCapabilitiesCache();
      } else expect(own.getCapabilities()).toEqual(pi.getCapabilities());
    }
  });

  it("encodes the same sequences", () => {
    const options = [
      {},
      { columns: 10, rows: 4 },
      { columns: 0, rows: 0, imageId: 0 },
      { imageId: 42, moveCursor: false },
      { columns: 80, rows: 30, imageId: 7, moveCursor: true },
    ];
    for (const length of [0, 1, 4095, 4096, 4097, 8192, 8193, 20_000]) {
      const data = "A".repeat(length).replace(/A{7}/g, "Bcd/+9z");
      for (const option of options)
        expect(own.encodeKitty(data, option)).toBe(pi.encodeKitty(data, option));
      for (const option of [
        {},
        { inline: false, width: 10, height: "auto", name: "图.png" },
        { width: "50%", preserveAspectRatio: false },
        { preserveAspectRatio: true, name: "" },
      ])
        expect(own.encodeITerm2(data, option)).toBe(pi.encodeITerm2(data, option));
    }
    for (const id of [1, 99, 0xffffffff]) expect(own.deleteKittyImage(id)).toBe(pi.deleteKittyImage(id));
    expect(own.deleteAllKittyImages()).toBe(pi.deleteAllKittyImages());
    expect(own.deleteAllKittyPlacements()).toBe(pi.deleteAllKittyPlacements());
    expect(own.hyperlink("文字", "https://a.b/c?d=1")).toBe(pi.hyperlink("文字", "https://a.b/c?d=1"));
  });

  it("sizes images in cells the same", () => {
    for (const size of SIZES)
      for (const cell of CELLS)
        for (const width of [0.5, 1, 7, 40, 80, 200.9])
          for (const height of [undefined, 0, 1, 5, 24, 100])
            for (const optimize of [false, true])
              expect(own.calculateImageCellSize(size, width, height, cell, optimize)).toEqual(
                pi.calculateImageCellSize(size, width, height, cell, optimize),
              );
    for (const size of SIZES)
      for (const width of [1, 33, 120])
        expect(own.calculateImageRows(size, width)).toBe(pi.calculateImageRows(size, width));
  });

  it("reads the same image dimensions", () => {
    for (const [mime, data] of IMAGES) {
      for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", mime])
        expect(own.getImageDimensions(data, type), `${mime} as ${type}`).toEqual(
          pi.getImageDimensions(data, type),
        );
    }
  });

  it("renders, registers, places and crops images the same", () => {
    const data = base64(png(300, 900, 9000));
    for (const images of ["kitty", "iterm2", null] as const)
      for (const cell of CELLS) {
        const caps = { images, trueColor: true, hyperlinks: false };
        pi.setCapabilities(caps);
        own.setCapabilities(caps);
        pi.setCellDimensions(cell);
        own.setCellDimensions(cell);
        for (const [i, options] of [
          {},
          { maxWidthCells: 30, maxHeightCells: 12, imageId: 1001 },
          { maxWidthCells: 120, imageId: 1002, moveCursor: false },
          { maxHeightCells: 3, preserveAspectRatio: false, imageId: 1003 },
        ].entries()) {
          const dims = SIZES[i % SIZES.length]!;
          const ours = own.renderImage(data, dims, options);
          expect(ours).toEqual(pi.renderImage(data, dims, options));
          if (!ours) continue;
          const lines = [
            ours.sequence,
            `  ${ours.sequence}  `,
            `\x1b[2A${ours.sequence}`,
            ours.sequence.replace("a=T", "a=T,r=0"),
            ours.sequence.replace(/i=\d+/, "i=999"),
            ours.sequence.slice(0, -2),
            ours.sequence.replace(/m=0;/, "m=1;"),
            ours.sequence.replace(/\x1b_Gm=1;/, "\x1b_Xm=1;"),
            "plain text",
          ];
          for (const line of lines) {
            expect(own.isImageLine(line)).toBe(pi.isImageLine(line));
            expect(own.getKittyImageMetadata(line)).toEqual(pi.getKittyImageMetadata(line));
            expect(own.getKittyImagePlacementRows(line)).toBe(pi.getKittyImagePlacementRows(line));
            const ourPlacement = own.getKittyImagePlacement(line);
            const piPlacement = pi.getKittyImagePlacement(line);
            // Generations count registrations in each module; the rest must agree.
            expect(ourPlacement && { ...ourPlacement, transmissionGeneration: 0 }).toEqual(
              piPlacement && { ...piPlacement, transmissionGeneration: 0 },
            );
            for (const hidden of [-1, 0, 1, 2, 5, 40])
              for (const visible of [0, 1, 3, 100])
                expect(own.cropKittyImageLine(line, hidden, visible)).toBe(
                  pi.cropKittyImageLine(line, hidden, visible),
                );
          }
        }
      }
    expect(own.getMaxKittyImageRows()).toBe(pi.getMaxKittyImageRows());
  });

  it("writes the same fallback text", () => {
    const home = homedir();
    for (const hyperlinks of [false, true]) {
      const caps = { images: null, trueColor: true, hyperlinks };
      pi.setCapabilities(caps);
      own.setCapabilities(caps);
      for (const file of [undefined, "", "a.png", "/tmp/a b.png", home, `${home}/图/x.png`, `${home}x/y.png`])
        for (const dims of [undefined, null, { widthPx: 3, heightPx: 4 }])
          expect(own.imageFallback("image/png", dims, file)).toBe(
            pi.imageFallback("image/png", dims ?? undefined, file),
          );
    }
  });

  it("reads the render loop's state through the kernel link", () => {
    const caps = { images: "kitty", trueColor: false, hyperlinks: true } as const;
    const registered: own.KittyImageMetadata[] = [];
    own.linkImageKernel({
      getCapabilities: () => caps,
      getCellDimensions: () => ({ widthPx: 10, heightPx: 20 }),
      registerKittyImageMetadata: (metadata) => registered.push(metadata),
    });
    try {
      own.setCapabilities({ images: null, trueColor: true, hyperlinks: false });
      expect(own.getCapabilities()).toBe(caps);
      const image = own.renderImage("AAAA", { widthPx: 100, heightPx: 100 }, { imageId: 5, maxWidthCells: 10 });
      expect(image).toMatchObject({ columns: 10, rows: 5 });
      expect(registered).toEqual([{ imageId: 5, columns: 10, rows: 5, widthPx: 100, heightPx: 100 }]);
      expect(own.getKittyImageMetadata(image!.sequence)).toEqual(registered[0]);
    } finally {
      own.linkImageKernel(undefined);
    }
  });
});
