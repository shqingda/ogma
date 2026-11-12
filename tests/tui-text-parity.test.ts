// Ogma's own text width, truncation, slicing and fuzzy filtering against
// pi-tui 1.5.2's, on a shared corpus: CJK, emoji sequences, combining and
// spacing marks, Thai/Lao, fullwidth forms, tabs, SGR styling, OSC 8 links,
// cursor markers and control characters, plus seeded random mixtures.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as pi from "@earendil-works/pi-tui/dist/utils.js";
import { fuzzyFilter as piFuzzyFilter } from "@earendil-works/pi-tui/dist/fuzzy.js";
import * as own from "../packages/tui/src/text/width.ts";
import { fuzzyFilter } from "../packages/tui/src/text/fuzzy.ts";
import { eastAsianWidth } from "../packages/tui/src/text/east-asian-width.ts";

const FRAGMENTS = [
  "hello",
  " ",
  "a",
  "path/to/file.ts",
  "中文",
  "汉字测试",
  "日本語",
  "カタカナ",
  "한국어",
  "ｆｕｌｌ",
  "ｶﾀｶﾅ",
  "😀",
  "👍🏽",
  "👨‍👩‍👧‍👦",
  "🇨🇦",
  "🇯",
  "1️⃣",
  "❤️",
  "☺",
  "⌚",
  "é",
  "́",
  "क्षि",
  "ไทย",
  "ำ",
  "ລາວ",
  "각",
  "​",
  "‍",
  "️",
  "\t",
  "\x07",
  "\x7f",
  "\ud800",
  "\x1b[31m",
  "\x1b[1;38;5;240m",
  "\x1b[0m",
  "\x1b[2K",
  "\x1b]8;;https://example.com\x07",
  "\x1b]8;;\x07",
  "\x1b]8;id=1;https://example.com/x\x1b\\",
  "\x1b]8;;\x1b\\",
  "\x1b_pi:c\x07",
  "\x1b[",
  "\x1b",
  "…",
  "—",
  "，",
];

/** A seeded generator, so a failure names a reproducible case. */
function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

const next = random(42);
const corpus = [
  "",
  ...FRAGMENTS,
  ...Array.from({ length: 1500 }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 8) },
      () => FRAGMENTS[Math.floor(next() * FRAGMENTS.length)],
    ).join(""),
  ),
];

describe("text width and layout", () => {
  it("matches the East Asian width table pi-tui uses", async () => {
    const { createRequire } = await import("node:module");
    const require = createRequire(
      createRequire(import.meta.url).resolve(
        "@earendil-works/pi-tui/package.json",
      ),
    );
    const upstream = (await import(require.resolve("get-east-asian-width")))
      .eastAsianWidth as (cp: number) => number;
    for (let cp = 0; cp <= 0x10ffff; cp++)
      if (eastAsianWidth(cp) !== upstream(cp))
        expect([cp, eastAsianWidth(cp)]).toEqual([cp, upstream(cp)]);
  });

  it("measures every string the same", () => {
    for (const text of corpus)
      expect([text, own.visibleWidth(text)]).toEqual([
        text,
        pi.visibleWidth(text),
      ]);
  });

  it("truncates every string the same", () => {
    for (const text of corpus)
      for (const ellipsis of ["...", "…", "", "\x1b[2m…\x1b[0m", "😀😀"])
        for (let width = -1; width <= 14; width++)
          for (const pad of [false, true])
            expect([
              text,
              ellipsis,
              width,
              pad,
              own.truncateToWidth(text, width, ellipsis, pad),
            ]).toEqual([
              text,
              ellipsis,
              width,
              pad,
              pi.truncateToWidth(text, width, ellipsis, pad),
            ]);
  });

  it("slices every string the same", () => {
    for (const text of corpus)
      for (let start = 0; start <= 8; start += 2)
        for (const length of [0, 1, 3, 6, 40])
          for (const strict of [false, true])
            expect([
              text,
              start,
              length,
              strict,
              own.sliceByColumn(text, start, length, strict),
            ]).toEqual([
              text,
              start,
              length,
              strict,
              pi.sliceByColumn(text, start, length, strict),
            ]);
  });

  it("classifies characters and boundaries the same", () => {
    for (const char of [..."a 中，,.!\t　/-_é😀", ...FRAGMENTS]) {
      expect(own.isWhitespaceChar(char)).toBe(pi.isWhitespaceChar(char));
      for (const name of [
        "cjkBreakRegex",
        "autocompleteSeparatorRegex",
        "autocompleteBoundaryRegex",
        "PUNCTUATION_REGEX",
      ] as const)
        expect([name, char, own[name].test(char)]).toEqual([
          name,
          char,
          pi[name].test(char),
        ]);
    }
  });
});

describe("fuzzy filtering", () => {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const models = [
    "openrouter openrouter/anthropic/claude-opus-4.1",
    "openai/gpt-5.5",
    "xai/grok-4.3",
    "deepseek/deepseek-v4",
    "google/gemini-3-flash-preview",
    "anthropic/claude-sonnet-4-6",
    "Zhipu AI/glm-5.2",
    "智谱 GLM",
  ];

  it("ranks the same items in the same order", () => {
    const queries = [
      "",
      "  ",
      "tui",
      "test parity",
      "pkg/tui/src",
      "opus",
      "gpt5",
      "5gpt",
      "v4",
      "Claude",
      "glm 智谱",
      "md",
      "zzzz",
      "a b c",
      "readme",
    ];
    for (const items of [files, models])
      for (const query of queries)
        expect([query, fuzzyFilter(items, query, (s) => s)]).toEqual([
          query,
          piFuzzyFilter(items, query, (s: string) => s),
        ]);
  });
});
