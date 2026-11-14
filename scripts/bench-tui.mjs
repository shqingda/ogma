// Run with: node --import tsx scripts/bench-tui.mjs [--check]
//
// Ogma's own terminal text modules against pi-tui 1.5.2's, on the same
// inputs: width, truncation and column slices of ASCII, CJK, emoji and
// ANSI-styled lines, fuzzy filtering of 20,000 paths, word wrapping and
// compositing of styled text, rendering the simple components, matching key
// bindings, parsing key sequences (legacy, modifyOtherKeys, Kitty), splitting
// terminal input into keys, completing commands and paths, and rendering Markdown (long
// documents, code, tables, math, and streaming appends), and encoding,
// placing, cropping and measuring terminal images, and the alternate
// screen's frames: full redraws, one changed row, scrolling 10,000 lines of
// history, a drag selection and transcript search. Each sample runs a
// whole batch; the two implementations alternate so drift in the machine's
// state hits both alike. With --check, Ogma's p50 and p95 must not be slower
// than pi-tui's beyond measurement noise (D in TODO.md); a failing workload
// is measured again before it counts.
import * as pi from "@earendil-works/pi-tui/dist/utils.js";
import { fuzzyFilter as piFuzzyFilter } from "@earendil-works/pi-tui/dist/fuzzy.js";
import { compositeTuiLine as piComposite } from "@earendil-works/pi-tui/dist/tui.js";
import { Text as PiText } from "@earendil-works/pi-tui/dist/components/text.js";
import { HStack as PiHStack } from "@earendil-works/pi-tui/dist/components/h-stack.js";
import { VStack as PiVStack } from "@earendil-works/pi-tui/dist/components/v-stack.js";
import { SelectList as PiSelectList } from "@earendil-works/pi-tui/dist/components/select-list.js";
import { Input as PiInput } from "@earendil-works/pi-tui/dist/components/input.js";
import * as piKeys from "@earendil-works/pi-tui/dist/keybindings.js";
import { CombinedAutocompleteProvider as PiProvider } from "@earendil-works/pi-tui/dist/autocomplete.js";
import { Markdown as PiMarkdown } from "@earendil-works/pi-tui/dist/components/markdown.js";
import { StdinBuffer as PiStdinBuffer } from "@earendil-works/pi-tui/dist/stdin-buffer.js";
import { TuiAltScreen as PiTuiAltScreen } from "@earendil-works/pi-tui/dist/tui-alt-screen.js";
import { ScrollView as PiScrollView } from "@earendil-works/pi-tui/dist/components/scroll-view.js";
import { TuiAltScreen } from "../packages/tui/src/render/alt-screen.ts";
import { ScrollView } from "../packages/tui/src/components/scroll-view.ts";
import { StdinBuffer } from "../packages/tui/src/terminal/stdin-buffer.ts";
import * as piKeyParsing from "@earendil-works/pi-tui/dist/keys.js";
import * as ownKeyParsing from "../packages/tui/src/input/keys.ts";
import * as piImage from "@earendil-works/pi-tui/dist/terminal-image.js";
import { Markdown } from "../packages/tui/src/text/markdown.ts";
import * as ownImage from "../packages/tui/src/terminal/image.ts";
import { markdownTheme } from "../packages/tui/src/theme.ts";
import * as own from "../packages/tui/src/text/width.ts";
import * as ownAnsi from "../packages/tui/src/text/ansi.ts";
import { fuzzyFilter } from "../packages/tui/src/text/fuzzy.ts";
import {
  HStack,
  Input,
  SelectList,
  Text,
  VStack,
} from "../packages/tui/src/kernel.ts";
import * as ownKeys from "../packages/tui/src/input/keybindings.ts";
import { CombinedAutocompleteProvider } from "../packages/tui/src/input/autocomplete.ts";
import {
  environment,
  isMain,
  percentile,
  saveReport,
} from "./bench-support.mjs";

/** Ogma may be this much slower than pi-tui before --check fails (noise). */
const TOLERANCE = { p50: 1.1, p95: 1.25 };

