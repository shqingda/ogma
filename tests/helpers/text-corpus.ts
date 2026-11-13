// Strings that stress terminal text handling: CJK, emoji sequences, combining
// and spacing marks, Thai/Lao, fullwidth forms, tabs, SGR styling, OSC 8
// links, cursor markers and control characters, plus seeded random mixtures.

export const FRAGMENTS = [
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
export function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
}

const next = random(42);
export const corpus = [
  "",
  ...FRAGMENTS,
  ...Array.from({ length: 1500 }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 8) },
      () => FRAGMENTS[Math.floor(next() * FRAGMENTS.length)],
    ).join(""),
  ),
];
