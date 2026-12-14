// Ogma's own Markdown and LaTeX rendering against pi-tui 1.5.2's: the same
// documents, every streamed prefix of them, widths, styles and options must
// give the same lines.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { piTui, recorded } from "./helpers/pi-tui-recording.ts";
const { Markdown: PiMarkdown } = await piTui("dist/components/markdown.js");
const { renderLatex: piRenderLatex } = await piTui("dist/latex.js");
const piImage = await piTui("dist/terminal-image.js");
import * as ownImage from "../packages/tui/src/terminal/image.ts";
import type { TerminalCapabilities } from "../packages/tui/src/terminal/image.ts";

// Each renderer reads its own capabilities: set both.
const getCapabilities = () => piImage.getCapabilities();
const setCapabilities = (caps: TerminalCapabilities) => {
  piImage.setCapabilities(caps);
  ownImage.setCapabilities(caps);
};
const resetCapabilitiesCache = () => {
  piImage.resetCapabilitiesCache();
  ownImage.resetCapabilitiesCache();
};
import { Markdown } from "../packages/tui/src/text/markdown.ts";
import { renderLatex } from "../packages/tui/src/text/latex.ts";
import { markdownTheme } from "../packages/tui/src/theme.ts";

const sgr = (open: string, close: string) => (text: string) =>
  `\x1b[${open}m${text}\x1b[${close}m`;
const plainTheme = {
  heading: sgr("33", "39"),
  link: sgr("34", "39"),
  linkUrl: sgr("2", "22"),
  code: sgr("36", "39"),
  codeBlock: sgr("32", "39"),
  codeBlockBorder: sgr("90", "39"),
  quote: sgr("35", "39"),
  quoteBorder: sgr("90", "39"),
  hr: sgr("90", "39"),
  listBullet: sgr("36", "39"),
  bold: sgr("1", "22"),
  italic: sgr("3", "23"),
  strikethrough: sgr("9", "29"),
  underline: sgr("4", "24"),
};
const themes = [
  plainTheme,
  { ...plainTheme, codeBlockIndent: "│ ", highlightCode: (code: string, lang?: string) => code.split("\n").map((l) => `[${lang ?? ""}]${l}`) },
  markdownTheme,
];

const DOCUMENTS = [
  "# Title\n\nA paragraph with **bold**, *italic*, `code`, ~~gone~~ and ~not~ text.\n\n## Sub\n\n### Third `x` **y**\n\nend",
  "中文**加粗**文字，*斜体*也行。「**引号**」和**粗体。**后面\n\n日本語の**強調**です。한국어 **강조**입니다.",
  "- one\n- two\n  - nested **b**\n    1. deep\n    2. deeper\n- [ ] task\n- [x] done\n\n3. three\n4. four\n\n* star\n+ plus\n\n1) paren\n2) paren",
  "- loose\n\n- items\n\n  with paragraphs\n\n- end",
  "```ts\nconst a = 1;\nconst b = `x`;\n```\n\n~~~\ntilde fence\n~~~\n\n```\nunterminated\n``",
  "> quote with **bold** and `code`\n> second line\n>\n> > nested quote\n> > - list in quote\n\nafter",
  "| a | b | long header column |\n|---|:-:|--:|\n| 1 | **two** | three three three three three three three three |\n| 中文 | `c` | [link](https://example.com) |\n| x |\n",
  "Links: [text](https://a.b/c), <https://x.y>, https://bare.example.com/path，中文后缀, mail@example.com, [ref][r], ![img](i.png)\n\n[r]: https://ref.example",
  "Math $x^2 + y_1$, $$\\frac{a}{b}$$, \\(\\alpha \\to \\beta\\), price $5 and $6, $HOME/bin, $\\sqrt[3]{x}$ and $\\mathbb{R}$\n\n$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$\n\n\\[\n\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}\n\\]\n\n$$\nf(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}\n$$",
  "$$\n\\int_0^\\infty e^{-x} dx \\neq \\lim_{n \\to \\infty} \\left( 1 + \\frac{1}{n} \\right)^n\n$$\n\n$$\n\\begin{aligned} a &= b + c \\\\ &= d \\end{aligned}\n$$\n\n$\\unknowncommand{x}$ and $\\frac{1}{$",
  "Text <b>inline html</b> and a <!-- hidden --> comment.\n\n<!-- block comment -->\n\n<div>\nblock html\n</div>\n\n<!-- unclosed",
  "---\n\n***\n\nline  \nbreak\\\nbackslash \\* escaped \\_ chars\n\n\tTabbed\tline",
  "Setext\n===\n\nOther\n---\n\n    indented code\n    block",
  "**unclosed bold and *unclosed em\n\n`unclosed code\n\n[unclosed link](http",
  "|a|b|\n|-|-|\n|1|2|\n\n$$\n| not | table |\n|---|---|\n$$\n\nafter $$ x",
  "Long words: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa and 👨‍👩‍👧‍👦 emoji 🇨🇦 and ｆｕｌｌ width",
];