/** Distinct lines, more than the width caches hold, so no run is all cache hits. */
function lines(kind, count = 2000) {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i);
    switch (kind) {
      case "ascii":
        return `${n} const value = compute(input, options); // a typical source line of code`;
      case "cjk":
        return `${n} 这是一个包含中文、日本語とカタカナ、한국어 的较长的行，用来测量宽度。`;
      case "emoji":
        return `${n} done ✅ 👍🏽 family 👨‍👩‍👧‍👦 flag 🇨🇦 keycap 1️⃣ heart ❤️ end`;
      case "ansi":
        return `\x1b[1;38;5;${i % 256}m${n} bold\x1b[0m \x1b[2mdim text\x1b[0m \x1b]8;;https://example.com/${n}\x07link\x1b]8;;\x07 \x1b[31m中文\x1b[0m tail`;
    }
  });
}

function paths(count = 20000) {
  const dirs = ["packages", "tests", "scripts", "docs", "src", "lib", "vendor"];
  const names = ["index", "model-picker", "kernel", "width", "fuzzy", "theme"];
  return Array.from(
    { length: count },
    (_, i) =>
      `${dirs[i % 7]}/${dirs[(i * 3) % 7]}/${names[i % 6]}-${i}.${i % 2 ? "ts" : "md"}`,
  );
}

function workloads() {
  const list = [];
  for (const kind of ["ascii", "cjk", "emoji", "ansi"]) {
    const input = lines(kind);
    list.push(
      {
        name: `width/${kind}`,
        pi: () => input.forEach((l) => pi.visibleWidth(l)),
        ogma: () => input.forEach((l) => own.visibleWidth(l)),
      },
      {
        name: `truncate/${kind}`,
        pi: () => input.forEach((l) => pi.truncateToWidth(l, 40, "…", true)),
        ogma: () => input.forEach((l) => own.truncateToWidth(l, 40, "…", true)),
      },
      {
        name: `slice/${kind}`,
        pi: () => input.forEach((l) => pi.sliceByColumn(l, 10, 30, true)),
        ogma: () => input.forEach((l) => own.sliceByColumn(l, 10, 30, true)),
      },
    );
  }
  const files = paths();
  for (const query of ["kernel", "pkg/src width", "md"])
    list.push({
      name: `fuzzy/${query.replace(/\s+/g, "+")}`,
      pi: () => piFuzzyFilter(files, query, (s) => s),
      ogma: () => fuzzyFilter(files, query, (s) => s),
    });
  list.push(...componentWorkloads());
  list.push(...renderWorkloads());
  return list;
}

/** Paragraphs to wrap: prose, CJK and styled text, joined into long lines. */
function paragraphs(kind) {
  return Array.from({ length: 200 }, (_, i) =>
    lines(kind, 6)
      .map((line) => `${line} ${i}`)
      .join(kind === "ansi" ? " \x1b[4munder line\x1b[24m " : " "),
  );
}

