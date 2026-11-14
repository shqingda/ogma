// Ogma's render loop and alternate screen against pi-tui 1.5.2's: the same
// component trees, terminal sizes, keys, mouse gestures, terminal replies and
// overlay calls must write the same bytes to the terminal and leave the same
// state. Both screens run side by side on fake timers, so every frame,
// throttle and double-click window lines up.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { piTui, recorded } from "./helpers/pi-tui-recording.ts";
const { TuiAltScreen: PiTuiAltScreen } = await piTui("dist/tui-alt-screen.js");
const { Text: PiText } = await piTui("dist/components/text.js");
const { VStack: PiVStack } = await piTui("dist/components/v-stack.js");
const { HStack: PiHStack } = await piTui("dist/components/h-stack.js");
const { ScrollView: PiScrollView } = await piTui("dist/components/scroll-view.js");
const { Input: PiInput } = await piTui("dist/components/input.js");
const piImage = await piTui("dist/terminal-image.js");
const piColors = await piTui("dist/terminal-colors.js");
const piSearch = await piTui("dist/alt-screen-search.js");
import { TuiAltScreen } from "../packages/tui/src/render/alt-screen.ts";
import { Text } from "../packages/tui/src/components/text.ts";
import { HStack, VStack } from "../packages/tui/src/components/stack.ts";
import { ScrollView } from "../packages/tui/src/components/scroll-view.ts";
import { Input } from "../packages/tui/src/components/input.ts";
import * as ownImage from "../packages/tui/src/terminal/image.ts";
import * as ownColors from "../packages/tui/src/render/terminal-colors.ts";
import * as ownSearch from "../packages/tui/src/render/alt-screen-search.ts";
import type { Component, TuiMouseEvent } from "../packages/tui/src/render/component.ts";
import type { Terminal } from "../packages/tui/src/terminal/process-terminal.ts";
import type { OverlayHandle } from "../packages/tui/src/render/tui-base.ts";
import { corpus } from "./helpers/text-corpus.ts";

/** Each side's component classes and image renderer, so trees are built twice. */
type Kit = {
  Text: typeof Text;
  VStack: typeof VStack;
  HStack: typeof HStack;
  ScrollView: typeof ScrollView;
  Input: typeof Input;
  renderImage: typeof ownImage.renderImage;
  getCellDimensions: typeof ownImage.getCellDimensions;
};
const PI_KIT = {
  Text: PiText,
  VStack: PiVStack,
  HStack: PiHStack,
  ScrollView: PiScrollView,
  Input: PiInput,
  renderImage: piImage.renderImage,
  getCellDimensions: piImage.getCellDimensions,
} as unknown as Kit;
const OWN_KIT: Kit = {
  Text,
  VStack,
  HStack,
  ScrollView,
  Input,
  renderImage: ownImage.renderImage,
  getCellDimensions: ownImage.getCellDimensions,
};

