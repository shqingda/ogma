# ogma — identity

Type og.

## The idea

You start ogma by typing `ogma`, or just `og`. The identity is built from exactly that: a heavy lowercase wordmark, and a mark made of the two letters of the command on a square of Ogma Blue. Nothing in it needs explaining.

## The wordmark

- **ogma**, lowercase, set in **Bricolage Grotesque Bold** and outlined to paths, so no font is needed to use it.
- Tracking −22/1000 em for display, with small optical corrections between pairs (og +4, ma −6).
- The double-storey g carries the character; the other letters stay plain.
- One colour only: ink on paper, paper on ink, or Ogma Blue for a single accent use. Never two colours inside the word.

## The mark

- The letters **o g** from the wordmark, in paper, on a square of **Ogma Blue** with an 18% corner radius.
- The pair fills 62% of the square's width; its x-height sits just above the middle so the g's descender has room.
- Works on paper and on ink unchanged. Mono versions: paper letters on an ink square, or ink letters on a paper square.
- Sizes: from 1024 px app icons down to 32 px. At 16 px the letters blur; use it there only where nothing else fits.

## Lockups

- **Horizontal**: the square at the wordmark's full height (top of the o to the foot of the g), then the word, separated by 36% of that height.
- **Stacked**: the square, 56% of the word's width, centred above it.
- Clear space: half the square on every side of the mark; the x-height around the wordmark.

## Colour

| Name | Hex | Role |
| --- | --- | --- |
| Ogma Blue | `#2B5FA6` | the mark's ground; accent and links on light grounds; TUI accent on light terminals |
| Night | `#7AA8EA` | accent on dark grounds; TUI accent on dark terminals |
| Ink | `#12131A` | text, dark ground |
| Paper | `#F4F5F7` | light ground, text on ink, the mark's letters |
| Slate | `#5B6272` | secondary text on paper |
| Mist | `#A9B1C1` | secondary text on ink |

Ogma Blue belongs on light grounds as text and Night on dark ones; never set Ogma Blue text on ink (2.9:1) or Night text on paper (2.2:1). The blue square itself may sit on either. No gradients, no shadows, no glow.

Contrast: ink on paper 17.0:1 · Ogma Blue on paper 5.9:1 · paper on Ogma Blue 5.9:1 · Night on ink 7.6:1 · slate on paper 5.6:1 · mist on ink 8.6:1.

## Type

Headings on the brand page use **Bricolage Grotesque Bold**; reading text uses **Literata**; labels use the system monospace, and plates use **DM Mono**. The product UI keeps the terminal's own monospace.

## Rules

- Do not retype the wordmark in another font, stretch it, outline it or add effects.
- Do not change the mark's letters, colours or proportions, or put anything else on the square.
- No circles, discs, suns, rays or flags in the identity, and no borrowed runic or Celtic symbols.
- Minimum sizes: wordmark 80 px wide; mark 32 px (16 px only as a last resort).

## Files

```
build.mjs                               writes assets/*.svg; --export also writes exports/*.png and preview.png
ttf.mjs                                 reads glyph outlines from the font for build.mjs
assets/
  mark.svg, mark-mono-ink.svg, mark-mono-paper.svg
  wordmark.svg, wordmark-on-ink.svg, wordmark-blue.svg
  lockup.svg, lockup-on-ink.svg, lockup-stacked.svg, lockup-stacked-on-ink.svg
exports/
  wordmark-400/800/1600.png, mark-32/64/256/512/1024.png
  lockup-600/1200.png, lockup-stacked-600/1200.png
posters/
  type-og.png, type-og.pdf              Plate 01, 1800 × 2400
  render.mjs                            node brand/identity/posters/render.mjs
fonts/
  BricolageGrotesque-Bold.ttf, BricolageGrotesque-OFL.txt
  Literata-Light.ttf, Literata-Regular.ttf, OFL.txt
  DMMono-Regular.ttf, DMMono-OFL.txt
philosophy.md                           the visual philosophy behind the plates
```

Rebuild with `node brand/identity/build.mjs --export` from the repository root. Rendering uses the project's Playwright with the system Chrome; nothing is downloaded.

## History

- 2026-11-11: the hikaro sun mark was replaced when the product was renamed to ogma (in git history).
- 2026-11-12: the first ogma identity, the name written in Ogham strokes, was retired because it could not be read without explanation. Its files were removed on 2026-11-23 (in git history).

## Licence

Bricolage Grotesque is by the Bricolage Grotesque Project Authors, Literata by TypeTogether and DM Mono by the DM Mono Project Authors, all licensed under the SIL Open Font License 1.1 (`fonts/BricolageGrotesque-OFL.txt`, `fonts/OFL.txt`, `fonts/DMMono-OFL.txt`). The logo assets are outlined paths; no font is required to use them.