/** Every streamed prefix of a few documents, as messages arrive. */
const prefixes = [0, 4, 6, 8, 9].flatMap((d) => {
  const doc = DOCUMENTS[d]!;
  return Array.from({ length: doc.length }, (_, i) => doc.slice(0, i + 1));
});

describe("markdown", () => {
  const original = getCapabilities();
  const savedNoColor = process.env.NO_COLOR;
  beforeAll(() => {
    delete process.env.NO_COLOR;
  });
  afterAll(() => {
    if (savedNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedNoColor;
    resetCapabilitiesCache();
    setCapabilities(original);
  });

  it("renders every document the same", { timeout: 120_000 }, () => {
    for (const hyperlinks of [false, true]) {
      setCapabilities({ ...original, hyperlinks });
      for (const doc of DOCUMENTS)
        for (const theme of themes)
          for (const [px, py] of [[0, 0], [1, 1], [2, 0]] as const)
            for (const style of [
              undefined,
              { color: sgr("37", "39"), bold: true },
              { bgColor: sgr("44", "49"), italic: true, underline: true, strikethrough: true },
            ])
              for (const options of [
                undefined,
                { preserveOrderedListMarkers: true, preserveBackslashEscapes: true },
                { renderLatex: false, transform: (md: string, w: number) => `${md}\n\nw=${w}` },
              ])
                for (const width of [1, 2, 5, 12, 30, 80]) {
                  const ours = new Markdown(doc, px, py, theme, style, options);
                  const theirs = new PiMarkdown(doc, px, py, theme, style, options);
                  expect([doc, width, ours.render(width)]).toEqual([
                    doc,
                    width,
                    theirs.render(width),
                  ]);
                }
    }
  });

  it("streams, resizes and re-renders the same", { timeout: 120_000 }, () => {
    setCapabilities({ ...original, hyperlinks: false });
    const ours = new Markdown("", 1, 0, markdownTheme);
    const theirs = new PiMarkdown("", 1, 0, markdownTheme);
    let step = 0;
    for (const text of prefixes) {
      const width = [40, 80, 23][step++ % 3]!;
      ours.setText(text);
      theirs.setText(text);
      expect([text, width, ours.render(width)]).toEqual([text, width, theirs.render(width)]);
      if (step % 17 === 0) {
        ours.invalidate();
        theirs.invalidate();
        expect(ours.render(width)).toEqual(theirs.render(width));
      }
    }
  });
});

describe("latex", () => {
  const sources = [
    "x^2", "x_1", "x_{10}^{2n}", "a_i^j", "\\frac{1}{2}", "\\dfrac{a+b}{c}", "\\tfrac12",
    "\\sqrt{x}", "\\sqrt[3]{x}", "\\sqrt[n]{x+1}", "\\alpha + \\Beta \\cdot \\gamma",
    "\\sum_{i=1}^{n} i", "\\int_0^1 f(x)\\,dx", "\\lim\\limits_{x \\to 0} f", "\\prod\\nolimits_k",
    "\\not= \\not\\in \\not<", "\\mathbb{RZN}", "\\hat{x} \\vec{ab}", "\\text{if } x \\mathrm{d}",
    "\\operatorname{argmax}_x f", "\\operatorname*{lim}_{n}", "a \\bmod b \\pmod{7} \\pod{3}",
    "\\overset{!}{=} \\underset{x}{\\max}", "\\binom{n}{k}", "\\boxed{42}", "\\left( x \\right.",
    "\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}", "\\begin{bmatrix} a \\\\ b \\\\ c \\end{bmatrix}",
    "\\begin{vmatrix} a & b \\end{vmatrix}", "\\begin{array}{cc} 1 & 2 \\\\ 3 & 4 \\end{array}.",
    "\\begin{cases} x & \\text{if } x>0 \\\\ -x & \\text{otherwise} \\end{cases}",
    "\\begin{cases} a \\\\ b \\\\ c \\\\ d \\end{cases}", "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}",
    "\\begin{alignat}{2} a &= b & c &= d \\end{alignat}", "\\begin{equation} E = mc^2 \\end{equation}",
    "\\begin{unknown} x \\end{unknown}", "\\begin{matrix} x", "\\unknown", "{unclosed", "}", "x^", "\\",
    "\\sin x \\cos^2 y \\log_2 n", "\\! \\, \; \\quad x \\qquad", "\\bf bold \\it it", "a \\\\ b",
    "e^{\\frac{1}{x}}", "x_{\\frac{a}{b}}", "\\frac{\\frac{1}{2}}{3}", "\\sum_{i}^{} \\int^{x}",
    "a~b", "\\{ \\} \\$ \\% \\# \\_ \\&", "\\|x\\|", "1.5 \\times 10^{-3}", "x^{*} A^{T}",
  ];
  it("renders every expression the same", { timeout: 120_000 }, () => {
    for (const source of sources)
      for (const display of [false, true])
        expect([source, display, renderLatex(source, { display })]).toEqual([
          source,
          display,
          piRenderLatex(source, { display }),
        ]);
  });
});