class FakeTerminal implements Terminal {
  writes: string[] = [];
  onInput: (data: string) => void = () => {};
  onResize: () => void = () => {};
  constructor(
    public cols: number,
    public rowCount: number,
  ) {}
  start(onInput: (data: string) => void, onResize: () => void) {
    this.onInput = onInput;
    this.onResize = onResize;
  }
  stop() {}
  async drainInput() {}
  write(data: string) {
    this.writes.push(data);
  }
  get columns() {
    return this.cols;
  }
  get rows() {
    return this.rowCount;
  }
  get kittyProtocolActive() {
    return true;
  }
  moveBy() {}
  hideCursor() {
    this.writes.push("<hide>");
  }
  showCursor() {
    this.writes.push("<show>");
  }
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

/** A component that takes mouse gestures and logs what it receives. */
class Clicker implements Component {
  log: string[] = [];
  focused = false;
  constructor(
    private readonly label: string,
    private readonly result: { handled?: boolean; capture?: boolean; focus?: boolean; render?: boolean },
  ) {}
  render(width: number) {
    return [`[${this.label}]`.padEnd(width, "."), `${this.focused ? "*" : " "}${this.log.length}`];
  }
  handleMouse(event: TuiMouseEvent) {
    this.log.push(
      `${event.type}:${event.button}:${event.x},${event.y}/${event.width}x${event.height}:${event.clickCount ?? ""}:${event.wheelDelta ?? ""}`,
    );
    return this.result;
  }
  handleInput(data: string) {
    this.log.push(`key:${JSON.stringify(data)}`);
  }
  invalidate() {}
}

const PROMPT = "\x1b]133;A\x07";
const CURSOR = "\x1b_pi:c\x07";
const link = (text: string, url: string) => `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
function transcript(count: number) {
  // A known first line: a path to double-click and a link to click.
  const lines = [`open ~/src/.config/alt-screen.ts or ${link("the docs", "https://example.com/top")} now`];
  for (let i = 0; i < count; i++) {
    if (i % 9 === 0) lines.push(`${PROMPT}\x1b[1m> prompt ${i}\x1b[22m`);
    const sample = corpus[i % corpus.length]!;
    lines.push(i % 5 === 0 ? `see ${link("the docs", `https://example.com/${i}`)} and the ${sample}` : `${i}: the ${sample}`);
  }
  return lines.join("\n");
}

type Built = { root?: Component; children: Component[]; focus?: Component; clickers: Clicker[] };
type Tree = (kit: Kit) => Built;

const TREES: Record<string, Tree> = {
  implicit: (kit) => {
    const input = new kit.Input();
    input.setValue("draft text");
    const clicker = new Clicker("button", { focus: true });
    return {
      children: [new kit.Text(transcript(60), 1, 0), clicker, input],
      focus: input,
      clickers: [clicker],
    };
  },
  layout: (kit) => {
    const input = new kit.Input();
    const main = new kit.ScrollView(new kit.Text(transcript(80), 0, 0), {
      follow: "end",
      primary: true,
      scrollbar: "always",
    });
    const side = new kit.ScrollView(new kit.Text(transcript(30), 0, 0), { scrollbar: "auto", overscroll: "contain" });
    const capture = new Clicker("drag", { handled: true, capture: true });
    const plain = new Clicker("plain", { handled: true, render: false });
    const root = new kit.VStack([
      {
        component: new kit.HStack([{ component: main, basis: 60 }, { component: side, basis: 29 }], { gap: 1 }),
        basis: 0,
        grow: 1,
      },
      new kit.HStack([{ component: capture, grow: 1 }, { component: plain, grow: 1 }]),
      // Taller than its slot: the rows around the cursor marker show.
      { component: { render: () => ["l0", "l1", "l2", `l3 ${CURSOR}x`, "l4"], invalidate() {} }, maxSize: 2 },
      input,
    ]);
    return { root, children: [], focus: input, clickers: [capture, plain] };
  },
  image: (kit) => {
    // Without image support renderImage gives null: a one-line placeholder.
    const image = kit.renderImage("AAAA", { widthPx: 90, heightPx: 720 }, { imageId: 77, maxWidthCells: 10 });
    const lines = image ? [image.sequence, ...Array<string>(image.rows - 1).fill("")] : ["[image]"];
    const imageLines = { render: () => lines, invalidate() {} };
    const text = new kit.Text(transcript(20));
    const text2 = new kit.Text(transcript(20));
    return { children: [text, imageLines, text2], clickers: [] };
  },
};

type Step =
  | string
  | { resize: [number, number] }
  | { act: (tui: TuiAltScreen) => unknown }
  | { wait: number };

const sgr = (button: number, x: number, y: number, release = false) =>
  `\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`;
const KEYS = {
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  ctrlUp: "\x1b[1;5A",
  ctrlDown: "\x1b[1;5B",
  ctrlHome: "\x1b[1;5H",
  ctrlEnd: "\x1b[1;5F",
  search: "\x1b[102;6u",
  enter: "\r",
  shiftEnter: "\x1b[13;2u",
  ctrlG: "\x07",
  escape: "\x1b",
};

type Overlays = {
  boxes: Record<"a" | "b" | "c" | "d", Component>;
} & Record<"a" | "b" | "c" | "d", OverlayHandle>;
const overlays = new WeakMap<TuiAltScreen, Overlays>();
const overlay = (tui: TuiAltScreen) => overlays.get(tui)!;

const SCRIPTS: Record<string, Step[]> = {
  keys: [
    "a", "b", KEYS.pageUp, KEYS.pageUp, KEYS.pageDown, KEYS.ctrlUp, KEYS.ctrlUp, KEYS.ctrlDown,
    KEYS.ctrlHome, KEYS.ctrlEnd, "\x1b[97;1:3u", "\x7f", { resize: [50, 14] }, KEYS.pageUp, { resize: [30, 10] }, KEYS.pageUp, { resize: [90, 30] },
    "\x1b[O", "\x1b[I",
  ],
  wheel: [
    sgr(64, 5, 3), sgr(64, 5, 3), sgr(65, 5, 3), sgr(72, 5, 3), sgr(73, 70, 5), sgr(64, 70, 5),
    "\x1b[M`%%", "\x1b[Ma%%", sgr(66, 5, 3), { wait: 300 }, sgr(65, 5, 3),
    ...Array.from({ length: 8 }, () => sgr(64, 70, 5)), sgr(65, 70, 5), sgr(64, 30, 5), sgr(65, 30, 5),
  ],
  select: [
    KEYS.pageUp,
    sgr(0, 2, 3), sgr(32, 9, 3), sgr(32, 20, 6), sgr(0, 20, 6, true), { wait: 40 },
    sgr(0, 6, 4), sgr(0, 6, 4, true), { wait: 100 }, sgr(0, 6, 4), sgr(0, 6, 4, true), { wait: 100 },
    sgr(0, 6, 4), sgr(0, 6, 4, true), { wait: 700 },
    sgr(0, 3, 0), sgr(32, 3, 15), { wait: 200 }, sgr(32, 3, 8), sgr(0, 3, 8, true),
    { act: (tui) => tui.hasActiveSelection() }, { act: (tui) => tui.resetTextSelection() },
    sgr(0, 0, 1), sgr(35, 4, 1), sgr(3, 4, 1, true), "\x1b[O",
    sgr(2, 4, 4), sgr(2, 4, 4, true), sgr(35, 10, 10), { wait: 1200 },
    KEYS.ctrlHome, sgr(0, 15, 0), sgr(0, 15, 0, true), sgr(0, 15, 0), sgr(0, 15, 0, true), sgr(32, 40, 2),
    sgr(32, 3, 0), sgr(0, 3, 0, true), { wait: 700 }, sgr(0, 15, 0), sgr(0, 15, 0, true), sgr(0, 15, 0),
    sgr(0, 15, 0, true), sgr(0, 15, 0), sgr(32, 2, 3), sgr(0, 2, 3, true),
  ],
  links: [KEYS.ctrlHome, sgr(0, 39, 0), sgr(0, 39, 0, true), sgr(0, 39, 0), sgr(32, 41, 0), sgr(0, 41, 0, true), sgr(0, 6, 2), sgr(0, 6, 2, true), sgr(0, 6, 7), sgr(0, 6, 7, true), sgr(0, 9, 13), sgr(32, 9, 13), sgr(0, 9, 13, true)],
  click: [
    sgr(0, 3, 21), sgr(0, 3, 21, true), sgr(0, 3, 21), sgr(0, 3, 21, true), sgr(0, 3, 21), sgr(32, 6, 21),
    sgr(32, 1, 2), sgr(0, 1, 2, true), sgr(0, 50, 21), sgr(0, 50, 21, true), "x", sgr(35, 4, 21), sgr(64, 3, 21),
    sgr(0, 60, 22), sgr(0, 60, 22, true), "y",
  ],
  scrollbar: [
    sgr(35, 59, 4), sgr(0, 59, 2), sgr(32, 59, 9), sgr(0, 59, 9, true), sgr(0, 59, 8), sgr(32, 59, 1),
    sgr(32, 59, 30), sgr(0, 59, 30, true), sgr(0, 59, 16), sgr(0, 59, 16, true), sgr(35, 89, 3), sgr(0, 89, 6),
    sgr(32, 89, 12), sgr(0, 89, 12, true),
    sgr(35, 66, 4), sgr(0, 66, 2), sgr(32, 66, 9), sgr(32, 66, 14), sgr(0, 66, 14, true), sgr(35, 66, 5),
    sgr(0, 66, 18), sgr(0, 66, 18, true), sgr(35, 80, 3), sgr(0, 89, 6), sgr(0, 89, 6, true), sgr(35, 10, 10),
    { wait: 1500 },
  ],
  search: [
    KEYS.search, "t", "h", "e", KEYS.enter, KEYS.enter, KEYS.ctrlG, KEYS.shiftEnter, "\x1b[103;6u", "\x7f", "\x7f", "\x7f",
    "z", "q", "x", "\x7f", "\x7f", "\x7f", "d", "o", "c", "s", sgr(35, 70, 3), sgr(0, 70, 3), sgr(0, 70, 3, true),
    { resize: [60, 20] }, KEYS.enter, KEYS.pageUp, KEYS.escape, KEYS.search, "1", "2", KEYS.search, "a",
  ],
  overlays: [
    {
      act: (tui) => {
        const box = (label: string) => ({ render: (w: number) => [`<${label}>`.padEnd(w, "#"), "second"], invalidate() {} });
        const boxes = { a: box("a"), b: box("b"), c: box("c"), d: box("d") };
        overlays.set(tui, {
          boxes,
          a: tui.showOverlay(boxes.a, { width: "50%", anchor: "bottom-left", margin: { left: 2, bottom: 1 } }),
          b: tui.showOverlay(boxes.b, { width: 20, row: "30%", col: "60%", maxHeight: 1, offsetX: -2, offsetY: 1 }),
          c: tui.showOverlay(boxes.c, { nonCapturing: true, anchor: "right-center", minWidth: 30, width: 5 }),
          d: tui.showOverlay(boxes.d, { visible: (w) => w > 70, anchor: "top-center", row: 2, col: 3 }),
        });
      },
    },
    "k", sgr(0, 4, 20), sgr(0, 4, 20, true), sgr(64, 4, 20),
    { resize: [60, 24] }, "j", { resize: [90, 24] },
    { act: (tui) => overlay(tui).a.setHidden(true) },
    "m",
    { act: (tui) => overlay(tui).a.setHidden(false) },
    { act: (tui) => overlay(tui).b.focus() },
    { act: (tui) => tui.setFocus(overlay(tui).boxes.a) },
    { act: (tui) => overlay(tui).a.unfocus() },
    { act: (tui) => overlay(tui).a.isFocused() },
    { act: (tui) => overlay(tui).c.focus() },
    { act: (tui) => tui.hideOverlay() },
    { act: (tui) => overlay(tui).a.focus() },
    { act: (tui) => tui.setFocus(null) },
    "p",
    { act: (tui) => overlay(tui).a.unfocus({ target: null }) },
    { act: (tui) => overlay(tui).a.getBounds() },
    { act: (tui) => overlay(tui).b.hide() },
    { act: (tui) => tui.hideOverlay() },
    { act: (tui) => tui.hideOverlay() },
    { act: (tui) => tui.hasOverlay() },
    "n",
  ],
  replies: [
    { act: (tui) => tui.setTerminalColorSchemeNotifications(true) },
    "\x1b[?997;2n", "\x1b[?997;1n\x1b[?997;2n",
    { act: (tui) => tui.queryTerminalColors({ timeoutMs: 100 }).then((c) => JSON.stringify(c)) },
    "\x1b]10;rgb:ffff/ffff/ffff\x1b\\", "\x1b]11;#102030\x07", "\x1b]4;3;rgb:aa/bb/cc\x07", "\x1b]4;3;rgb:00/00/00\x07",
    "\x1b]11;bogus\x07", "\x1b[?62;22c",
    { act: (tui) => tui.queryTerminalColors({ timeoutMs: 50, onLateReply: () => {} }) },
    { wait: 80 }, "\x1b]10;#ffffff\x07", "\x1b[?1;2c", "\x1b]10;#ffffff\x07",
    "\x1b[6;20;10t", "\x1b[6;0;10t", "\x1b[6;10;0t", "q",
    // Each step advances 60 ms: a long timeout, so the replies complete it.
    { act: (tui) => tui.queryTerminalColors({ timeoutMs: 60_000 }).then((c) => JSON.stringify(c)) },
    "\x1b]10;#010203\x07", "\x1b]11;#040506\x07",
    ...Array.from({ length: 16 }, (_, i) => `\x1b]4;${i};rgb:${i}0/${i}1/${i}2\x07`),
    "\x1b[?62c",
  ],
  cursor: [
    { act: (tui) => tui.setShowHardwareCursor(false) }, "a",
    { act: (tui) => tui.setShowHardwareCursor(true) }, "b",
    { act: (tui) => tui.setFocus(null) }, "c",
    { act: (tui) => tui.renderNow(true) }, { act: (tui) => tui.requestRender(true) },
  ],
};

type Run = {
  tui: TuiAltScreen;
  terminal: FakeTerminal;
  built: Built;
  kit: Kit;
  results: unknown[];
  opened: string[];
};

function start(
  Screen: typeof TuiAltScreen,
  kit: Kit,
  tree: Tree,
  showCursor: boolean,
  options: (opened: string[]) => object,
): Run {
  const terminal = new FakeTerminal(90, 24);
  const opened: string[] = [];
  const tui = new Screen(terminal, showCursor, undefined, options(opened));
  const built = tree(kit);
  for (const child of built.children) tui.addChild(child);
  if (built.root) tui.setLayoutRoot(built.root);
  if (built.focus) tui.setFocus(built.focus);
  tui.start();
  return { tui, terminal, built, kit, results: [], opened };
}

function apply(run: Run, step: Step) {
  if (typeof step === "string") run.terminal.onInput(step);
  else if ("resize" in step) {
    [run.terminal.cols, run.terminal.rowCount] = step.resize;
    run.terminal.onResize();
  } else if ("act" in step) {
    const result = step.act(run.tui);
    if (result instanceof Promise) result.then((value) => run.results.push(value));
    else run.results.push(result === undefined ? null : result);
  } else vi.advanceTimersByTime(step.wait);
}

function snapshot(run: Run) {
  const tui = run.tui;
  const focused = tui.getFocusedComponent();
  const known: (Component | undefined)[] = [run.built.focus, ...run.built.clickers, ...run.built.children];
  return {
    writes: run.terminal.writes.splice(0),
    screen: tui.getScreenLines(),
    top: tui.viewportTop,
    following: tui.isFollowingOutput,
    selection: tui.hasActiveSelection(),
    focus: focused === null ? null : known.indexOf(focused),
    clicks: run.built.clickers.map((clicker) => clicker.log.splice(0)),
    redraws: tui.fullRedraws,
    results: run.results.splice(0),
    cell: run.kit.getCellDimensions(),
    opened: run.opened.splice(0),
  };
}

const CAPS = [
  { images: null, trueColor: true, hyperlinks: true },
  { images: "kitty", trueColor: true, hyperlinks: false },
] as const;
const OPTION_SETS: { name: string; showCursor: boolean; options: (opened: string[]) => object }[] = [
  { name: "default", showCursor: true, options: () => ({}) },
  {
    name: "styled",
    showCursor: false,
    options: (opened) => ({
      wheelScrollLines: 3,
      copyOnSelect: false,
      scrollToEndIndicator: () => " ↓ new output below, press Ctrl+End ",
      searchMatchStyle: (t: string) => `\x1b[44m${t}\x1b[49m`,
      searchCurrentMatchStyle: (t: string) => `\x1b[41m${t}\x1b[49m`,
      searchNavigationButtonStyle: (t: string, hovered: boolean) => (hovered ? `\x1b[7m${t}\x1b[27m` : t),
      openUrl: (url: string) => opened.push(url),
    }),
  },
  { name: "no mouse", showCursor: true, options: () => ({ mouse: false, copySelection: async () => "Nope" }) },
];

const savedEnv = { TMUX: process.env.TMUX, TERM: process.env.TERM };
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "performance", "Date"],
  });
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  Object.assign(process.env, savedEnv);
  piImage.resetCapabilitiesCache();
  ownImage.resetCapabilitiesCache();
});

