// Renders Plate 01, "Type og." (see ../philosophy.md), to PNG and PDF.
// Usage from the repository root: node brand/identity/posters/render.mjs
// Uses the project's Playwright with the system Chrome; nothing is downloaded.
import { chromium } from "playwright";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const fonts = join(here, "..", "fonts");
const asset = (name) => readFile(join(here, "..", "assets", name), "utf8");
const [wordmark, mark] = await Promise.all([asset("wordmark.svg"), asset("mark.svg")]);

const W = 1800;
const H = 2400;
const M = 132; // outer margin
const INK = "#12131A";
const PAPER = "#F4F5F7";
const SLATE = "#5B6272";
const BLUE = "#2B5FA6";
const viewBox = (svg) => svg.match(/viewBox="([^"]+)"/)[1].split(/\s+/).map(Number);
const place = (svg, x, y, w, h) => svg.replace("<svg", `<svg x="${x}" y="${y}" width="${w}" height="${h}"`);

let body = "";
const add = (s) => (body += s + "\n");

// Header rule and labels.
add(`<text x="${M}" y="${M + 10}" class="mono m">PLATE 01</text>`);
add(`<text x="${W - M}" y="${M + 10}" class="mono m" text-anchor="end">TYPE OG.</text>`);
add(`<rect x="${M}" y="${M + 40}" width="${W - 2 * M}" height="1" fill="${INK}" opacity="0.18"/>`);

// The mark, large, hanging from the header rule.
const size = 760;
const markTop = M + 150;
add(place(mark, M, markTop, size, size));

// A terminal line beside it: what you type is what you see.
const lineY = markTop + size - 36;
add(`<text x="${M + size + 96}" y="${lineY - 120}" class="mono s">THE COMMAND</text>`);
add(`<text x="${M + size + 96}" y="${lineY}" class="term"><tspan fill="${BLUE}">$</tspan> og<tspan class="cursor" fill="${BLUE}">▍</tspan></text>`);

// Stepped sizes of the mark: 256 down to 16 px.
let x = M;
const stepsY = markTop + size + 260;
add(`<text x="${M}" y="${stepsY - 44}" class="mono s">256 · 128 · 64 · 32 · 16 PX</text>`);
for (const s of [256, 128, 64, 32, 16]) {
  add(place(mark, x, stepsY + (256 - s), s, s));
  x += s + 56;
}

// The wordmark, full width, sitting on the bottom margin.
const [, , ww, wh] = viewBox(wordmark);
const width = W - 2 * M;
const height = (width * wh) / ww;
const baselineFromTop = (547 / wh) * height; // the wordmark viewBox starts 547 units above the baseline
const descender = (191 / wh) * height; // the viewBox runs 191 units below the baseline
const baseline = H - M - 40 - 56 - descender;
add(place(wordmark, M, (baseline - baselineFromTop).toFixed(1), width, height.toFixed(1)));
add(`<rect x="${M}" y="${H - M - 40}" width="${W - 2 * M}" height="1" fill="${INK}" opacity="0.18"/>`);
add(`<text x="${M}" y="${H - M + 6}" class="mono s">INDEPENDENT CODING AGENT · TERMINAL-FIRST · LOCAL</text>`);
add(`<text x="${W - M}" y="${H - M + 6}" class="mono s" text-anchor="end">OGMA BLUE #2B5FA6 · INK #12131A · PAPER #F4F5F7</text>`);

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: "DM Mono"; src: url("file://${fonts}/DMMono-Regular.ttf"); }
@page { size: ${W}px ${H}px; margin: 0; }
html, body { margin: 0; background: ${PAPER}; }
svg { display: block; }
.mono { font-family: "DM Mono", monospace; fill: ${SLATE}; letter-spacing: 0.08em; }
.s { font-size: 17px; }
.m { font-size: 19px; fill: ${INK}; letter-spacing: 0.16em; }
.term { font-family: "DM Mono", monospace; font-size: 120px; fill: ${INK}; letter-spacing: -0.02em; }
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="${W}" height="${H}" fill="${PAPER}"/>
${body}</svg></body></html>`;

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: W, height: H } });
const tmp = await mkdtemp(join(tmpdir(), "ogma-plate-"));
await writeFile(join(tmp, "plate.html"), html);
await page.goto("file://" + join(tmp, "plate.html"));
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(here, "type-og.png") });
await page.pdf({ path: join(here, "type-og.pdf"), width: `${W}px`, height: `${H}px`, printBackground: true });
await browser.close();
await rm(tmp, { recursive: true });
console.log("wrote type-og.png and type-og.pdf");
