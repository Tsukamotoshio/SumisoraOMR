import test from 'node:test';
import assert from 'node:assert/strict';
import { PALETTE } from './palette.js';
import { DYNAMIC_MARKS } from './jianpu-lint.js';
import { EditHistory } from './jianpu-edit.js';

const item = (id) => PALETTE.flatMap((g) => g.items).find((i) => i.id === id);
const note = (over = {}) => ({ symbol: '1', is_rest: false, duration: 1, dynamic: '', hairpin_start: '', hairpin_end: false, ...over });
const docOf = (...notes) => ({ sections: [{ measures: [notes] }] });
const picked = (doc, n) => Array.from({ length: n }, (_, index) => (
  { ref: { section: 0, measure: 0, index }, note: doc.sections[0].measures[0][index] }));
const apply = (doc, id, count, on = false, from = 0) => {
  const history = new EditHistory(doc);
  const all = picked(doc, doc.sections[0].measures[0].length);
  assert.ok(history.doGroup(item(id).commands(all.slice(from, from + count), on, all)));
  return history;
};
/** One note per word: `<`, `>`, `!`, a dynamic, any of them together (`!>`), or `.` for none. */
const line = (text) => docOf(...text.split(' ').map((w) => note({
  hairpin_start: (/[<>]/.exec(w) || [''])[0], hairpin_end: w.includes('!'), dynamic: (/[a-z]+/.exec(w) || [''])[0] })));
const marks = (doc) => doc.sections[0].measures[0].map((n) => (
  `${n.hairpin_end ? '!' : ''}${n.dynamic}${n.hairpin_start}` || '.')).join(' ');

test('every entry can be told apart, shown and applied', () => {
  const all = PALETTE.flatMap((g) => g.items);
  assert.equal(new Set(all.map((i) => i.id)).size, all.length);
  for (const i of all) {
    assert.ok(i.face);
    const part = picked(docOf(note(), note()), 2);
    const where = { doc: docOf(note()), span: { first: 0, last: 0 } };
    assert.equal(i.isOn(note(), note(), note(), where), false, i.id);
    assert.ok(i.commands(part.slice(0, 1), false, part, where).length > 0, i.id);
  }
});

test('the palette offers every dynamic LilyPond knows', () => {
  assert.deepEqual(PALETTE[0].items.map((i) => i.face), [...DYNAMIC_MARKS]);
});

test('a dynamic goes on every selected note, and one undo takes it off again', () => {
  const doc = docOf(note(), note({ dynamic: 'p' }), note({ dynamic: 'f' }));   // the last has it already
  const history = apply(doc, 'dyn-f', 3);
  assert.deepEqual(doc.sections[0].measures[0].map((n) => n.dynamic), ['f', 'f', 'f']);
  history.undo();
  assert.deepEqual(doc.sections[0].measures[0].map((n) => n.dynamic), ['', 'p', 'f']);
});

test('an entry the note carries takes itself off', () => {
  const doc = docOf(note({ dynamic: 'f' }));
  assert.equal(item('dyn-f').isOn(doc.sections[0].measures[0][0]), true);
  apply(doc, 'dyn-f', 1, true);
  assert.equal(doc.sections[0].measures[0][0].dynamic, '');
});

test('a mark goes on the selected notes that lack it, and off those that have it', () => {
  const doc = docOf(note({ articulations: ['accent'] }), note({ articulations: ['fermata'] }), note());
  const notes = doc.sections[0].measures[0];
  apply(doc, 'accent', 3);
  assert.deepEqual(notes.map((n) => n.articulations.join(' ')), ['accent', 'accent fermata', 'accent']);
  apply(doc, 'accent', 2, true);
  assert.deepEqual(notes.map((n) => n.articulations.join(' ')), ['', 'fermata', 'accent']);
});

test('a hairpin runs from the first selected note to the last', () => {
  const doc = docOf(note(), note({ hairpin_start: '>' }), note({ hairpin_end: true }), note());
  apply(doc, 'cresc', 4);
  const notes = doc.sections[0].measures[0];
  assert.deepEqual(notes.map((n) => n.hairpin_start), ['<', '', '', '']);
  assert.deepEqual(notes.map((n) => n.hairpin_end), [false, false, false, true]);
  apply(doc, 'cresc', 4, true);
  assert.deepEqual(notes.map((n) => [n.hairpin_start, n.hairpin_end]), Array(4).fill(['', false]));
});

test('on one note a hairpin only starts', () => {
  const doc = docOf(note(), note());
  apply(doc, 'dim', 1);
  const notes = doc.sections[0].measures[0];
  assert.equal(notes[0].hairpin_start, '>');
  assert.equal(notes[0].hairpin_end, false);
});

test('taking a hairpin off takes its own end along and leaves the others alone', () => {
  for (const [before, count, after] of [
    ['< . . !> . . !', 7, '. . . > . . !'],
    ['< . ! . > . . !', 6, '. . . . > . . !'],
    ['< . . !', 1, '. . . .'],
    ['< . . !', 3, '. . . .'],
    ['< . f . !', 1, '. . f . !'],
  ]) {
    const doc = line(before);
    apply(doc, 'cresc', count, true);
    assert.equal(marks(doc), after, before);
  }
});

test('a new hairpin leaves no end without a start behind', () => {
  for (const [before, from, count, after] of [
    ['. . . > . . !', 0, 5, '< . . . ! . .'],
    ['> . . . . !', 2, 2, '> . < ! . .'],
    ['. . . !> . !', 0, 4, '< . . !> . !'],
    ['> . . !', 0, 3, '< . ! .'],
    ['> . !', 0, 1, '< . !'],
  ]) {
    const doc = line(before);
    apply(doc, 'cresc', count, false, from);
    assert.equal(marks(doc), after, before);
  }
});

test('an end written on a rest goes with its hairpin', () => {
  const doc = line('< . !');
  Object.assign(doc.sections[0].measures[0][2], { symbol: '0', is_rest: true });
  apply(doc, 'cresc', 2, true);
  assert.equal(marks(doc), '. . .');
});

test('an end goes on the last selected note only', () => {
  const doc = line('< . . .');
  apply(doc, 'hairpin-end', 4);
  assert.equal(marks(doc), '< . . !');
});
