import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteCommands, plainCommands, quarters, tripletCommands, tupletAt, tupletFit } from './jianpu-tuplets.js';
import { EditHistory, enterNoteCommands, extractFragment, noteRef, orderBatch, pasteNotesCommands, selectionSpan } from './jianpu-edit.js';
import { positionOf, soundingLength } from './jianpu-status.js';

const VALUE = { '': 1, q: 0.5, s: 0.25, d: 0.125 };
/** One measure from jianpu text: `3[ q1 q0 q2 ] 5 - 6.` */
function docOf(text) {
  const notes = [];
  let tuplet = 0;
  for (const word of text.split(' ')) {
    if (word === ']') { notes[notes.length - 1].tuplet_end = true; tuplet = 0; continue; }
    if (word.endsWith('[')) { tuplet = parseInt(word, 10); continue; }
    const [, prefix, symbol, dot] = /^([qsd]?)([0-7-])(\.?)$/.exec(word);
    notes.push({ symbol, is_rest: symbol === '0', duration: VALUE[prefix] * (dot ? 1.5 : 1), duration_dots: dot ? 1 : 0, tuplet, tuplet_end: false });
  }
  return { sections: [{ time_sig: '4/4', measures: [notes] }] };
}
function textOf(notes) {
  const out = [];
  notes.forEach((n, i) => {
    if (n.tuplet && !(i && notes[i - 1].tuplet && !notes[i - 1].tuplet_end)) out.push(`${n.tuplet}[`);
    const base = n.duration_dots ? n.duration / 1.5 : n.duration;
    out.push(`${Object.keys(VALUE).find((k) => VALUE[k] === base)}${n.symbol}${n.duration_dots ? '.' : ''}`);
    if (n.tuplet_end) out.push(']');
  });
  return out.join(' ');
}
const measureOf = (doc) => textOf(doc.sections[0].measures[0]);
const at = (index) => noteRef(0, 0, index);
/** What the measure becomes; and back again after an undo. */
function after(text, commandsOf) {
  const doc = docOf(text);
  const history = new EditHistory(doc);
  const cmds = commandsOf(doc);
  if (!cmds || !cmds.length) return null;
  assert.ok(history.doGroup(cmds));
  const result = measureOf(doc);
  history.undo();
  assert.equal(measureOf(doc), text);
  return result;
}

test('a note of a tuplet sounds shorter than it is written', () => {
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8, 9].map(tupletFit), [3, 2, 6, 4, 4, 4, 12, 8]);
  assert.equal(quarters({ duration: 0.5, tuplet: 3 }), 1 / 3);
  assert.equal(quarters({ duration: 0.5 }), 0.5);
});

test('the status bar counts beats as they sound', () => {
  const [section] = docOf('3[ q1 q2 q3 ] 4').sections;
  assert.equal(positionOf(section, at(3)).beat, 2);
  assert.ok(Math.abs(soundingLength(section, at(1)) - 1 / 3) < 1e-9);
});

test('neighbouring tuplets are told apart', () => {
  const [notes] = docOf('1 3[ q1 q2 q3 ] 3[ q4 q5 q6 ]').sections[0].measures;
  assert.equal(tupletAt(notes, 0), null);
  assert.deepEqual(tupletAt(notes, 2), { first: 1, last: 3 });
  assert.deepEqual(tupletAt(notes, 4), { first: 4, last: 6 });
});

test('triplet: notes worth three equal values are bracketed as they are', () => {
  const make = (text, from, to) => after(text, (doc) => tripletCommands(doc, at(from), at(to)));
  assert.equal(make('q1 q2 q3 4', 0, 2), '3[ q1 q2 q3 ] 4');
  assert.equal(make('1 q2 4', 0, 1), '3[ 1 q2 ] 4');
  assert.equal(make('1 q1 q0 q3', 1, 3), '1 3[ q1 q0 q3 ]');
  assert.equal(make('1 - 2 - 3 -', 0, 4), '3[ 1 - 2 - 3 - ]');
  assert.equal(make('q1 q2 3', 0, 1), null);
  assert.equal(make('3[ q1 q2 q3 ] q4 q5 q6', 2, 4), null);
});

