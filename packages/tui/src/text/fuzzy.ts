// Fuzzy filtering for pickers: every query character appears in order, and
// matches are ranked by the same scores as pi-tui 1.5.2's fuzzyFilter (MIT,
// Copyright (c) 2025 Mario Zechner; see ../vendor/pi-tui/LICENSE), so lists
// sort exactly as before. Lower scores are better.

/** Characters after which a match starts a word. */
const isBoundary = (char: string | undefined) =>
  char === " " ||
  char === "-" ||
  char === "_" ||
  char === "." ||
  char === "/" ||
  char === ":" ||
  (char !== undefined && /\s/.test(char));

function scorePositions(text: string, positions: number[]): number {
  let score = 0;
  let last = -1;
  let run = 0;
  for (const i of positions) {
    if (last === i - 1) {
      run++;
      score -= run * 5;
    } else {
      run = 0;
      if (last >= 0) score += (i - last - 1) * 2;
    }
    if (i === 0 || isBoundary(text[i - 1])) score -= 10;
    score += i * 0.1;
    last = i;
  }
  return score;
}

/** The score of `query` in `text` (both lower case), or undefined without a match. */
function matchQuery(query: string, text: string): number | undefined {
  if (query.length === 0) return 0;
  if (query.length > text.length) return undefined;
  // Greedy: each character at its first occurrence after the previous one.
  const positions: number[] = [];
  let last = -1;
  // By UTF-16 unit, as the scores were defined.
  for (let q = 0; q < query.length; q++) {
    const i = text.indexOf(query[q]!, last + 1);
    if (i === -1) return undefined;
    positions.push(i);
    last = i;
  }
  let score = scorePositions(text, positions);
  // The greedy alignment can scatter the query over an unrelated earlier
  // part ("opus" in "openrouter …/claude-opus"); every contiguous
  // occurrence is scored too, and the best kept.
  for (
    let start = text.indexOf(query);
    start !== -1;
    start = text.indexOf(query, start + 1)
  ) {
    for (let k = 0; k < positions.length; k++) positions[k] = start + k;
    score = Math.min(score, scorePositions(text, positions));
  }
  if (query === text) score -= 100;
  return score;
}

const LETTERS_DIGITS = /^([a-z]+)([0-9]+)$/;
const DIGITS_LETTERS = /^([0-9]+)([a-z]+)$/;

/** A token's score in a lower-cased text; "v5"-style tokens also match swapped. */
function tokenScore(token: string, text: string): number | undefined {
  const score = matchQuery(token, text);
  if (score !== undefined) return score;
  const swap =
    token.match(LETTERS_DIGITS) ?? token.match(DIGITS_LETTERS) ?? undefined;
  if (!swap) return undefined;
  const swapped = matchQuery(swap[2]! + swap[1]!, text);
  return swapped === undefined ? undefined : swapped + 5;
}

/**
 * The items whose text matches every whitespace- or slash-separated token of
 * the query, best first; all items, unchanged, for an empty query.
 */
export function fuzzyFilter<T>(
  items: T[],
  query: string,
  getText: (item: T) => string,
): T[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/[\s/]+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return items;
  const results: { item: T; score: number }[] = [];
  for (const item of items) {
    const text = getText(item).toLowerCase();
    let total = 0;
    let matched = true;
    for (const token of tokens) {
      const score = tokenScore(token, text);
      if (score === undefined) {
        matched = false;
        break;
      }
      total += score;
    }
    if (matched) results.push({ item, score: total });
  }
  results.sort((a, b) => a.score - b.score);
  return results.map((result) => result.item);
}