describe("alternate screen", () => {
  for (const caps of CAPS)
    for (const set of OPTION_SETS)
      for (const [treeName, tree] of Object.entries(TREES))
        it(`${treeName}, ${set.name}, images ${caps.images}`, async () => {
          piImage.setCapabilities({ ...caps });
          ownImage.setCapabilities({ ...caps });
          process.env.TERM = set.name === "styled" ? "tmux-256color" : "xterm-256color";
          for (const [scriptName, script] of Object.entries(SCRIPTS)) {
            const pi = start(PiTuiAltScreen as unknown as typeof TuiAltScreen, PI_KIT, tree, set.showCursor, set.options);
            const own = start(TuiAltScreen, OWN_KIT, tree, set.showCursor, set.options);
            // Renders are queued on (real) next ticks, then throttled on (fake) timers.
            const tick = () => new Promise<void>((resolve) => process.nextTick(resolve));
            const flush = async () => {
              for (let i = 0; i < 3; i++) {
                await tick();
                await tick();
                vi.advanceTimersByTime(20);
              }
            };
            await flush();
            expect(snapshot(own), `${scriptName} start`).toEqual(recorded(() => snapshot(pi)));
            for (const [index, step] of script.entries()) {
              apply(pi, step);
              apply(own, step);
              await flush();
              const ownSnap = snapshot(own);
              expect(ownSnap, `${scriptName} step ${index}: ${JSON.stringify(step)}`).toEqual(recorded(() => snapshot(pi)));
            }
            // Leaving prints the document; the second keeps the screen.
            const preserve = scriptName.length % 2 === 0;
            pi.tui.stop({ preserveScreen: preserve });
            own.tui.stop({ preserveScreen: preserve });
            expect(snapshot(own), `${scriptName} stop`).toEqual(recorded(() => snapshot(pi)));
          }
        });

  it("restores the terminal on an exit that skips stop()", () => {
    piImage.setCapabilities({ ...CAPS[0] });
    ownImage.setCapabilities({ ...CAPS[0] });
    const restores = (Screen: typeof TuiAltScreen) => {
      const terminal = new FakeTerminal(40, 10);
      const calls: string[] = [];
      (terminal as Terminal).restoreOnExit = (before, after) => calls.push(before, after);
      const tui = new Screen(terminal, true);
      tui.setTerminalColorSchemeNotifications(true);
      tui.start();
      process.emit("exit", 0);
      tui.stop();
      process.emit("exit", 0);
      return calls;
    };
    const theirs = recorded(() => restores(PiTuiAltScreen as unknown as typeof TuiAltScreen));
    expect(restores(TuiAltScreen)).toEqual(theirs);
    expect(theirs.length).toBe(2);
  });
});

