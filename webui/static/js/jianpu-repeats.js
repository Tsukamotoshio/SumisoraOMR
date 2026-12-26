// jianpu-repeats.js — repeat marks of a score, by measure number (stage 6.2e).
//
// A score has two kinds. What OMR recognised and what the palette adds are not in the
// text but in the file's header: the model carries them as `repeat_barlines`
// ({ measure: { start, end } }) and `volta_brackets` ([{ number, first, last }]), with
// measures counted from 0 in the first part. The words `R{ }` / `A{ | }` of the text are
// in each section's `repeats` ([{ at, token }]), `at` being the measure they stand before.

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
  const total = doc.sections[0].measures.length;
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

/** What an entry of `changes` changes: 'meter', 'key' or 'tempo' (core/config.py has the same). */
export const changeKind = ({ token }) => (token.startsWith('4=') ? 'tempo' : token.includes('=') ? 'key' : 'meter');

/** Whether a change may stand before *measure*: not inside a repeat, nor between `}` and `A{`, which jianpu-ly takes as one. */
export function mayChangeAt(section, measure) {
  const words = (section.repeats || []).filter((w) => w.at < measure || (w.at === measure && w.token === '}'));
  const open = words.reduce((n, w) => n + (w.token === '}' ? -1 : w.token.endsWith('{') ? 1 : 0), 0);
  return open === 0 && !(section.repeats || []).some((w) => w.at === measure && w.token === 'A{');
}

const ALL_KINDS = ['meter', 'key', 'tempo'];

/** A section's *changes* in order, without those of *kinds* that change nothing or are replaced at the same measure. */
function settled(doc, section, changes, kinds = ALL_KINDS) {
  const inForce = { meter: String(section.time_sig).split(',')[0], key: doc.key_header, tempo: `4=${doc.tempo}` };
  return changes.filter((c, i) => {
    const kind = changeKind(c);
    if (!kinds.includes(kind)) return true;
    if (changes.slice(i + 1).some((d) => d.at === c.at && changeKind(d) === kind) || inForce[kind] === c.token) return false;
    inForce[kind] = c.token;
    return true;
  });
}

/** The meter, key and tempo *measure* of a section is in, as they are written; a tempo not given is `4=0`. */
export function inForceAt(doc, at) {
  const { time_sig: meter, changes = [] } = doc.sections[at.section];
  const out = { meter: String(meter).split(',')[0], key: doc.key_header, tempo: '4=0' };
  if (doc.tempo) out.tempo = `4=${doc.tempo}`;
  // 速度全曲共用，写在第一个声部
  for (const c of [...changes, ...(doc.sections[0].changes || []).filter((d) => changeKind(d) === 'tempo')]) {
    if (c.at <= at.measure) out[changeKind(c)] = c.token;
  }
  return out;
}

/**
 * The commands that make *wanted* (tokens by kind, some or all of 'meter', 'key', 'tempo') hold from
 * *measure* on, in every part. What was in force there anyway needs no change, so the one there goes;
 * without *wanted*, all of them.
 */
export function changeCommands(doc, measure, wanted) {
  const kinds = wanted ? Object.keys(wanted) : ALL_KINDS;
  if (measure === 0) {
    const [, pickup] = String(doc.sections[0].time_sig).split(',');
    return kinds.map((kind) => (kind === 'meter' ? { type: 'set_time_sig', value: wanted.meter + (pickup ? `,${pickup}` : '') }
      : kind === 'key' ? { type: 'set_doc_field', field: 'key_header', value: wanted.key }
        : { type: 'set_doc_field', field: 'tempo', value: Number(wanted.tempo.slice(2)) }));
  }
  return doc.sections.flatMap((section, i) => {
    const mine = kinds.filter((kind) => measure < section.measures.length && (kind !== 'tempo' || i === 0));
    const { changes = [] } = section;
    const kept = changes.filter((c) => c.at !== measure || !mine.includes(changeKind(c)));
    const put = mine.filter((kind) => wanted && wanted[kind] !== '4=0').map((kind) => ({ at: measure, token: wanted[kind] }));
    const value = settled(doc, section, [...kept, ...put].sort((a, b) => a.at - b.at), mine);
    return JSON.stringify(value) === JSON.stringify(changes) ? [] : [{ type: 'set_changes', at: { section: i }, value }];
  });
}

/**
 * A section's meter, key and tempo changes likewise. A measure put in where one stands comes before it. Once a
 * measure is out, those left without a measure of their own, or changing nothing, go too.
 */
function shiftedChanges(doc, { section, measure }, delta) {
  const { changes = [], measures } = doc.sections[section];
  if (delta > 0) return changes.map((c) => ({ ...c, at: c.at >= measure ? c.at + 1 : c.at }));
  const moved = changes.map((c) => ({ ...c, at: c.at > measure ? c.at - 1 : c.at }));
  return settled(doc, doc.sections[section], moved.filter((c) => c.at < measures.length - 1));
}

/**
 * True when taking *measure* out would leave a part opening with a change: that belongs
 * in its header then, where a pickup and the other parts have a say.
 */
export function changeWouldOpen(section, measure) {
  return measure === 0 && (section.changes || []).some((c) => c.at === 1);
}

/**
 * Keeps the repeat marks and changes on their notes when a measure goes in before (*delta* 1) or out at (-1) *at*. Call
 * it before the measures change. Returns the marks to put in place, or null when the measure cannot go.
 */
export function shiftRepeats(doc, at, delta) {
  const words = shiftedWords(doc.sections[at.section].repeats || [], at.measure, delta);
  if (!words) return null;
  return {
    header: at.section === 0 ? shiftedHeader(doc, at.measure, delta) : headerRepeats(doc),
    words,
    changes: shiftedChanges(doc, at, delta),
  };
}

/** Puts *marks* (of shiftRepeats) in place and returns those that were there. */
export function putRepeats(doc, section, marks) {
  const sect = doc.sections[section];
  const before = { header: headerRepeats(doc), words: sect.repeats || [], changes: sect.changes || [] };
  Object.assign(doc, marks.header);
  if (sect.repeats || marks.words.length) sect.repeats = marks.words;
  if (sect.changes || marks.changes.length) sect.changes = marks.changes;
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
