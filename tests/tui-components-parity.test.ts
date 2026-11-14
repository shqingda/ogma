// Ogma's own styled-text wrapping, compositing and simple components against
// pi-tui 1.5.2's: the same inputs must give the same lines and state.
import { describe, expect, it } from "vitest";
import { piTui, recorded } from "./helpers/pi-tui-recording.ts";
const pi = await piTui("dist/utils.js");
const { compositeTuiLine: piComposite } = await piTui("dist/tui.js");
const { Text: PiText } = await piTui("dist/components/text.js");
const { VStack: PiVStack } = await piTui("dist/components/v-stack.js");
const { HStack: PiHStack } = await piTui("dist/components/h-stack.js");
const { ScrollView: PiScrollView } = await piTui("dist/components/scroll-view.js");
const { SelectList: PiSelectList } = await piTui("dist/components/select-list.js");
const { Input: PiInput } = await piTui("dist/components/input.js");
const { getLayoutNode } = await piTui("dist/layout-node.js");
import { getLayoutNode as ownLayoutNode } from "../packages/tui/src/render/layout.ts";
import * as own from "../packages/tui/src/text/ansi.ts";
import { Text } from "../packages/tui/src/components/text.ts";
import { HStack, VStack } from "../packages/tui/src/components/stack.ts";
import { ScrollView } from "../packages/tui/src/components/scroll-view.ts";
import { SelectList } from "../packages/tui/src/components/select-list.ts";
import { Input } from "../packages/tui/src/components/input.ts";
import { corpus, random } from "./helpers/text-corpus.ts";

const next = random(7);
const pick = () => corpus[Math.floor(next() * corpus.length)]!;
/** Multi-word, multi-line texts built from the corpus. */
const texts = [
  "",
  "   ",
  "a\nb\r\nc\rd",
  "\x1b[4munderlined words that wrap across lines\x1b[24m done",
  "\x1b[9;41mstruck on red\x1b[0m \x1b]8;;https://x.y\x07a link that wraps\x1b]8;;\x07",
  "averyveryverylongwordwithoutanybreaksatall and more",
  "\x1b[1mbold\x1b[22m \x1b[38;2;1;2;3mrgb\x1b[39m \x1b[48;5;240mbg\nnext line\x1b[0m",
  ...Array.from({ length: 400 }, () =>
    Array.from({ length: 2 + Math.floor(next() * 6) }, pick).join(
      next() < 0.2 ? "\n" : " ",
    ),
  ),
];
const bg = (text: string) => `\x1b[44m${text}\x1b[49m`;

describe("styled text", () => {
  it("wraps every text the same", () => {
    for (const text of [...corpus, ...texts])
      for (const width of [1, 2, 3, 5, 8, 13, 21, 40])
        expect([text, width, own.wrapTextWithAnsi(text, width)]).toEqual([
          text,
          width,
          pi.wrapTextWithAnsi(text, width),
        ]);
  });

  it("fills backgrounds the same", () => {
    for (const text of corpus)
      for (const width of [0, 5, 20])
        expect(own.applyBackgroundToLine(text, width, bg)).toBe(
          pi.applyBackgroundToLine(text, width, bg),
        );
  });

  it("composites lines the same", () => {
    for (let i = 0; i < 3000; i++) {
      const base = pick();
      const overlay = pick();
      const total = 1 + Math.floor(next() * 24);
      const start = Math.floor(next() * total);
      const width = Math.floor(next() * (total - start + 2));
      expect([
        base,
        overlay,
        start,
        width,
        total,
        own.compositeTuiLine(base, overlay, start, width, total),
      ]).toEqual([
        base,
        overlay,
        start,
        width,
        total,
        piComposite(base, overlay, start, width, total),
      ]);
    }
    for (const image of ["\x1b_Gf=100;AAAA\x1b\\", "x\x1b]1337;File=:AA\x07"])
      expect(own.compositeTuiLine(image, "over", 0, 4, 10)).toBe(image);
  });

  it("extracts segments the same", () => {
    for (let i = 0; i < 2000; i++) {
      const line = pick();
      const beforeEnd = Math.floor(next() * 12);
      const afterStart = beforeEnd + Math.floor(next() * 4);
      const afterLen = Math.floor(next() * 10) - 1;
      const strict = next() < 0.5;
      expect(
        own.extractSegments(line, beforeEnd, afterStart, afterLen, strict),
      ).toEqual(pi.extractSegments(line, beforeEnd, afterStart, afterLen, strict));
    }
  });
});

