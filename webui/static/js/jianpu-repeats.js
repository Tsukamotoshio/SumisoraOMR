// jianpu-repeats.js — repeat marks of a score, by measure number (stage 6.2e).
//
// A score has two kinds. What OMR recognised and what the palette adds are not in the
// text but in the file's header: the model carries them as `repeat_barlines`
// ({ measure: { start, end } }) and `volta_brackets` ([{ number, first, last }]), with
// measures counted from 0 in the first part. The words `R{ }` / `A{ | }` of the text are
// in each section's `repeats` ([{ at, token }]), `at` being the measure they stand before.

/** *measure* of *section*, counted from the start of its part. */
export function measureInPart(doc, section, measure) {
  let n = measure;
  for (let i = section; i > 0 && doc.sections[i].opens_part === false; i--) n += doc.sections[i - 1].measures.length;
  return n;
}

const inFirstPart = (doc, section) => doc.sections.slice(1, section + 1).every((s) => s.opens_part === false);

/** The header's marks, as saved with the text. */
export const headerRepeats = (doc) => ({
  repeat_barlines: doc.repeat_barlines || {}, volta_brackets: doc.volta_brackets || [],
});

function barlinesOf(starts, ends) {
  const out = {};
  for (const i of [...new Set([...starts, ...ends])].sort((a, b) => a - b)) {
    out[i] = { start: starts.includes(i), end: ends.includes(i) };
  }
  return out;
}

const flagged = (doc, flag) => Object.entries(headerRepeats(doc).repeat_barlines)
  .filter(([, f]) => f[flag]).map(([i]) => Number(i));

/** The header's marks once a measure has gone in before measure *k* (*delta* 1), or measure *k* out (-1). */
function shiftedHeader(doc, k, delta) {
  if (delta > 0) {
    const move = (i) => (i >= k ? i + 1 : i);
    return {
      repeat_barlines: barlinesOf(flagged(doc, 'start').map(move), flagged(doc, 'end').map(move)),
      volta_brackets: headerRepeats(doc).volta_brackets.map((v) => ({ ...v, first: move(v.first), last: move(v.last) })),
    };
  }
  const count = doc.sections.findIndex((s, i) => i > 0 && s.opens_part !== false);
  const total = doc.sections.slice(0, count < 0 ? undefined : count).reduce((n, s) => n + s.measures.length, 0);
  const starts = flagged(doc, 'start');
  const ends = flagged(doc, 'end');
  const alone = starts.includes(k) && ends.includes(k);   // 反复的就是这一小节：整对去掉
  // 删掉的小节带着 `|:` 就由后一小节接，带着 `:|` 就由前一小节接
  const from = (i) => (i > k ? i - 1 : i);
  const to = (i) => (i >= k ? i - 1 : i);
  return {
    repeat_barlines: barlinesOf(
      starts.filter((i) => !(alone && i === k)).map(from).filter((i) => i < total - 1),
      ends.filter((i) => !(alone && i === k)).map(to).filter((i) => i >= 0)),
    volta_brackets: headerRepeats(doc).volta_brackets
      .map((v) => ({ ...v, first: from(v.first), last: to(v.last) })).filter((v) => v.first <= v.last),
  };
}

/** How many pairs of repeat words have nothing in them. A text may come with some: `A{ 1 1 1 1 | }`. */
const emptyPairs = (words) => words.filter((w, i) => (
  i > 0 && w.at === words[i - 1].at && words[i - 1].token !== '}' && !w.token.endsWith('{'))).length;

/** A section's own words likewise; null when that would leave a pair with nothing in it. */
function shiftedWords(words, k, delta) {
  // 插在某处时，恰好在那里的 R{ 让到新小节后面，其余留在前面：`} A{` 之间不能隔着小节
  const out = words.map((w) => ({
    ...w, at: w.at > k || (delta > 0 && w.at === k && w.token.startsWith('R')) ? w.at + delta : w.at,
  }));
  return emptyPairs(out) > emptyPairs(words) ? null : out;
}

/**
 * Keeps the repeat marks on their notes when a measure goes in before (*delta* 1) or out at (-1) *at*. Call
 * it before the measures change. Returns the marks to put in place, or null when the measure cannot go.
 */
export function shiftRepeats(doc, at, delta) {
  const words = shiftedWords(doc.sections[at.section].repeats || [], at.measure, delta);
  if (!words) return null;
  return {
    header: inFirstPart(doc, at.section)
      ? shiftedHeader(doc, measureInPart(doc, at.section, at.measure), delta) : headerRepeats(doc),
    words,
  };
}

/** Puts *marks* (of shiftRepeats) in place and returns those that were there. */
export function putRepeats(doc, section, marks) {
  const sect = doc.sections[section];
  const before = { header: headerRepeats(doc), words: sect.repeats || [] };
  Object.assign(doc, marks.header);
  if (sect.repeats || marks.words.length) sect.repeats = marks.words;
  return before;
}

// ── 调色板的条目 ─────────────────────────────────────────────────────────────
// *span*：选区盖住的小节 { first, last }，按声部从头数。

/** Whether the selected measures carry the asked barlines: a `|:` before the first, a `:|` after the last. */
export function hasRepeat(doc, span, { start, end }) {
  const bars = headerRepeats(doc).repeat_barlines;
  return (!start || !!(bars[span.first] && bars[span.first].start)) && (!end || !!(bars[span.last] && bars[span.last].end));
}

/** The header's marks with those barlines put there, or taken off. */
export function withRepeat(doc, span, { start, end }, on) {
  const set = (list, i) => (on ? [...list, i] : list.filter((j) => j !== i));
  return {
    ...headerRepeats(doc),
    repeat_barlines: barlinesOf(
      start ? set(flagged(doc, 'start'), span.first) : flagged(doc, 'start'),
      end ? set(flagged(doc, 'end'), span.last) : flagged(doc, 'end')),
  };
}

const overlaps = (v, span) => v.first <= span.last && v.last >= span.first;

/** Whether the selection is in an ending numbered *number*. */
export const hasEnding = (doc, span, number) => (
  headerRepeats(doc).volta_brackets.some((v) => String(v.number) === number && overlaps(v, span)));

/** The header's marks with that ending over the selected measures, in place of any there; or with it taken off. */
export function withEnding(doc, span, number, on) {
  const rest = headerRepeats(doc).volta_brackets.filter((v) => !overlaps(v, span) || (!on && String(v.number) !== number));
  return {
    ...headerRepeats(doc),
    volta_brackets: on
      ? [...rest, { number, first: span.first, last: span.last }].sort((a, b) => a.first - b.first) : rest,
  };
}
