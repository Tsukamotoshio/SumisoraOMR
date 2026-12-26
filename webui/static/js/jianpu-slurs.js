// jianpu-slurs.js — slurs in the edit model (stage 7.2). Pure.
//
// The first note of a slur carries `slur_start`, the last one `slur_end`; a note may end one and begin the
// next. As in core/notation/jianpu/parser.py they are paired within a section and never nested, and the
// notes after the first take no syllable. Editing notes does not look after that: slurFixes() does.

const sings = (note) => !note.is_rest && note.symbol !== '-';
const hasWords = (note) => Object.keys(note.lyrics || {}).length > 0;

/** The slurs of *notes* that hold together, as [{ first, last }]; of two that overlap, the one begun later. */
function slursOf(notes) {
  const slurs = [];
  let first = -1;
  notes.forEach((note, i) => {
    if (!sings(note)) return;
    if (hasWords(note)) first = -1;
    if (note.slur_end && first >= 0) { slurs.push({ first, last: i }); first = -1; }
    if (note.slur_start) first = i;
  });
  return slurs;
}

/** *notes* carrying *slurs* and no other, untouched ones as they are. */
function withSlurs(notes, slurs) {
  const starts = new Set(slurs.map((s) => s.first));
  const ends = new Set(slurs.map((s) => s.last));
  return notes.map((note, i) => (!!note.slur_start === starts.has(i) && !!note.slur_end === ends.has(i) ? note
    : { ...note, slur_start: starts.has(i), slur_end: ends.has(i) }));
}

/** *notes* without the slurs that have lost an end. */
export const wholeSlurs = (notes) => withSlurs(notes, slursOf(notes));

const changes = (pairs, after) => pairs.flatMap(({ ref, note }, i) => (
  after[i] === note ? [] : [{ type: 'restore_note', ref, note: after[i] }]));

/** The commands that take out the slurs an edit has left without an end, on a rest, or over a syllable. */
export function slurFixes(doc) {
  return (doc.sections || []).flatMap((s, section) => {
    const pairs = (s.measures || []).flatMap((m, measure) => m.map((note, index) => ({ ref: { section, measure, index }, note })));
    return changes(pairs, wholeSlurs(pairs.map((p) => p.note)));
  });
}

/** The notes a slur has begun before: they take no syllable (primitives.lyric_target_notes). */
export function slurredNotes(section) {
  const notes = (section.measures || []).flat();
  return new Set(slursOf(notes).flatMap(({ first, last }) => notes.slice(first + 1, last + 1)));
}

/**
 * The commands of the palette's slur: from the first picked note to the last, or from a single one to the
 * next, in place of those it overlaps; *on*, the slur beginning on the first is taken off. *part* is every
 * { ref, note } of the section. None when a later note has a syllable, or there is no later note.
 */
export function slurCommands(picked, on, part) {
  const notes = part.map((p) => p.note);
  const first = notes.indexOf(picked[0].note);
  const slurs = slursOf(notes);
  if (on) return changes(part, withSlurs(notes, slurs.filter((s) => s.first !== first)));
  const last = picked.length > 1 ? notes.indexOf(picked[picked.length - 1].note)
    : notes.findIndex((note, i) => i > first && sings(note));
  if (last <= first || !sings(notes[first]) || !sings(notes[last]) || notes.slice(first + 1, last + 1).some(hasWords)) return [];
  return changes(part, withSlurs(notes, [...slurs.filter((s) => s.last <= first || s.first >= last), { first, last }]));
}
