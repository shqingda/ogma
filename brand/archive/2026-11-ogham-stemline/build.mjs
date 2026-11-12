// Builds every Ogma identity asset from geometry, then (with --export) renders
// the PNG exports and preview.png with the system Chrome through Playwright.
// Usage from the repository root:
//   node brand/identity/build.mjs            write assets/*.svg
//   node brand/identity/build.mjs --export   also write exports/*.png and preview.png
import { writeFile, rm, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "assets");

export const palette = {
  blue: "#2B5FA6", // Ogma Blue: on paper
  night: "#7AA8EA", // on ink
  ink: "#12131A",
  paper: "#F4F5F7",
  slate: "#5B6272",
  mist: "#A9B1C1",
};

// ---------------------------------------------------------------------------
// The mark: OGMA written in Ogham on a horizontal stemline, read left to right.
//   O (Onn)  two short strokes across the stem
//   G (Gort) two diagonal strokes across the stem
//   M (Muin) one diagonal stroke across the stem
//   A (Ailm) one short stroke across the stem
// Every stroke has the stem's weight. Strokes inside a letter sit one pitch
// apart; letters are separated by two pitches. Nothing is curved.
const W = 12; // stroke weight
const P = 28; // pitch between strokes of one letter
const V = 30; // half length of a vowel stroke
const D = [16, 30]; // half run / half rise of a diagonal stroke (about a vowel's length)
const letters = [
  ["O", "v", 2],
  ["G", "d", 2],
  ["M", "d", 1],
  ["A", "v", 1],
];

function ogham() {
  const strokes = [];
  const groups = [];
  let x = P + 8;
  for (const [letter, kind, count] of letters) {
    const first = x;
    for (let i = 0; i < count; i++) {
      strokes.push({ kind, x });
      x += P;
    }
    groups.push({ letter, x: (first + x - P) / 2 });
    x += P * 1.3;
  }
  const length = x - P * 1.3 + 8;
  return { strokes, groups, length };
}