describe("components", () => {
  it("renders Text the same", () => {
    for (const text of texts.slice(0, 120))
      for (const [px, py, fn] of [
        [0, 0, undefined],
        [1, 1, undefined],
        [3, 2, bg],
      ] as const)
        for (const width of [1, 4, 11, 30]) {
          const a = new Text(text, px, py, fn);
          const b = new PiText(text, px, py, fn);
          expect([text, width, a.render(width)]).toEqual([
            text,
            width,
            b.render(width),
          ]);
          a.setText(`${text}!`);
          b.setText(`${text}!`);
          a.setPaddingX(2);
          b.setPaddingX(2);
          expect(a.render(width)).toEqual(b.render(width));
        }
  });

  it("lays out stacks the same", () => {
    const build = (
      T: typeof Text | typeof PiText,
      V: typeof VStack | typeof PiVStack,
      H: typeof HStack | typeof PiHStack,
      seed: number,
    ) => {
      const r = random(seed);
      const t = () => new T(texts[7 + Math.floor(r() * 50)]!, 0, 0);
      const entry = () => ({
        component: t(),
        ...(r() < 0.4 ? { basis: Math.floor(r() * 12) } : {}),
        ...(r() < 0.4 ? { grow: Math.floor(r() * 3) } : {}),
        ...(r() < 0.3 ? { shrink: Math.floor(r() * 3) } : {}),
        ...(r() < 0.3 ? { minSize: Math.floor(r() * 5) } : {}),
        ...(r() < 0.3 ? { maxSize: 3 + Math.floor(r() * 10) } : {}),
        ...(r() < 0.2
          ? { visible: (v: { width: number }) => v.width > 20 }
          : {}),
      });
      const align = (["stretch", "start", "center", "end"] as const)[
        Math.floor(r() * 4)
      ];
      const gap = Math.floor(r() * 3);
      const row = new H([entry(), t(), entry()], { gap, align });
      return new V([t(), row, entry()], { gap });
    };
    for (let seed = 1; seed <= 150; seed++)
      for (const width of [1, 7, 24, 60]) {
        const ours = build(Text, VStack, HStack, seed);
        const theirs = build(PiText, PiVStack, PiHStack, seed);
        expect([seed, width, ours.render(width)]).toEqual([
          seed,
          width,
          theirs.render(width),
        ]);
        const node = ownLayoutNode(ours as never) as unknown as { entries: unknown[] };
        const piNode = getLayoutNode(theirs as never) as unknown as { entries: unknown[] };
        expect({ ...node, entries: node.entries.length }).toEqual({
          ...piNode,
          entries: piNode.entries.length,
        });
      }
  });

  it("scrolls the same", () => {
    const child = new Text(texts.slice(10, 40).join("\n"), 0, 0);
    for (const options of [
      {},
      { follow: "end" as const, primary: true },
      { scrollbar: "always" as const, overscroll: "contain" as const },
      { scrollbar: "auto" as const, scrollbarHideDelayMs: 0 },
    ]) {
      const a = new ScrollView(child, options);
      const b = new PiScrollView(child, options);
      const state = (v: ScrollView) => [
        v.scrollTop,
        v.isFollowingEnd,
        v.viewportHeight,
        v.scrollbar,
        v.isScrollbarVisible,
        v.isScrollbarActive,
        v.getContentWidth(30),
        v.render(30),
      ];
      const r = random(3);
      const noop = () => {};
      for (let step = 0; step < 300; step++) {
        const n = Math.floor(r() * 30) - 10;
        const op = Math.floor(r() * 7);
        for (const v of [a, b] as const) {
          if (op === 0) v.updateLayout(Math.abs(n) * 3, Math.abs(n), noop);
          else if (op === 1) v.scrollTo(n, { disableFollow: n % 2 === 0 });
          else if (op === 2) v.scrollBy(n);
          else if (op === 3) v.scrollToStart();
          else if (op === 4) v.scrollToEnd();
          else if (op === 5) v.setScrollbarActive(n > 0);
          else v.setScrollbar((["hidden", "auto", "always"] as const)[Math.abs(n) % 3]!);
        }
        expect([step, state(a)]).toEqual([step, state(b)]);
      }
      const node = ownLayoutNode(a as never) as { type: string; state: unknown };
      expect(node.type).toBe("scroll");
      expect(node.state).toBe(a);
      a.setScrollbarActive(false);
      b.setScrollbarActive(false);
      a.setScrollbar("hidden");
      b.setScrollbar("hidden");
    }
  });

  const keys = [
    "a",
    "b",
    " ",
    "中",
    "👍🏽",
    "\x7f",
    "\x1b[3~",
    "\x1b[D",
    "\x1b[C",
    "\x1b[A",
    "\x1b[B",
    "\x1b[5~",
    "\x1b[6~",
    "\x01",
    "\x05",
    "\x0b",
    "\x15",
    "\x17",
    "\x19",
    "\x1by",
    "\x1bd",
    "\x1bb",
    "\x1bf",
    "\x1f",
    "\x1b[97u",
    "\x1b[200~pasted\ttext\nline\x1b[201~x",
    "\x1b[200~split ",
    "paste\x1b[201~",
    "\r",
    "\n",
    "\x1b",
    "\x03",
  ];

  it("selects the same", () => {
    const items = Array.from({ length: 23 }, (_, i) => ({
      value: `cmd-${i}`,
      label: i % 3 ? `Label ${"中文".repeat(i % 4)} ${i}` : "",
      ...(i % 2 ? { description: `does thing ${i}\nacross lines ${"x".repeat(i)}` } : {}),
    }));
    const theme = {
      selectedPrefix: (t: string) => `>${t}`,
      selectedText: (t: string) => `\x1b[7m${t}\x1b[27m`,
      description: (t: string) => `\x1b[2m${t}\x1b[22m`,
      scrollInfo: (t: string) => `[${t}]`,
      noMatch: (t: string) => `!${t}`,
    };
    for (const layout of [
      {},
      { minPrimaryColumnWidth: 8, maxPrimaryColumnWidth: 20 },
      {
        maxPrimaryColumnWidth: 12,
        truncatePrimary: (c: { text: string; isSelected: boolean }) =>
          `${c.isSelected ? "*" : ""}${c.text}`,
      },
    ]) {
      const a = new SelectList(items, 7, theme, layout);
      const b = new PiSelectList(items, 7, theme, layout);
      const log: unknown[][] = [[], []];
      for (const [i, list] of [a, b].entries()) {
        list.onSelect = (item: { value: string }) => log[i]!.push(["select", item.value]);
        list.onCancel = () => log[i]!.push(["cancel"]);
        list.onSelectionChange = (item: { value: string }) => log[i]!.push(["change", item.value]);
      }
      const r = random(11);
      for (let step = 0; step < 300; step++) {
        const key = keys[Math.floor(r() * keys.length)]!;
        const mouse = {
          type: (["press", "click", "wheel", "move"] as const)[Math.floor(r() * 4)]!,
          button: "left" as const,
          x: 3,
          y: Math.floor(r() * 9) - 1,
          wheelDelta: r() < 0.5 ? -1 : 1,
        };
        const filter = r() < 0.05 ? (r() < 0.5 ? "cmd-1" : "zz") : undefined;
        const results = [a, b].map((list) => {
          if (filter !== undefined) list.setFilter(filter);
          if (step % 50 === 49) list.setFilter("");
          if (step % 3) list.handleInput(key);
          const m = step % 3 === 0 ? list.handleMouse(mouse as never) : undefined;
          return [m, list.getSelectedItem(), ...[30, 41, 80].map((w) => list.render(w))];
        });
        expect([step, key, results[0]]).toEqual([step, key, results[1]]);
      }
      expect(log[0]).toEqual(recorded(() => log[1]));
    }
  });

  it("edits input the same", () => {
    for (const options of [
      {},
      { prompt: "› ", placeholder: "搜索 models…", placeholderStyle: (t: string) => `\x1b[2m${t}\x1b[22m` },
    ]) {
      const a = new Input(options);
      const b = new PiInput(options);
      const log: unknown[][] = [[], []];
      for (const [i, input] of [a, b].entries()) {
        input.onSubmit = (value: string) => log[i]!.push(["submit", value]);
        input.onEscape = () => log[i]!.push(["escape"]);
      }
      const r = random(5);
      for (let step = 0; step < 1500; step++) {
        const key = keys[Math.floor(r() * keys.length)]!;
        const focused = r() < 0.7;
        const click = r() < 0.05 ? Math.floor(r() * 20) : undefined;
        const reset = r() < 0.01;
        const results = [a, b].map((input) => {
          input.focused = focused;
          if (reset) input.setValue("");
          const m =
            click === undefined
              ? undefined
              : input.handleMouse({ type: "press", button: "left", x: click, y: 0 } as never);
          input.handleInput(key);
          return [m, input.getValue(), ...[1, 3, 9, 16, 40].map((w) => input.render(w))];
        });
        expect([step, key, results[0]]).toEqual([step, key, results[1]]);
      }
      expect(log[0]).toEqual(recorded(() => log[1]));
    }
  });
});