function componentWorkloads() {
  const list = [];
  for (const kind of ["ascii", "cjk", "ansi"]) {
    const input = paragraphs(kind);
    list.push({
      name: `wrap/${kind}`,
      pi: () => input.forEach((p) => pi.wrapTextWithAnsi(p, 60)),
      ogma: () => input.forEach((p) => ownAnsi.wrapTextWithAnsi(p, 60)),
    });
  }
  const bases = lines("ansi", 500);
  const overlays = lines("cjk", 500);
  list.push({
    name: "composite",
    pi: () => bases.forEach((b, i) => piComposite(b, overlays[i], 20, 30, 80)),
    ogma: () =>
      bases.forEach((b, i) => ownAnsi.compositeTuiLine(b, overlays[i], 20, 30, 80)),
  });
  const text = paragraphs("ansi").slice(0, 20).join("\n");
  const bg = (t) => `\x1b[44m${t}\x1b[49m`;
  list.push({
    name: "text/render",
    pi: () => new PiText(text, 1, 1, bg).render(100),
    ogma: () => new Text(text, 1, 1, bg).render(100),
  });
  const stack = (T, H, V) =>
    new V(
      Array.from({ length: 30 }, (_, i) =>
        new H(
          [
            { component: new T(`row ${i} 名前`, 0, 0), basis: 12 },
            { component: new T(lines("ansi", 1)[0], 0, 0), grow: 1 },
            { component: new T(`${i}`, 0, 0), basis: 4 },
          ],
          { gap: 1 },
        ),
      ),
    );
  list.push({
    name: "stack/render",
    pi: () => stack(PiText, PiHStack, PiVStack).render(100),
    ogma: () => stack(Text, HStack, VStack).render(100),
  });
  const items = Array.from({ length: 500 }, (_, i) => ({
    value: `model-${i}`,
    label: `provider/model-${i} 模型`,
    description: `context ${i}k, reasoning`,
  }));
  const theme = {
    selectedPrefix: (t) => t,
    selectedText: (t) => `\x1b[7m${t}\x1b[27m`,
    description: (t) => `\x1b[2m${t}\x1b[22m`,
    scrollInfo: (t) => t,
    noMatch: (t) => t,
  };
  const select = (L) => () => {
    const list = new L(items, 12, theme);
    for (let i = 0; i < 40; i++) {
      list.handleInput("\x1b[B");
      list.render(100);
    }
  };
  list.push({
    name: "select/navigate",
    pi: select(PiSelectList),
    ogma: select(SelectList),
  });
  const keys = [..."search 模型 and type a fairly long query that scrolls"];
  const type = (I) => () => {
    for (let round = 0; round < 10; round++) typeOnce(I);
  };
  const typeOnce = (I) => {
    const input = new I({ prompt: "> " });
    input.focused = true;
    for (const key of keys) {
      input.handleInput(key);
      input.render(40);
    }
    for (let i = 0; i < 20; i++) {
      input.handleInput("\x1b[D");
      input.render(40);
    }
    for (let i = 0; i < 10; i++) {
      input.handleInput("\x7f");
      input.render(40);
    }
  };
  list.push({ name: "input/type", pi: type(PiInput), ogma: type(Input) });
  return list.concat(inputWorkloads(), markdownWorkloads(), imageWorkloads());
}

function markdownWorkloads() {
  const section = (i) =>
    `## Section ${i}\n\nSome **bold** and *italic* prose with \`code\`, a [link](https://example.com/${i}) ` +
    `and 中文**强调**内容，还有 $x^2 + y_${i}$。\n\n- item one\n- item two with more words\n  1. nested\n\n` +
    "```ts\n" +
    `const value${i} = compute(input, options);\nreturn value${i};\n` +
    "```\n\n" +
    `| key | value | notes |\n|---|---|---|\n| a${i} | ${i} | a longer cell that has to wrap at narrow widths |\n| b | 中文 | x |\n\n` +
    `> quoted ${i}\n\n$$\n\\sum_{k=1}^{${i}} k = \\frac{n(n+1)}{2}\n$$\n`;
  const doc = Array.from({ length: 40 }, (_, i) => section(i)).join("\n");
  const render = (M) => () => {
    new M(doc, 1, 1, markdownTheme).render(100);
    new M(doc, 1, 1, markdownTheme).render(60);
  };
  // A streamed reply: the text grows by a chunk and renders each time.
  const chunks = [];
  for (let i = 80; i < 6000; i += 80) chunks.push(doc.slice(0, i));
  const stream = (M) => () => {
    const markdown = new M("", 1, 0, markdownTheme);
    for (const text of chunks) {
      markdown.setText(text);
      markdown.render(100);
    }
  };
  // A resize re-wraps every block of a long transcript message.
  const resize = (M) => {
    const markdown = new M(doc, 1, 1, markdownTheme);
    let width = 80;
    return () => markdown.render((width = width === 80 ? 81 : 80));
  };
  return [
    { name: "markdown/render", pi: render(PiMarkdown), ogma: render(Markdown) },
    { name: "markdown/stream", pi: stream(PiMarkdown), ogma: stream(Markdown) },
    { name: "markdown/resize", pi: resize(PiMarkdown), ogma: resize(Markdown) },
  ];
}

