// Ogma's own text width, truncation, slicing and fuzzy filtering against
// pi-tui 1.5.2's, on a shared corpus: CJK, emoji sequences, combining and
// spacing marks, Thai/Lao, fullwidth forms, tabs, SGR styling, OSC 8 links,
// cursor markers and control characters, plus seeded random mixtures.
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { PI_TUI, piTui, recorded } from "./helpers/pi-tui-recording.ts";
import { execFileSync } from "node:child_process";
const pi = await piTui("dist/utils.js");
const { fuzzyFilter: piFuzzyFilter } = await piTui("dist/fuzzy.js");
import * as own from "../packages/tui/src/text/width.ts";
import { fuzzyFilter } from "../packages/tui/src/text/fuzzy.ts";
import { eastAsianWidth } from "../packages/tui/src/text/east-asian-width.ts";
import { FRAGMENTS, corpus } from "./helpers/text-corpus.ts";

describe("text width and layout", () => {
  it("matches the East Asian width table pi-tui uses", () => {
    // get-east-asian-width 1.6.0 (pi-tui's dependency) as runs of equal width.
    const runs = recorded(() => {
      const piRequire = createRequire(
        createRequire(import.meta.url).resolve(`${PI_TUI}/package.json`),
      );
      const upstream = piRequire("get-east-asian-width").eastAsianWidth as (
        cp: number,
      ) => number;
      const found: [number, number][] = [];
      for (let cp = 0; cp <= 0x10ffff; cp++)
        if (found.at(-1)?.[1] !== upstream(cp)) found.push([cp, upstream(cp)]);
      return found;
    });
    for (const [index, [start, width]] of runs.entries()) {
      const end = runs[index + 1]?.[0] ?? 0x110000;
      for (let cp = start; cp < end; cp++)
        if (eastAsianWidth(cp) !== width)
          expect([cp, eastAsianWidth(cp)]).toEqual([cp, width]);
    }
  });

  it("measures every string the same", { timeout: 60_000 }, () => {
    for (const text of corpus)
      expect([text, own.visibleWidth(text)]).toEqual([
        text,
        pi.visibleWidth(text),
      ]);
  });

  it("truncates every string the same", { timeout: 60_000 }, () => {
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

  it("slices every string the same", { timeout: 60_000 }, () => {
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
  // The repository's files when pi-tui was recorded.
  const files = recorded(() =>
    execFileSync("git", ["ls-files"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean),
  );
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