test('triplet: a single plain note is split into itself and two rests', () => {
  const make = (text, index) => after(text, (doc) => tripletCommands(doc, at(index), at(index)));
  assert.equal(make('5 1 6', 1), '5 3[ q1 q0 q0 ] 6');
  assert.equal(make('1 - 6', 0), '3[ 1 0 0 ] 6');
  assert.equal(make('1 - - -', 0), '3[ 1 - 0 - 0 - ]');
  assert.equal(make('1. q6', 0), null);
  assert.equal(make('d1 q6', 0), null);
});

test('triplet: taken apart, the notes stay as written', () => {
  assert.equal(after('3[ q1 q2 q3 ] 3[ q4 q5 q6 ] 1', (doc) => plainCommands(doc, [at(1), at(2)])), 'q1 q2 q3 3[ q4 q5 q6 ] 1');
});

test('deleting: part of a tuplet leaves rests, all its notes take it away', () => {
  const del = (text, ...indexes) => after(text, (doc) => orderBatch(deleteCommands(doc, indexes.map(at))));
  assert.equal(del('3[ q1 q2 q3 ] 4', 1), '3[ q1 q0 q3 ] 4');
  assert.equal(del('3[ q1 q2 q3 ] 4', 0, 1, 2), '4');
  assert.equal(del('3[ q0 q2 q3 ] 4 5', 1, 2, 3), '5');
  assert.equal(del('3[ q1 q2 q3 ] 4 5', 2, 3), '3[ q1 q2 q0 ] 5');
});

test('typing into a tuplet replaces the slot, elsewhere it leaves tuplets alone', () => {
  const type = (text, index) => after(text, (doc) => enterNoteCommands(doc, at(index),
    { symbol: '7', is_rest: false, duration: 1, duration_dots: 0 }));
  assert.equal(type('3[ q1 q0 q0 ] 4', 2), '3[ q1 q0 q7 ] 4');
  const doc = docOf('3[ q1 q2 q3 ] 4');
  Object.assign(doc.sections[0].measures[0][1], { dynamic: 'f', lyrics: { 1: ['la', false] } });
  const [{ note }] = enterNoteCommands(doc, at(1), { symbol: '7', duration: 1, lyrics: {} });
  assert.deepEqual([note.symbol, note.dynamic, note.lyrics, note.duration], ['7', 'f', { 1: ['la', false] }, 0.5]);
  assert.equal(type('0 3[ q0 q0 q0 ] 4', 0), '7 3[ q0 q0 q0 ] 4');
  assert.equal(type('1 q0 3[ q0 q0 q0 ]', 1), '1 7 3[ q0 q0 q0 ]');
});

test('copying takes a tuplet whole or its notes plain, and pasting does not go into one', () => {
  const copy = (text, from, to) => {
    const doc = docOf(text);
    return extractFragment(doc, 0, selectionSpan(doc, 0, at(from), at(to))).notes;
  };
  assert.equal(textOf(copy('1 3[ q0 q1 q2 ] 5', 2, 3)), '3[ q0 q1 q2 ]');
  assert.equal(textOf(copy('1 3[ q1 q2 q3 ] 5', 2, 4)), 'q2 q3 5');
  assert.equal(textOf(copy('5 3[ q0 q1 q2 ] 6', 2, 2)), 'q1');
  assert.equal(textOf(copy('5 3[ q1 q2 q0 ] 6', 2, 2)), 'q2');
  const triplet = copy('1 3[ q1 q2 q3 ] 5', 1, 3);
  assert.equal(after('0 5', (doc) => pasteNotesCommands(doc, at(0), triplet)), '3[ q1 q2 q3 ] 5');
  assert.equal(after('3[ q4 q5 q6 ] 5', (doc) => pasteNotesCommands(doc, at(0), triplet)), '3[ q1 q2 q3 ] 3[ q4 q5 q6 ] 5');
  assert.equal(pasteNotesCommands(docOf('3[ q4 q5 q6 ] 5'), at(1), triplet), null);
});
