# ogma — identity

One stemline, a few strokes.

## The idea

The mark is the name itself, written in **Ogham**, the early Irish script cut as strokes across a single stemline. Ogma is the figure in Irish mythology credited with inventing it. Read left to right, the strokes spell **O G M A**. The identity uses nothing but that grammar: one horizontal line held steady, and straight cuts across it.

## The mark

| Letter | Ogham name | Strokes |
| --- | --- | --- |
| O | Onn | two short strokes across the stem |
| G | Gort | two diagonal strokes across the stem |
| M | Muin | one diagonal stroke across the stem |
| A | Ailm | one short stroke across the stem |

- Every stroke has the stem's weight (**12 units**). Strokes inside a letter are **one pitch** (28) apart; letters are separated by **2.3 pitches**.
- Short strokes are 60 units long; diagonals have the same length at a steep angle (run 32, rise 60).
- The stem is blue; the strokes are ink (on ink: Night stem, paper strokes). Mono versions use one colour for both.
- **Compact mark** (below 120 px wide, app tiles, 16 px): the first letter, O, alone — two heavier strokes across a short stem.

## The wordmark

- **ogma**, lowercase, monoline, drawn rather than typeset: x-height 100, stroke 14.
- Bowls are true circles with a small optical overshoot; stems are straight; the g descender is a half circle. No ascenders.
- The wordmark is one colour: ink on paper, paper on ink, or Ogma Blue for a single accent use.
- **Stacked lockup**: the wordmark over the Ogham mark at the same width and the same stroke weight.

## Colour

| Name | Hex | Role |
| --- | --- | --- |
| Ogma Blue | `#2B5FA6` | the stem on paper; accent and links on light grounds; TUI accent on light terminals |
| Night | `#7AA8EA` | the stem on ink; accent on dark grounds; TUI accent on dark terminals |
| Ink | `#12131A` | strokes, text, dark ground |
| Paper | `#F4F5F7` | light ground, text on ink |
| Slate | `#5B6272` | secondary text on paper |
| Mist | `#A9B1C1` | secondary text on ink |

Blue holds the line: it is the colour of the one continuous thing. Ogma Blue belongs on light grounds and Night on dark ones; never put Ogma Blue on ink (2.9:1) or Night on paper (2.2:1). No gradients, no shadows, no glow.

Contrast: ink on paper 17.0:1 · Ogma Blue on paper 5.9:1 · paper on Ogma Blue 5.9:1 · Night on ink 7.6:1 · slate on paper 5.6:1 · mist on ink 8.6:1.

## Type

The brand page and documents use **Literata** for reading text and the system monospace for labels; plates use **DM Mono** for labels. The wordmark is drawn, so no font is needed to reproduce it. The product UI keeps the terminal's own monospace.

## Rules

- The stem is one straight horizontal line. Do not curve, double, dash or tilt it.
- Keep the stroke order and counts exactly; they spell the name.
- No circles, discs, suns, rays or flags in the identity. The bowls of the wordmark letters are the only curves.
- Do not borrow other runic or Celtic symbols, knotwork or Norse imagery; several have been appropriated and carry political meaning.
- Clear space: one stroke pitch on every side of the mark; the height of the x-height around the wordmark.
- Minimum sizes: full mark 120 px wide, wordmark 80 px wide; below that, the compact mark (down to 16 px).

## Files

```
build.mjs                               writes assets/*.svg; --export also writes exports/*.png and preview.png
assets/
  mark.svg, mark-on-ink.svg, mark-mono-ink.svg, mark-mono-paper.svg, mark-annotated.svg
  mark-compact.svg, mark-compact-on-ink.svg
  wordmark.svg, wordmark-on-ink.svg, wordmark-blue.svg
  lockup-stacked.svg, lockup-stacked-on-ink.svg
exports/
  wordmark-400/800/1600.png, mark-300/600/1200.png, mark-compact-32/64/256.png
  lockup-stacked-750/1500.png
posters/
  stemline.png, stemline.pdf            Plate 01, 1800 × 2400
  render.mjs                            node brand/identity/posters/render.mjs
fonts/
  Literata-Light.ttf, Literata-Regular.ttf, OFL.txt
  DMMono-Regular.ttf, DMMono-OFL.txt
philosophy.md                           the visual philosophy behind the plates
```

Rebuild with `node brand/identity/build.mjs --export` from the repository root. Rendering uses the project's Playwright with the system Chrome; nothing is downloaded.

This identity replaced the hikaro sun mark on 2026-11-11, when the product was renamed. The earlier assets remain in git history.

## Licence

Literata is by TypeTogether and DM Mono by the DM Mono Project Authors, both licensed under the SIL Open Font License 1.1 (`fonts/OFL.txt`, `fonts/DMMono-OFL.txt`). The logo assets are vector strokes; no font is required to use them.
