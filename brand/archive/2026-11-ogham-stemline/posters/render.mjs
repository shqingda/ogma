// Renders Plate 01, "Stemline" (see ../philosophy.md), to PNG and PDF.
// Usage from the repository root: node brand/identity/posters/render.mjs
// Uses the project's Playwright with the system Chrome; nothing is downloaded.
import { chromium } from "playwright";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const fonts = join(here, "..", "..", "..", "identity", "fonts");
const wordmark = await readFile(join(here, "..", "assets", "wordmark.svg"), "utf8");
const mark = await readFile(join(here, "..", "assets", "mark.svg"), "utf8");

const W = 1800;
const H = 2400;
const M = 132; // outer margin
const BLUE = "#2B5FA6";
const INK = "#12131A";
const PAPER = "#F4F5F7";
const SLATE = "#5B6272";
const MIST = "#A9B1C1";
const r = (n) => Math.round(n * 100) / 100;

let svg = "";
const add = (s) => (svg += s + "\n");

// ---- the name, monumental -------------------------------------------------
{
  const [, , mw, mh] = mark.match(/viewBox="([^"]+)"/)[1].split(/\s+/).map(Number);
  const width = W - 2 * M;
  const height = (width * mh) / mw;
  const top = 560 - height / 2;
  add(mark.replace("<svg", `<svg x="${M}" y="${r(top)}" width="${width}" height="${r(height)}"`));
  add(`<text x="${M}" y="${r(top - 36)}" class="mono s">THE NAME · FOUR LETTERS · SIX STROKES</text>`);
}

// ---- the record: the whole alphabet, family by family ----------------------
// Each family has five letters of one to five strokes. In horizontal writing the
// first family is cut below the stem, the second above it, the third as
// diagonals through it and the vowels as short strokes through it.
const families = [
  ["below", ["B", "L", "F", "S", "N"]],
  ["above", ["H", "D", "T", "C", "Q"]],
  ["diagonal", ["M", "G", "NG", "Z", "R"]],
  ["across", ["A", "O", "U", "E", "I"]],
];
const name = new Set(["O", "G", "M", "A"]);
const w = 6; // stroke weight in the record
const pitch = 15;
const half = 19; // half length of a through-stroke
const side = 34; // length of a one-sided stroke
const slot = (W - 2 * M) / 5;
const rows = [1170, 1390, 1610, 1830];
add(`<text x="${M}" y="${rows[0] - 96}" class="mono s">THE RECORD · FOUR FAMILIES · TWENTY LETTERS</text>`);
families.forEach(([kind, names], f) => {
  const y = rows[f];
  add(`<rect x="${M}" y="${y - 1.5}" width="${W - 2 * M}" height="3" fill="${BLUE}"/>`);
  add(`<text x="${W - M}" y="${y - 54}" class="mono s" text-anchor="end">${["I", "II", "III", "IV"][f]}</text>`);
  names.forEach((letter, i) => {
    const count = i + 1;
    const centre = M + slot * (i + 0.5);
    const tone = name.has(letter) ? INK : MIST;
    for (let k = 0; k < count; k++) {
      const x = r(centre + (k - (count - 1) / 2) * pitch);
      let line;
      if (kind === "below") line = [x, y, x, y + side];
      else if (kind === "above") line = [x, y - side, x, y];
      else if (kind === "across") line = [x, y - half, x, y + half];
      else line = [x - 11, y + half + 2, x + 11, y - half - 2];
      add(`<line x1="${r(line[0])}" y1="${r(line[1])}" x2="${r(line[2])}" y2="${r(line[3])}" stroke="${tone}" stroke-width="${w}"/>`);
    }
    add(`<text x="${r(centre)}" y="${y + 78}" class="mono s${name.has(letter) ? " ink" : ""}" text-anchor="middle">${letter}</text>`);
  });
});

// ---- type: name, sentence, colophon ---------------------------------------
{
  const [, , ww, wh] = wordmark.match(/viewBox="([^"]+)"/)[1].split(/\s+/).map(Number);
  const width = 260;
  const height = (width * wh) / ww;
  // Sit the wordmark's baseline (x-height 100 of its 178-unit box) on the colophon line.
  const baseline = H - M - 6;
  const top = baseline - (height * 101) / wh;
  add(wordmark.replace("<svg", `<svg x="${M}" y="${r(top)}" width="${width}" height="${r(height)}"`));
  add(`<text x="${W - M}" y="${baseline - 64}" class="serif" text-anchor="end">Written in strokes.</text>`);
  add(`<text x="${W - M}" y="${baseline}" class="mono s" text-anchor="end">OGMA BLUE #2B5FA6 · INK #12131A · PAPER #F4F5F7</text>`);
}
add(`<rect x="${M}" y="${rows[3] + 170}" width="${W - 2 * M}" height="1" fill="${INK}" opacity="0.18"/>`);

add(`<text x="${M}" y="${M + 10}" class="mono m">PLATE 01</text>`);
add(`<text x="${W - M}" y="${M + 10}" class="mono m" text-anchor="end">STEMLINE</text>`);
add(`<rect x="${M}" y="${M + 40}" width="${W - 2 * M}" height="1" fill="${INK}" opacity="0.18"/>`);

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: Literata; src: url("file://${fonts}/Literata-Light.ttf"); font-weight: 300; }
@font-face { font-family: "DM Mono"; src: url("file://${fonts}/DMMono-Regular.ttf"); }
@page { size: ${W}px ${H}px; margin: 0; }
html, body { margin: 0; background: ${PAPER}; }
svg { display: block; }
.mono { font-family: "DM Mono", monospace; fill: ${SLATE}; letter-spacing: 0.08em; }
.s { font-size: 15px; }
.ink { fill: ${INK}; }
.m { font-size: 19px; fill: ${INK}; letter-spacing: 0.16em; }
.serif { font-family: Literata, serif; font-weight: 300; font-size: 52px; fill: ${INK}; letter-spacing: -0.02em; }
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="${W}" height="${H}" fill="${PAPER}"/>
${svg}</svg></body></html>`;

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: W, height: H } });
const tmp = await mkdtemp(join(tmpdir(), "ogma-plate-"));
await writeFile(join(tmp, "plate.html"), html);
await page.goto("file://" + join(tmp, "plate.html"));
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(here, "stemline.png") });
await page.pdf({ path: join(here, "stemline.pdf"), width: `${W}px`, height: `${H}px`, printBackground: true });
await browser.close();
await rm(tmp, { recursive: true });
console.log("wrote stemline.png and stemline.pdf");