function imageWorkloads() {
  // A 200 KB PNG: Kitty sends it in 4 KB chunks; headers give its size.
  const bytes = Buffer.alloc(150_000, 0x5a);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(1600, 16);
  bytes.writeUInt32BE(1200, 20);
  const png = bytes.toString("base64");
  const gif = Buffer.concat([Buffer.from("GIF89a"), bytes.subarray(6)]).toString("base64");
  const dims = { widthPx: 1600, heightPx: 1200 };
  // Each side keeps its own image capabilities.
  for (const m of [piImage, ownImage]) m.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
  const encode = (m) => () => {
    for (let i = 0; i < 10; i++) {
      const { sequence } = m.renderImage(png, dims, { maxWidthCells: 80 + i, maxHeightCells: 30, imageId: 7000 + i, moveCursor: false });
      // Read the middle, as writing it out would: a concatenated string is flattened.
      sequence.charCodeAt(sequence.length >> 1);
    }
  };
  const sample = piImage.renderImage(png, dims, { maxWidthCells: 80, maxHeightCells: 30, imageId: 6999 });
  ownImage.registerKittyImageMetadata({ imageId: 6999, columns: sample.columns, rows: sample.rows, ...dims });
  const line = `  ${sample.sequence}  `;
  // What each frame asks of an image line while it scrolls through the viewport.
  const frame = (m) => () => {
    for (let hidden = 0; hidden < sample.rows; hidden++) {
      m.isImageLine(line);
      m.getKittyImagePlacementRows(line);
      m.cropKittyImageLine(line, hidden, 20);
    }
    m.getKittyImagePlacement(line);
  };
  const measure = (m) => () => {
    for (let i = 0; i < 20; i++) {
      m.getImageDimensions(png, "image/png");
      m.getImageDimensions(gif, "image/gif");
      m.calculateImageCellSize(dims, 40 + i, 20, { widthPx: 9, heightPx: 18 }, true);
    }
  };
  return [
    { name: "image/encode", pi: encode(piImage), ogma: encode(ownImage) },
    { name: "image/frame", pi: frame(piImage), ogma: frame(ownImage) },
    { name: "image/measure", pi: measure(piImage), ogma: measure(ownImage) },
  ];
}

