/*
 * Jeni's Wordle — browser engine
 * ==============================
 * Scores, filters and ranks guesses. No page code in here: index.html and
 * test.html both load this file and call the functions on `Engine`.
 *
 * It is a JavaScript version of wordle_engine_v2_2.py (pattern-history
 * filtering, buckets-first ranking) plus the A–H weighting from the CRANE
 * playbooks.
 *
 * NOTES FOR A C/C++ READER
 *   - `const` / `let` declare variables; there are no types.
 *   - Uint8Array is a real byte array (uint8_t[]), Uint16Array is uint16_t[].
 *   - `(w) => ...` is a small unnamed function, like a C++ lambda.
 *   - The whole file is one function that returns its public functions: the
 *     closest thing here to a .cpp file with `static` helpers.
 *
 * CHANGELOG
 *   v1.3.1 (2026-12-28) — VERSION, so the page can spot a mismatched file.
 *   v1.3 (2026-12-28) — splitBuckets() for the bucket detail panel, and
 *     unpackColors(). No ranking changes.
 *   v1.1 (2026-12-27) — P(>N) columns and sorting.
 *     P_THRESHOLDS works like the one in Python: edit it and the table
 *     follows. sortRows() orders the FULL ranking by one column, so a good
 *     word can't be hidden by a top-20 cut (the BROND problem).
 *   v1.0 (2026-12-27) — First version.
 *     getPattern, filterCandidates, makeWeights, rankGuesses, parseWordList,
 *     parseUsedAnswers.
 *     One addition to the Python ranking: when two guesses tie on everything
 *     that matters, a word that could be the answer goes ahead of one that
 *     can't, because it might win on the spot.
 */
