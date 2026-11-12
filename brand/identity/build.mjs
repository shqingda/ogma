// Builds every Ogma identity asset from the Bricolage Grotesque Bold outlines,
// then (with --export) renders the PNG exports and preview.png with the system
// Chrome through Playwright. Usage from the repository root:
//   node brand/identity/build.mjs            write assets/*.svg
//   node brand/identity/build.mjs --export   also write exports/*.png and preview.png
import { writeFile, rm, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFont } from "./ttf.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "assets");
const font = loadFont(join(here, "fonts", "BricolageGrotesque-Bold.ttf"));

export const palette = {
  blue: "#2B5FA6", // Ogma Blue: on paper, and the ground of the mark
  night: "#7AA8EA", // on ink
  ink: "#12131A",
  paper: "#F4F5F7",
  slate: "#5B6272",
  mist: "#A9B1C1",
};

// ---------------------------------------------------------------------------
// Setting. Units are font units (1000 per em, x-height 525). Display sizes
// want tighter spacing than the font's text default.
const TRACK = -22; // added between every pair of letters
const PAIRS = { og: 4, gm: 0, ma: -6 }; // optical corrections on top of TRACK

function set(text) {
  let x = 0;
  const parts = [];
  let yMin = 0;
  let yMax = 0;
  let left = Infinity;
  let right = 0;
  [...text].forEach((ch, i) => {
    const g = font.glyph(ch);
    if (i > 0) x += TRACK + (PAIRS[text[i - 1] + ch] ?? 0);
    parts.push(font.pathData(g.outline, 1, x, 0));
    left = Math.min(left, x + g.box.xMin);
    right = Math.max(right, x + g.box.xMax);
    yMin = Math.min(yMin, g.box.yMin);
    yMax = Math.max(yMax, g.box.yMax);
    x += g.advance;
  });
  // In SVG coordinates the baseline is y = 0 and the x-height is y = -525.
  return { d: parts.join(""), left, right, top: -yMax, bottom: -yMin };
}

const word = set("ogma");
const pair = set("og");
const r = (n) => Math.round(n * 100) / 100;

// The wordmark: lowercase ogma, one colour.
function wordmarkSvg(color) {
  const pad = 8;
  const x = word.left - pad;
  const y = word.top - pad;
  const w = word.right - word.left + 2 * pad;
  const h = word.bottom - word.top + 2 * pad;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${r(x)} ${r(y)} ${r(w)} ${r(h)}" role="img"><title>ogma</title><path fill="${color}" d="${word.d}"/></svg>\n`;
}

// The mark: "og", the command, set in the wordmark's letters on a square of
// Ogma Blue. TILE units square with a modest corner radius.
const TILE = 1000;
const RADIUS = 180;
const PAIR_SCALE = 0.62 * (TILE / (pair.right - pair.left)); // pair fills 62% of the width
function tileBody({ ground, letters }) {
  const k = PAIR_SCALE;
  const w = (pair.right - pair.left) * k;
  // Centre the x-height band slightly above the middle so the descender has room.
  const xh = font.xHeight * k;
  const desc = pair.bottom * k;
  const baseline = (TILE + xh - desc) / 2 + 0.02 * TILE;
  const dx = (TILE - w) / 2 - pair.left * k;
  return `<rect width="${TILE}" height="${TILE}" rx="${RADIUS}" fill="${ground}"/><path fill="${letters}" transform="translate(${r(dx)} ${r(baseline)}) scale(${r(k * 10000) / 10000})" d="${pair.d}"/>`;
}
function markSvg(colors) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" role="img"><title>Ogma</title>${tileBody(colors)}</svg>\n`;
}

// Horizontal lockup: the mark at the height of the wordmark's full extent, then the word.
function lockupSvg({ tile, word: color }) {
  const height = word.bottom - word.top; // ascender of o to descender of g
  const k = height / TILE;
  const gap = 0.36 * height;
  const x0 = height + gap - word.left;
  const w = height + gap + (word.right - word.left);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r(w)} ${r(height)}" role="img"><title>ogma</title><g transform="scale(${r(k * 10000) / 10000})">${tileBody(tile)}</g><path fill="${color}" transform="translate(${r(x0)} ${r(-word.top)})" d="${word.d}"/></svg>\n`;
}

// Stacked lockup: the mark centred over the word.
function stackedSvg({ tile, word: color }) {
  const ww = word.right - word.left;
  const size = 0.56 * ww;
  const k = size / TILE;
  const gap = 0.16 * ww;
  const top = size + gap - word.top;
  const h = top + word.bottom;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r(ww)} ${r(h)}" role="img"><title>ogma</title><g transform="translate(${r((ww - size) / 2)} 0) scale(${r(k * 10000) / 10000})">${tileBody(tile)}</g><path fill="${color}" transform="translate(${r(-word.left)} ${r(top)})" d="${word.d}"/></svg>\n`;
}

const { blue, ink, paper } = palette;
const brand = { ground: blue, letters: paper };
const files = {
  "mark.svg": markSvg(brand),
  "mark-mono-ink.svg": markSvg({ ground: ink, letters: paper }),
  "mark-mono-paper.svg": markSvg({ ground: paper, letters: ink }),
  "wordmark.svg": wordmarkSvg(ink),
  "wordmark-on-ink.svg": wordmarkSvg(paper),
  "wordmark-blue.svg": wordmarkSvg(blue),
  "lockup.svg": lockupSvg({ tile: brand, word: ink }),
  "lockup-on-ink.svg": lockupSvg({ tile: brand, word: paper }),
  "lockup-stacked.svg": stackedSvg({ tile: brand, word: ink }),
  "lockup-stacked-on-ink.svg": stackedSvg({ tile: brand, word: paper }),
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
    ["mark.svg", [32, 64, 256, 512, 1024], "mark"],
    ["lockup.svg", [600, 1200], "lockup"],
    ["lockup-stacked.svg", [600, 1200], "lockup-stacked"],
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