/** A terminal that keeps nothing: the frames are measured, not stored. */
function nullTerminal(columns, rows) {
  return {
    columns,
    rows,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    kittyProtocolActive: true,
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
}

/**
 * The alternate screen at 120 × 40 over 10,000 lines of styled history
 * (with prompts and links) and a status line that changes every frame.
 * Each side gets its own screen and components, built once.
 */
function renderWorkloads() {
  const history = lines("ansi", 10000).map((line, i) =>
    i % 50 === 0 ? `\x1b]133;A\x07> prompt ${i}` : i % 7 === 0 ? `see \x1b]8;;https://example.com/${i}\x07docs\x1b]8;;\x07 ${line}` : line,
  );
  const make = (Screen, T, V, S) => {
    const terminal = nullTerminal(120, 40);
    const tui = new Screen(terminal, true);
    let status = 0;
    const statusLine = { render: () => [`status ${status} ${"·".repeat(status % 40)}`], invalidate() {} };
    const transcript = new S(new T(history.join("\n"), 0, 0), { follow: "end", primary: true, scrollbar: "auto" });
    tui.setLayoutRoot(new V([{ component: transcript, grow: 1, basis: 0 }, statusLine]));
    tui.start();
    tui.renderNow();
    return {
      tui,
      tick: () => {
        status++;
      },
      input: (data) => terminal.onInput?.(data),
      terminal,
    };
  };
  // start() hands the screen its input callback: keep it for mouse input.
  const withInput = (Screen) =>
    class extends Screen {
      constructor(terminal, cursor) {
        const start = terminal.start;
        terminal.start = (onInput, onResize) => {
          terminal.onInput = onInput;
          start(onInput, onResize);
        };
        super(terminal, cursor);
      }
    };
  const sides = {
    pi: make(withInput(PiTuiAltScreen), PiText, PiVStack, PiScrollView),
    ogma: make(withInput(TuiAltScreen), Text, VStack, ScrollView),
  };
  const per = (body) => ({ pi: () => body(sides.pi), ogma: () => body(sides.ogma) });
  const sgr = (button, x, y, release = false) => `\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`;
  return [
    { name: "render/full", ...per(({ tui }) => { for (let i = 0; i < 5; i++) tui.renderNow(true); }) },
    { name: "render/diff", ...per(({ tui, tick }) => { for (let i = 0; i < 40; i++) { tick(); tui.renderNow(); } }) },
    {
      name: "render/scroll",
      ...per(({ tui }) => {
        for (let i = 0; i < 20; i++) {
          tui.scrollBy(-37);
          tui.renderNow();
        }
        tui.scrollToBottom();
        tui.renderNow();
      }),
    },
    {
      name: "render/select",
      ...per(({ tui, input }) => {
        input(sgr(0, 3, 5));
        for (let y = 6; y < 30; y++) {
          input(sgr(32, 40, y));
          tui.renderNow();
        }
        input(sgr(0, 40, 30, true));
        tui.resetTextSelection();
        tui.renderNow();
      }),
    },
    {
      name: "render/search",
      ...per(({ tui, input }) => {
        input("\x1b[102;6u");
        for (const key of ["d", "o", "c", "s", "\r", "\r", "\x7f", "\x7f"]) {
          input(key);
          tui.renderNow();
        }
        input("\x1b");
        tui.renderNow();
      }),
    },
  ];
}

function inputWorkloads() {
  // Every binding against a mix of keystrokes, as the editor checks them.
  const data = [
    ..."abc 中", "\r", "\x7f", "\x1b[A", "\x1b[1;5D", "\x17", "\x1b[97u",
    "\x1b[13;2u", "\x1b[99;5:3u", "\x1b[1089::99;5u", "\x1b[27;5;13~", "\x1b[3~",
  ];
  const ids = Object.keys(piKeys.TUI_KEYBINDINGS);
  const config = { "tui.editor.undo": ["ctrl+-", "ctrl+z"] };
  const piManager = new piKeys.KeybindingsManager(piKeys.TUI_KEYBINDINGS, config);
  const ownManager = new ownKeys.KeybindingsManager(ownKeys.TUI_KEYBINDINGS, config);
  const match = (manager) => () => {
    for (let round = 0; round < 20; round++)
      for (const key of data) for (const id of ids) manager.matches(key, id);
  };
  const commands = Array.from({ length: 300 }, (_, i) => ({
    name: i % 3 ? `command-${i}` : `skill:skill-${i}`,
    description: `does thing ${i}`,
    ...(i % 5 ? {} : { argumentHint: "<arg>" }),
  }));
  const signal = new AbortController().signal;
  // The work is synchronous: neither awaits before suggesting command names
  // or directory entries.
  const complete = (provider) => () => {
    for (let round = 0; round < 10; round++) suggest(provider);
  };
  const suggest = (provider) => {
    for (const text of ["/", "/c", "/com 1", "/sk", "/skill-1", "/zz"])
      provider.getSuggestions([text], 0, text.length, { signal });
    for (const text of ["packages/", "packages/t", "scripts/bench", "./", "x src/"])
      provider.getSuggestions([text], 0, text.length, { signal, force: true });
  };
  const apply = (provider) => () => {
    for (let i = 0; i < 20000; i++)
      provider.applyCompletion(
        [`see @"src dir/fi" and more ${i}`],
        0,
        16,
        { value: '@"src dir/file.ts"', label: "file.ts" },
        '@"src dir/fi',
      );
  };
  const cwd = process.cwd();
  const piProvider = new PiProvider(commands, cwd);
  const ownProvider = new CombinedAutocompleteProvider(commands, cwd);
  // Naming and decoding each keystroke, and the release check a large paste gets.
  const paste = `\x1b[200~${"line of pasted text 90:62:3F:A5 中文\n".repeat(3000)}\x1b[201~`;
  const parse = (keys) => () => {
    for (let round = 0; round < 200; round++)
      for (const key of data) {
        keys.parseKey(key);
        keys.decodePrintableKey(key);
        keys.isKeyRelease(key);
      }
    keys.isKeyRelease(paste);
    keys.isKeyRepeat(paste);
  };
  // Raw input split into keys: a burst of typing and keys, unbracketed text
  // (a terminal without bracketed paste), mouse motion and a large paste.
  const burst = `${"hello 世界 ".repeat(200)}${"\x1b[A\x1b[97;5u\x1b[<35;10;5M".repeat(200)}`;
  const unbracketed = "plain pasted line of text\n".repeat(400);
  const split = (Split) => () => {
    const buffer = new Split();
    buffer.on("data", () => {});
    buffer.on("paste", () => {});
    buffer.process(burst);
    buffer.process(unbracketed);
    buffer.process(paste);
    buffer.destroy();
  };
  return [
    { name: "input/split", pi: split(PiStdinBuffer), ogma: split(StdinBuffer) },
    { name: "keys/parse", pi: parse(piKeyParsing), ogma: parse(ownKeyParsing) },
    { name: "keys/match", pi: match(piManager), ogma: match(ownManager) },
    { name: "complete/suggest", pi: complete(piProvider), ogma: complete(ownProvider) },
    { name: "complete/apply", pi: apply(piProvider), ogma: apply(ownProvider) },
  ];
}

export function runTuiBench({ samples = 30, warmup = 5, only } = {}) {
  const results = {};
  for (const workload of workloads()) {
    if (only && !only.has(workload.name)) continue;
    const times = { pi: [], ogma: [] };
    for (let i = 0; i < warmup + samples; i++)
      for (const name of i % 2 ? ["pi", "ogma"] : ["ogma", "pi"]) {
        const start = performance.now();
        workload[name]();
        if (i >= warmup) times[name].push(performance.now() - start);
      }
    results[workload.name] = Object.fromEntries(
      Object.entries(times).map(([name, list]) => [
        name,
        {
          p50: round(percentile(list, 0.5)),
          p95: round(percentile(list, 0.95)),
        },
      ]),
    );
  }
  return results;
}

const round = (value) => Math.round(value * 1000) / 1000;

export function evaluate(results) {
  const failures = [];
  for (const [workload, { pi, ogma }] of Object.entries(results))
    for (const stat of ["p50", "p95"])
      if (ogma[stat] > pi[stat] * TOLERANCE[stat])
        failures.push({
          workload,
          message: `${workload} ${stat}: ogma ${ogma[stat]} ms > pi-tui ${pi[stat]} ms × ${TOLERANCE[stat]}`,
        });
  return failures;
}

/**
 * Measures again the workloads that failed, up to twice: a garbage
 * collection or a JIT tier change in one run can flip a batch's timing for
 * either side, while a real regression fails every time.
 */
function confirm(results) {
  let failures = evaluate(results);
  for (let attempt = 0; attempt < 2 && failures.length; attempt++) {
    const again = runTuiBench({
      only: new Set(failures.map((failure) => failure.workload)),
    });
    Object.assign(results, again);
    failures = evaluate(results);
  }
  return failures;
}

if (isMain(import.meta.url)) {
  const check = process.argv.includes("--check");
  const results = runTuiBench();
  const failures = confirm(results);
  console.log(
    "ms per batch          pi-tui p50/p95      ogma p50/p95       speed-up (p50)",
  );
  for (const [workload, { pi, ogma }] of Object.entries(results))
    console.log(
      `${workload.padEnd(21)} ${`${pi.p50} / ${pi.p95}`.padEnd(19)} ${`${ogma.p50} / ${ogma.p95}`.padEnd(18)} ${(pi.p50 / ogma.p50).toFixed(2)}×`,
    );
  await saveReport(
    process.env.OGMA_TUI_BENCH_OUTPUT ?? "artifacts/benchmark-tui.json",
    { environment: environment(), results },
  );
  for (const failure of failures) console.error(`FAIL ${failure.message}`);
  if (check && failures.length) process.exit(1);
}