describe("terminal colors", () => {
  const replies = [
    "\x1b]10;rgb:ffff/ffff/ffff\x07", "\x1b]11;rgb:0/80/ff\x1b\\", "\x1b]11;rgba:12/34/56/ff\x07", "\x1b]4;15;#abcdef\x07",
    "\x1b]4;300;#abcdef\x07", "\x1b]4;1;#abcdef012345\x07", "\x1b]4;1;#abcde\x07", "\x1b]10;rgb:zz/00/00\x07",
    "\x1b]10;rgb:ff/00\x07", "\x1b]10;rgb:8000/0001/aaaa\x07", "\x1b]10;rgb:7/f/1\x07", "\x1b]10;#ffffff", "\x1b]12;#ffffff\x07", "\x1b]10; rgb:1/2/3 \x07", "\x1b]10;RGB:A/B/C\x07",
    "\x1b[?997;1n", "\x1b[?997;2n\x1b[?997;1n", "\x1b[?997;3n", "x",
  ];
  it("parses replies the same", () => {
    for (const reply of replies) {
      expect(ownColors.parseOscColorResponse(reply), JSON.stringify(reply)).toEqual(piColors.parseOscColorResponse(reply));
      expect(ownColors.parseTerminalColorSchemeReport(reply)).toEqual(piColors.parseTerminalColorSchemeReport(reply));
    }
  });
});