// The mark with each letter named underneath, for the brand page.
function annotatedSvg() {
  const { groups, length } = ogham();
  const base = markSvg({ stem: palette.blue, strokes: palette.ink });
  const inner = base.slice(base.indexOf("<line"), base.lastIndexOf("</svg>"));
  const labels = groups
    .map(
      ({ letter, x }) =>
        `<text x="${x}" y="70" text-anchor="middle">${letter}</text>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -44 ${length} 124" role="img"><title>OGMA in Ogham, letter by letter</title>${inner}<g font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" letter-spacing="1.5" fill="${palette.slate}">${labels}</g></svg>\n`;
}

function markSvg({ stem, strokes: tone, title = "Ogma" }) {
  const { strokes, length } = ogham();
  const pad = 8;
  const h = D[1] + pad;
  const lines = strokes
    .map(({ kind, x }) =>
      kind === "v"
        ? `<line x1="${x}" y1="${-V}" x2="${x}" y2="${V}"/>`
        : `<line x1="${x - D[0]}" y1="${D[1]}" x2="${x + D[0]}" y2="${-D[1]}"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${-h} ${length} ${2 * h}" role="img"><title>${title}</title><line x1="0" y1="0" x2="${length}" y2="0" stroke="${stem}" stroke-width="${W}"/><g stroke="${tone}" stroke-width="${W}">${lines}</g></svg>\n`;
}

// Compact mark for 16 px and app tiles: the first letter, O, two strokes
// across a stem that runs nearly edge to edge of a square.
function compactSvg({ stem, strokes: tone, ground }) {
  const s = 96;
  const w = 16;
  const lines = [36, 60]
    .map((x) => `<line x1="${x}" y1="18" x2="${x}" y2="78"/>`)
    .join("");
  const bg = ground ? `<rect width="${s}" height="${s}" fill="${ground}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" role="img"><title>Ogma</title>${bg}<line x1="10" y1="48" x2="${s - 10}" y2="48" stroke="${stem}" stroke-width="${w}"/><g stroke="${tone}" stroke-width="${w}">${lines}</g></svg>\n`;
}

// ---------------------------------------------------------------------------
// The wordmark: lowercase ogma, monoline, drawn at the mark's stroke ratio.
// x-height 100, stroke 14; bowls are true circles with a small overshoot.
const S = 14;
const R = 50 - S / 2 + 0.75; // bowl radius incl. overshoot
const gap = 24;
function wordmarkPaths() {
  const parts = [];
  let x = 0;
  const bowl = (ox) => `<circle cx="${ox + 50}" cy="50" r="${R}"/>`;
  // o
  parts.push(bowl(x));
  x += 100 + gap;
  // g: bowl, stem, and a half-circle descender
  parts.push(bowl(x));
  parts.push(`<path d="M${x + 93} 0V126A43 43 0 0 1 ${x + 7} 126"/>`);
  x += 100 + gap;
  // m: three stems, two arches
  parts.push(
    `<path d="M${x + 7} 0V100M${x + 7} 40A33 33 0 0 1 ${x + 73} 40V100M${x + 73} 40A33 33 0 0 1 ${x + 139} 40V100"/>`,
  );
  x += 146 + gap;
  // a: bowl and stem
  parts.push(bowl(x));
  parts.push(`<path d="M${x + 93} 0V100"/>`);
  x += 100;
  return { body: parts.join(""), width: x, height: 126 + 43 + S / 2 };
}

function wordmarkSvg(color) {
  const { body, width, height } = wordmarkPaths();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 ${width + 2} ${height + 2}" role="img"><title>ogma</title><g fill="none" stroke="${color}" stroke-width="${S}">${body}</g></svg>\n`;
}

// Stacked lockup: the wordmark over its own name in Ogham, set to the same width.
function lockupSvg({ word, stem, strokes }) {
  const { body, width, height } = wordmarkPaths();
  const { strokes: marks, length } = ogham();
  const k = width / length;
  const top = height + 70;
  const lines = marks
    .map(({ kind, x }) =>
      kind === "v"
        ? `<line x1="${x}" y1="${-V}" x2="${x}" y2="${V}"/>`
        : `<line x1="${x - D[0]}" y1="${D[1]}" x2="${x + D[0]}" y2="${-D[1]}"/>`,
    )
    .join("");
  const total = top + (D[1] + 8) * k;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 ${width + 2} ${Math.ceil(total) + 2}" role="img"><title>ogma</title><g fill="none" stroke="${word}" stroke-width="${S}">${body}</g><g transform="translate(0 ${top}) scale(${k.toFixed(4)})"><line x1="0" y1="0" x2="${length}" y2="0" stroke="${stem}" stroke-width="${(S / k).toFixed(3)}"/><g stroke="${strokes}" stroke-width="${(S / k).toFixed(3)}">${lines}</g></g></svg>\n`;
}

const { blue, night, ink, paper } = palette;
const files = {
  "mark.svg": markSvg({ stem: blue, strokes: ink }),
  "mark-on-ink.svg": markSvg({ stem: night, strokes: paper }),
  "mark-mono-ink.svg": markSvg({ stem: ink, strokes: ink }),
  "mark-mono-paper.svg": markSvg({ stem: paper, strokes: paper }),
  "mark-compact.svg": compactSvg({ stem: blue, strokes: ink }),
  "mark-compact-on-ink.svg": compactSvg({ stem: night, strokes: paper, ground: ink }),
  "wordmark.svg": wordmarkSvg(ink),
  "wordmark-on-ink.svg": wordmarkSvg(paper),
  "wordmark-blue.svg": wordmarkSvg(blue),
  "mark-annotated.svg": annotatedSvg(),
  "lockup-stacked.svg": lockupSvg({ word: ink, stem: blue, strokes: ink }),
  "lockup-stacked-on-ink.svg": lockupSvg({ word: paper, stem: night, strokes: paper }),
};

for (const name of await readdir(assets))
  if (name.endsWith(".svg") && !(name in files)) await rm(join(assets, name));
for (const [name, svg] of Object.entries(files)) await writeFile(join(assets, name), svg);
console.log(`wrote ${Object.keys(files).length} SVGs`);

if (process.argv.includes("--export")) {
  const { chromium } = await import("playwright");
  const exportsDir = join(here, "exports");
  for (const name of await readdir(exportsDir)) await rm(join(exportsDir, name));
  const jobs = [
    ["wordmark.svg", [400, 800, 1600], "wordmark"],
    ["mark.svg", [300, 600, 1200], "mark"],
    ["mark-compact.svg", [32, 64, 256], "mark-compact"],
    ["lockup-stacked.svg", [750, 1500], "lockup-stacked"],
  ];
  const browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage();
  for (const [src, widths, name] of jobs) {
    const svg = files[src];
    const [, , w, h] = svg.match(/viewBox="([^"]+)"/)[1].split(/\s+/).map(Number);
    for (const width of widths) {
      const height = Math.round((width * h) / w);
      await page.setViewportSize({ width, height });
      await page.setContent(
        `<html><body style="margin:0;background:transparent">${svg.replace("<svg", `<svg width="${width}" height="${height}"`)}</body></html>`,
      );
      await page.screenshot({ path: join(exportsDir, `${name}-${width}.png`), omitBackground: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("file://" + join(here, "index.html"));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(here, "preview.png") });
  await browser.close();
  console.log("wrote exports/*.png and preview.png");
}
