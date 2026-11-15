import { afterEach, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { MessageComponent } from "../packages/tui/src/index.ts";
import { highlightCode } from "../packages/tui/src/highlight.ts";
import { accent, setColorScheme } from "../packages/tui/src/theme.ts";

afterEach(() => setColorScheme(false));

const plain = (lines: string[]) =>
  lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");

it("marks user turns in the margin, highlights fenced code, and invalidates text and width", () => {
  const previous = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  setColorScheme(true);
  const lightMark = accent("›");
  const lightKeyword = highlightCode("const", "ts");
  const message = new MessageComponent(1, "user", "**Hello** `there`");
  const first = message.render(60);
  expect(message.render(60)).toBe(first);
  expect(plain(first)).not.toContain("YOU");
  expect(plain(first)).toContain("Hello");
  // No full-width wash: a mark in the margin, then the text in its column.
  expect(first.join("\n")).not.toContain("\x1b[48;");
  expect(first.join("\n")).toContain(lightMark);
  expect(plain(first).split("\n")[1]).toMatch(/^ › Hello there/);
  expect(message.render(40)).not.toBe(first);
  message.setText("Changed");
  expect(plain(message.render(40))).toContain("Changed");
  const before = message.render(40);
  message.invalidate();
  expect(message.render(40)).not.toBe(before);

  const assistant = new MessageComponent(
    2,
    "assistant",
    "```ts\nconst n = 1;\n```",
  );
  const code = assistant.render(40).join("\n");
  expect(plain(assistant.render(40))).toContain("const n = 1;");
  expect(code).toContain(lightKeyword);
  expect(plain(assistant.render(40))).not.toContain("›");
  expect(plain(assistant.render(40)).split("\n")[2]).toMatch(
    /^ {5}const n = 1;/,
  );
  expect(plain(assistant.render(40))).not.toContain("OGMA");
  setColorScheme(false);
  expect(accent("›")).not.toBe(lightMark);
  message.invalidate();
  expect(message.render(40).join("\n")).toContain(accent("›"));
  assistant.invalidate();
  const darkKeyword = highlightCode("const", "ts");
  expect(darkKeyword).not.toBe(lightKeyword);
  expect(assistant.render(40).join("\n")).toContain(darkKeyword);
  if (previous === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = previous;
});

const blocks = [
  "## 中文 heading",
  "**Bold** and `code`, emoji 🙂.",
  "Para line one\nlazy line two",
  "- item\n- item two",
  "1. one\n2. two",
  "- loose\n\n- list",
  "  indented continuation",
  "    indented code",
  "```js\nconst a = 1;\n\nconst b = 2;\n```",
  "~~~\n```\nnot closed by backticks\n\n~~~",
  "> quote\n> more",
  ">",
  "> \n\n>",
  "| a | b |\n|---|---|\n| 1 | 2 |",
  "---",
  "Setext\n===",
  "x\nHKB1_2X",
];

it("renders every streaming prefix byte-for-byte like the final message", () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  for (let doc = 0; doc < 300; doc++) {
    const text = Array.from(
      { length: 4 + random(6) },
      () => blocks[random(blocks.length)],
    ).join(random(4) ? "\n\n" : "\n\n\n");
    const live = new MessageComponent(1, "assistant", "", true);
    for (let end = 1; end <= text.length; end += 1 + random(5)) {
      const part = text.slice(0, end);
      live.setText(part);
      const width = 40 + random(40);
      expect(live.render(width)).toEqual(
        new MessageComponent(1, "assistant", part).render(width),
      );
    }
  }
});

it("keeps the parsed prefix while only the live tail grows", async () => {
  const { stableMarkdownBoundary } =
    await import("../packages/tui/src/messages.ts");
  const head = "## Title\n\n- a\n- b\n\n";
  expect(stableMarkdownBoundary(head + "tail")).toBe(0);
  expect(stableMarkdownBoundary(head + "tail\n")).toBe(head.length);
  expect(stableMarkdownBoundary(head + "- c")).toBe(0);
  expect(stableMarkdownBoundary("```\na\n\nb")).toBe(0);
  expect(stableMarkdownBoundary("a\n\nb\n\n[x]: http://e")).toBe(0);
  expect(stableMarkdownBoundary("a\n\n\n\nb\n")).toBe("a\n\n\n\n".length);
});

it("warms text shaping once per process without touching the screen", async () => {
  const { warmTextShaping } = await import("../packages/tui/src/index.ts");
  const writes: unknown[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => {
    writes.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    expect(warmTextShaping()).toBe(true);
    expect(warmTextShaping()).toBe(false);
  } finally {
    process.stdout.write = write;
  }
  expect(writes).toEqual([]);
});