describe("transcript search", () => {
  const lines = transcript(120).split("\n");
  lines.push("中文 搜索 the  spaced\tout", "the", "", "  the   end  ", "ÉCOLE école", "a.b*c(d)");
  const queries = ["the", "THE", " the  end ", "the end", "中文 搜", "école", "a.b*c(d)", "", "  ", "zzz", "e", "docs and", "école a.b", "out the"];
  it("finds the same matches", () => {
    for (const query of queries)
      expect(ownSearch.findAltScreenSearchMatches(lines, query), query).toEqual(
        piSearch.findAltScreenSearchMatches(lines, query),
      );
  });
  it("keeps the index across unchanged lines", () => {
    const pi = new piSearch.AltScreenSearchIndex();
    const own = new ownSearch.AltScreenSearchIndex();
    for (const [source, query] of [
      [lines, "the"], [lines, "the"], [lines, "docs"], [[...lines, "the"], "docs"], [lines.slice(1), "docs"],
    ] as const)
      expect(own.search(source, query)).toEqual(pi.search(source, query));
  });
  it("renders the search box the same", () => {
    for (const width of [1, 2, 10, 20, 32, 50])
      for (const [index, count] of [[-1, 0], [0, 3], [41, 120]] as const) {
        const pi = new piSearch.AltScreenSearchComponent(() => {}, (t: string, h: boolean) => (h ? `[${t}]` : t));
        const own = new ownSearch.AltScreenSearchComponent(() => {}, (t: string, h: boolean) => (h ? `[${t}]` : t));
        for (const box of [pi, own]) {
          box.focused = true;
          box.handleInput("q");
          box.setResult(index, count);
          box.setHoveredNavigationDirection(1);
        }
        expect(own.render(width), `${width}`).toEqual(pi.render(width));
        for (let column = 0; column < width; column++)
          expect(own.getNavigationDirectionAt(2, column)).toBe(pi.getNavigationDirectionAt(2, column));
      }
  });
});
