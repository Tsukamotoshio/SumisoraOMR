// jianpu-tuplets.js — tuplets in the edit model (stage 7.1). Pure.
//
// Every note of a tuplet carries its number (`tuplet: 3`), the last one `tuplet_end`; `duration` stays
// as written, as in core/config.py's JianpuNote. A tuplet keeps its time whatever is typed into it:
// notes in it are replaced in place, not made longer or shorter, and it is deleted as a whole.

/** How many notes' time a tuplet of *number* takes; same rule as core/config.py's tuplet_fit. */
export function tupletFit(number) {
  let power = 2;
  while (power < number) power *= 2;
  return power === number ? number * 3 / 2 : power / 2;
}

/** How long a note sounds, in quarters. */
export function quarters(note) {
  const written = note.duration || 0;
  return note.tuplet ? written * tupletFit(note.tuplet) / note.tuplet : written;
}

const sings = (note) => !note.is_rest && note.symbol !== '-';

/** The tuplet the note at *index* is in, as { first, last }; null when it is in none. */
export function tupletAt(measure, index) {
  if (!measure[index] || !measure[index].tuplet) return null;
  let first = index;
  let last = index;
  while (first > 0 && measure[first - 1].tuplet && !measure[first - 1].tuplet_end) first -= 1;
  while (!measure[last].tuplet_end && measure[last + 1] && measure[last + 1].tuplet) last += 1;
  return { first, last };
}

/** Copies of notes *from* to *to* of a measure; those of a tuplet that is not all among them are in none any more. */
export function cutNotes(measure, from, to) {
  return measure.slice(from, to + 1).map((note, i) => {
    const group = tupletAt(measure, from + i);
    return group && (group.first < from || group.last > to) ? { ...note, tuplet: 0, tuplet_end: false } : { ...note };
  });
}

/** The rest that takes *note*'s place in a tuplet: its length, none of what only a note carries. */
export function restFor({ duration, duration_dots, tuplet = 0, tuplet_end = false }) {
  return { symbol: '0', accidental: '', upper_dots: 0, lower_dots: 0, duration, duration_dots, midi: null, is_rest: true,
    lyrics: {}, dynamic: '', hairpin_start: '', hairpin_end: false, tuplet, tuplet_end };
}

/** The commands that delete the notes at *refs*: in a tuplet they become rests, unless all it has goes. */
export function deleteCommands(doc, refs) {
  const cmds = [];
  const gone = new Set();
  const key = (section, measure, index) => `${section}/${measure}/${index}`;
  const picked = new Set(refs.map((r) => key(r.section, r.measure, r.index)));
  for (const ref of refs) {
    const measure = doc.sections[ref.section].measures[ref.measure];
    const group = tupletAt(measure, ref.index);
    if (!group) { cmds.push({ type: 'delete_note', ref }); continue; }
    const at = (index) => key(ref.section, ref.measure, index);
    const members = measure.slice(group.first, group.last + 1).map((note, i) => ({ note, index: group.first + i }));
    if (!members.every(({ note, index }) => !sings(note) || picked.has(at(index)))) cmds.push({ type: 'restore_note', ref, note: restFor(measure[ref.index]) });
    else if (!gone.has(at(group.first))) {
      gone.add(at(group.first));
      for (const { index } of members) cmds.push({ type: 'delete_note', ref: { ...ref, index } });
    }
  }
  return cmds;
}

/** The commands that cut *span* (see selectionSpan) of a section: rests take the place of all it holds. */
export function cutCommands(doc, section, span) {
  return doc.sections[section].measures.slice(span.startMeasure, span.endMeasure + 1).flatMap((measure, i) => {
    const m = span.startMeasure + i;
    const from = m === span.startMeasure ? span.startIndex : 0;
    const to = m === span.endMeasure ? span.endIndex : measure.length - 1;
    return measure.slice(from, to + 1).map((note, k) => ({ note, index: from + k })).filter(({ note }) => !note.is_rest)
      .map(({ note, index }) => ({ type: 'restore_note', ref: { section, measure: m, index }, note: restFor(note) }));
  });
}

/** *span* (see selectionSpan) widened to the rests of the tuplets it holds every note of. */
export function withTupletRests(measures, span) {
  const head = measures[span.startMeasure];
  const tail = measures[span.endMeasure];
  const before = tupletAt(head, span.startIndex);
  const after = tupletAt(tail, span.endIndex);
  // 选区的一头落在一组连音里：这一组在选区外的都是休止，才把它们带上
  const outside = (measure, m, group) => measure.slice(group.first, group.last + 1).filter((_, i) => {
    const index = group.first + i;
    return (m === span.startMeasure && index < span.startIndex) || (m === span.endMeasure && index > span.endIndex);
  });
  const whole = (measure, m, group) => group && !outside(measure, m, group).some(sings);
  return {
    ...span,
    startIndex: whole(head, span.startMeasure, before) ? before.first : span.startIndex,
    endIndex: whole(tail, span.endMeasure, after) ? after.last : span.endIndex,
  };
}

const PLAIN = [0.125, 0.25, 0.5, 1, 2, 4];
const near = (value) => PLAIN.find((p) => Math.abs(p - value) < 1e-9);

/**
 * The commands that make a triplet of the notes from *from* to *to*, with the rests and dashes between and
 * the dashes that lengthen the last: notes worth three plain ones are bracketed as they are, a single note
 * of a plain length is split into itself and two rests. None when they are neither, or not in one measure.
 */
export function tripletCommands(doc, from, to) {
  if (from.section !== to.section || from.measure !== to.measure) return [];
  const measure = doc.sections[from.section].measures[from.measure];
  let last = to.index;
  while (measure[last + 1] && measure[last + 1].symbol === '-') last += 1;
  const notes = measure.slice(from.index, last + 1);
  if (notes.some((n) => n.tuplet)) return [];
  const total = notes.reduce((sum, n) => sum + n.duration, 0);
  const ref = (i) => ({ ...from, index: from.index + i });
  const mark = (list) => list.map((n, i) => ({ ...n, tuplet: 3, tuplet_end: i === list.length - 1 }));
  if (notes.length > 1 && near(total / 3)) {
    return mark(notes).map((note, i) => ({ type: 'restore_note', ref: ref(i), note }));
  }
  const unit = near(total / 2);
  if (from.index !== to.index || !unit) return [];
  const rest = restFor(notes[0]);
  const dash = { ...rest, symbol: '-', is_rest: false };
  // 二分音符以上写成"一拍加横线"，与解析出来的形状一致
  const spelled = (note) => [{ ...note, duration: Math.min(unit, 1), duration_dots: 0 },
    ...Array.from({ length: Math.max(unit, 1) - 1 }, () => ({ ...dash, duration: 1, duration_dots: 0 }))];
  return mark([...spelled(notes[0]), ...spelled(rest), ...spelled(rest)]).map((note, i) => (
    { type: i < notes.length ? 'restore_note' : 'insert_note', ref: ref(i), note }));
}

/** The commands that take the tuplets of the notes at *refs* apart: the notes stay, as long as they are written. */
export function plainCommands(doc, refs) {
  const cmds = [];
  const done = new Set();
  for (const ref of refs) {
    const measure = doc.sections[ref.section].measures[ref.measure];
    const group = tupletAt(measure, ref.index);
    if (!group || done.has(measure[group.first])) continue;
    done.add(measure[group.first]);
    for (let index = group.first; index <= group.last; index++) {
      cmds.push({ type: 'restore_note', ref: { ...ref, index }, note: { ...measure[index], tuplet: 0, tuplet_end: false } });
    }
  }
  return cmds;
}