const Engine = (() => {
  'use strict';

  // ── THE A–H SETTING ────────────────────────────────────────────────────
  // Share of the probability given to ALL answers starting I–Z, together.
  // Observed Nov 17, 2026: 2 of 193 confirmed answers (about 1%).
  // To trust A–H less, raise this number. 0.56 is close to "no pattern",
  // since 56% of the answer list starts with I–Z.
  const OUTSIDE_SHARE = 0.015;

  // ── P(>N) COLUMNS ─────────────────────────────────────────────────────
  // One column per number: the share of words landing in a bucket bigger
  // than N. Same constant and order as the Python engine.
  const P_THRESHOLDS = [5, 3, 2];

  const ALL_GREEN = 242;                       // 22222 in base 3

  const isAH = (word) => word[0] <= 'h';

  // Letters as numbers 0–25, so scoring compares bytes instead of strings.
  const encode = (word) => Uint8Array.from(word, (c) => c.charCodeAt(0) - 97);

  const left = new Int8Array(26);              // scratch: unmatched letters

  /*
   * Wordle's color rule, for two encoded words. Same two passes as
   * get_pattern() in Python: greens first, then yellows from what is left.
   * Returns the five colors packed into one number 0–242, base 3, first tile
   * most significant (0 gray, 1 yellow, 2 green).
   */
  function patternCode(guess, answer) {
    let code = 0;
    for (let i = 0; i < 5; i++) if (guess[i] !== answer[i]) left[answer[i]]++;
    for (let i = 0; i < 5; i++) {
      let color = 0;
      if (guess[i] === answer[i]) color = 2;
      else if (left[guess[i]] > 0) { color = 1; left[guess[i]]--; }
      code = code * 3 + color;
    }
    for (let i = 0; i < 5; i++) left[answer[i]] = 0;      // reset scratch
    return code;
  }

  const getPattern = (guess, answer) => patternCode(encode(guess), encode(answer));

  // [2,1,0,0,2] → one number, to compare with patternCode().
  const packColors = (colors) => colors.reduce((code, c) => code * 3 + c, 0);

  // The reverse of packColors: 242 → [2,2,2,2,2].
  const unpackColors = (code) => [81, 27, 9, 3, 1].map((place) => Math.floor(code / place) % 3);

  /*
   * "The audition": keep a word only if, had it been the answer, every guess
   * so far would have shown exactly the colors seen.
   * history = [{ word: 'crane', colors: [2,1,2,0,0] }, ...]
   */
  function filterCandidates(words, history) {
    const seen = history.map((h) => [encode(h.word), packColors(h.colors)]);
    return words.filter((w) => {
      const answer = encode(w);
      return seen.every(([guess, code]) => patternCode(guess, answer) === code);
    });
  }

  /*
   * How likely each answer is, relative to the others.
   *   useAH = true : A–H words weigh 1, I–Z words share OUTSIDE_SHARE.
   *   useAH = false: every word weighs 1.
   * This is the ONLY place the A–H idea touches the numbers.
   * Returns a Map (like std::unordered_map<string, double>).
   */
  function makeWeights(answers, useAH, outsideShare = OUTSIDE_SHARE) {
    const inside = answers.filter(isAH).length;
    const outside = answers.length - inside;
    const small = useAH && inside > 0 && outside > 0
      ? (outsideShare * inside) / ((1 - outsideShare) * outside)
      : 1;
    return new Map(answers.map((w) => [w, isAH(w) ? 1 : small]));
  }

  /*
   * Score every word in `guesses` against the words still possible.
   *
   *   win     chance of being right on the NEXT guess after this one:
   *           add up the heaviest word in each bucket / total weight.
   *           With equal weights that is buckets / candidates (Solve%).
   *   buckets how many different color patterns it can produce
   *   worst   words in the biggest bucket
   *   alone   words that end up in a bucket by themselves
   *   p5 …    % of words in a bucket bigger than 5 (one per P_THRESHOLDS)
   *
   * With useAH on, buckets / worst / alone / p count A–H words only, as in the
   * CRANE playbooks. If no A–H word is left they count everything.
   *
   * Best first: win (high), worst (low), alone (high), possible answers,
   * then alphabetical.
   */
  function rankGuesses(guesses, candidates, weights, { useAH = true, topN = 20, answersFirst = true } = {}) {
    const n = candidates.length;
    if (n === 0) return [];
    const codes = candidates.map(encode);
    const weight = Float64Array.from(candidates, (w) => weights.get(w));
    const total = weight.reduce((sum, w) => sum + w, 0);
    const onlyAH = useAH && candidates.some(isAH);
    const counted = candidates.map((w) => !onlyAH || isAH(w));
    const possible = new Set(candidates);
    const nCounted = counted.filter(Boolean).length;

    const heaviest = new Float64Array(243);     // per pattern: top weight
    const count = new Uint16Array(243);         // per pattern: counted words
    const rows = [];

    for (const word of guesses) {
      const guess = encode(word);
      heaviest.fill(0);
      count.fill(0);
      for (let i = 0; i < n; i++) {
        const p = patternCode(guess, codes[i]);
        if (weight[i] > heaviest[p]) heaviest[p] = weight[i];
        if (counted[i]) count[p]++;
      }
      let sum = 0, buckets = 0, worst = 0, alone = 0;
      for (let p = 0; p < 243; p++) {
        sum += heaviest[p];
        if (count[p] === 0) continue;
        buckets++;
        if (count[p] > worst) worst = count[p];
        if (count[p] === 1) alone++;
      }
      const row = { word, sum: Math.round(sum * 1e9), win: sum / total, buckets, worst, alone, possible: possible.has(word) };
      for (const t of P_THRESHOLDS) {
        let big = 0;
        for (let p = 0; p < 243; p++) if (count[p] > t) big += count[p];
        row['p' + t] = (big / nCounted) * 100;
      }
      rows.push(row);
    }

    // Like std::sort with a multi-key comparator. `sum` is rounded so that
    // harmless floating-point noise cannot decide a tie.
    rows.sort((a, b) =>
      b.sum - a.sum || a.worst - b.worst || b.alone - a.alone ||
      (answersFirst ? b.possible - a.possible : 0) ||
      (a.word < b.word ? -1 : 1));
    return rows.slice(0, topN);
  }

  /*
   * Every bucket one guess would make, for the detail panel. Same job as
   * bucket_distribution() in Python: [{ colors, words }, ...], biggest first.
   * With ahFirst on, buckets are ordered by how many A–H words they hold.
   */
  function splitBuckets(word, candidates, ahFirst = false) {
    const guess = encode(word);
    const buckets = new Map();
    for (const w of candidates) {
      const code = patternCode(guess, encode(w));
      if (!buckets.has(code)) buckets.set(code, []);
      buckets.get(code).push(w);
    }
    const inside = (b) => (ahFirst ? b.words.filter(isAH).length : 0);
    return [...buckets].map(([code, words]) => ({ colors: unpackColors(code), words }))
      .sort((a, b) => inside(b) - inside(a) || b.words.length - a.words.length);
  }

  /*
   * Reorder rankGuesses() output by one column, best value first: high for
   * win / buckets / alone, low for worst / p5 / p3 / p2. Ties keep the usual
   * order, because JavaScript's sort is stable (like std::stable_sort).
   */
  function sortRows(rows, column) {
    const direction = column === 'win' || column === 'buckets' || column === 'alone' ? -1 : 1;
    const key = column === 'win' ? 'sum' : column;
    return rows.slice().sort((a, b) => direction * (a[key] - b[key]));
  }

  // One word per line → lowercase 5-letter words, duplicates dropped.
  const parseWordList = (text) =>
    [...new Set(text.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z]{5}$/.test(s)))];

  // Same format as script v2.3: first word on each line, '#' starts a comment.
  const parseUsedAnswers = (text) =>
    [...new Set(text.split(/\r?\n/).map((s) => s.split('#')[0].trim().split(/\s+/)[0].toLowerCase()).filter((s) => /^[a-z]{5}$/.test(s)))];

  const VERSION = 'v1.3.1';                  // must match index.html

  return { VERSION, OUTSIDE_SHARE, P_THRESHOLDS, ALL_GREEN, isAH, encode, patternCode, getPattern, packColors, unpackColors, splitBuckets,
           filterCandidates, makeWeights, rankGuesses, sortRows, parseWordList, parseUsedAnswers };
})();

if (typeof module !== 'undefined') module.exports = Engine;   // lets Node run the tests
