import test from 'node:test';
import assert from 'node:assert/strict';
import { slurCommands, slurredNotes } from './jianpu-slurs.js';
import { EditHistory, extractFragment, noteRef, pasteNotesCommands, selectionSpan } from './jianpu-edit.js';
import { cutCommands, deleteCommands } from './jianpu-tuplets.js';

/** Measures from jianpu text, quarters only: `1 ( 2 la ) | 0 -`; a word after a note is its syllable. */
function docOf(text) {
  const measures = text.split('|').map((part) => {
    const notes = [];
    for (const word of part.trim().split(/\s+/)) {
      const last = notes[notes.length - 1];
      if (word === '(') last.slur_start = true;
      else if (word === ')') last.slur_end = true;
      else if (/^[0-7-]$/.test(word)) notes.push({ symbol: word, is_rest: word === '0', duration: 1, duration_dots: 0, lyrics: {} });
      else last.lyrics = { 1: [word, false] };
    }
    return notes;
  });
  return { sections: [{ time_sig: '4/4', measures }] };
}
const textOf = (notes) => notes.map((n) => [n.symbol, ...(n.slur_end ? [')'] : []), ...(n.slur_start ? ['('] : []),
  ...Object.values(n.lyrics || {}).map((l) => l[0])].join(' ')).join(' ');
const scoreOf = (doc) => doc.sections[0].measures.map(textOf).join(' | ');
/** What the score becomes; and back again after an undo. */
function after(text, commandsOf) {
  const doc = docOf(text);
  const history = new EditHistory(doc);
  const cmds = commandsOf(doc);
  if (!cmds.length) return null;
  assert.ok(history.doGroup(cmds));
  const result = scoreOf(doc);
  history.undo();
  assert.equal(scoreOf(doc), scoreOf(docOf(text)), 'undone');
  return result;
}
/** The palette's slur on the notes at places *from* to *to*, counted through the section. */
const slur = (from, to, on = false) => (doc) => {
  const part = doc.sections[0].measures.flatMap((m, measure) => m.map((note, index) => ({ ref: noteRef(0, measure, index), note })));
  return slurCommands(part.slice(from, to + 1).filter(({ note }) => !note.is_rest && note.symbol !== '-'), on, part);
};
const remove = (...indexes) => (doc) => deleteCommands(doc, indexes.map((i) => noteRef(0, 0, i)).reverse());

test('a slur runs from the first note picked to the last, or to the next one', () => {
  assert.equal(after('1 2 3 4 | 5', slur(1, 4)), '1 2 ( 3 4 | 5 )');
  assert.equal(after('1 - 0 4', slur(0, 0)), '1 ( - 0 4 )');
  assert.equal(after('1 2 0', slur(1, 1)), null, 'nothing after it');
  assert.equal(after('1 la 2 3 lo', slur(0, 1)), '1 ( la 2 ) 3 lo');
  assert.equal(after('1 la 2 3 lo', slur(0, 2)), null, 'a syllable would be under it');
});

test('it takes the place of those it overlaps and joins those it touches', () => {
  assert.equal(after('1 ( 2 3 ) 4', slur(1, 3)), '1 2 ( 3 4 )');
  assert.equal(after('1 ( 2 ) 3 ( 4 )', slur(0, 3)), '1 ( 2 3 4 )');
  assert.equal(after('1 ( 2 ) 3 4', slur(1, 2)), '1 ( 2 ) ( 3 ) 4');
  assert.equal(after('1 ( 2 ) ( 3 ) 4', slur(1, 1, true)), '1 ( 2 ) 3 4', 'taken off again');
});

test('a cut leaves rests for all that was copied, dashes included, and no half of a slur', () => {
  const cut = (m0, i0, m1, i1) => (doc) => cutCommands(doc, 0, selectionSpan(doc, 0, noteRef(0, m0, i0), noteRef(0, m1, i1)));
  assert.equal(after('5 1 - 2', cut(0, 1, 0, 1)), '5 0 0 2');
  assert.equal(after('1 - 0 2 | 3 - 4 - | 5 6 7 0', cut(0, 0, 1, 2)), '0 0 0 0 | 0 0 0 0 | 5 6 7 0');
  assert.equal(after('1 2 ( 3 4 ) | 5', cut(0, 3, 1, 0)), '1 2 3 0 | 0');
});

test('an edit leaves no half of a slur', () => {
  assert.equal(after('1 ( 2 3 ) 4', remove(0)), '2 3 4');
  assert.equal(after('1 ( 2 3 ) 4', remove(1)), '1 ( 3 ) 4');
  assert.equal(after('1 ( 2 ) 3 ( 4 )', remove(1)), '1 3 ( 4 )');
  assert.equal(after('1 ( 2 ) 3 ( 4 )', remove(1, 2)), '1 ( 4 )');
  assert.equal(after('1 ( 2 ) 3', () => [{ type: 'set_rest', ref: noteRef(0, 0, 1) }]), '1 0 3');
  assert.equal(after('1 ( 2 ) 3', () => [{ type: 'set_pitch', ref: noteRef(0, 0, 1), symbol: '5' }]), '1 ( 5 ) 3');
  assert.equal(after('1 ( 2 ) 3', () => [{ type: 'set_lyric', ref: noteRef(0, 0, 1), verse: 1, value: ['la', false] }]), '1 2 la 3');
});

test('what is copied has whole slurs only', () => {
  const copy = (text, from, to) => {
    const doc = docOf(text);
    const got = extractFragment(doc, 0, selectionSpan(doc, 0, from, to));
    return got.aligned ? got.measures.map(textOf).join(' | ') : textOf(got.notes);
  };
  assert.equal(copy('1 ( 2 ) 3 ( 4 )', noteRef(0, 0, 1), noteRef(0, 0, 3)), '2 3 ( 4 )');
  assert.equal(copy('1 2 3 4 ( | 5 ) 6 | 7', noteRef(0, 0, 0), noteRef(0, 0, 3)), '1 2 3 4');
  assert.equal(copy('1 2 3 4 ( | 5 ) 6 | 7', noteRef(0, 0, 0), noteRef(0, 1, 1)), '1 2 3 4 ( | 5 ) 6');
  const { notes } = extractFragment(docOf('4 ( 5 )'), 0, { startMeasure: 0, startIndex: 0, endMeasure: 0, endIndex: 1, aligned: false });
  assert.equal(after('1 ( 2 ) 3', (doc) => pasteNotesCommands(doc, noteRef(0, 0, 1), notes)), '1 4 ( 5 ) 2 3');
});

test('the notes after a slur\'s first take no syllable', () => {
  const doc = docOf('1 ( 2 ) ( 3 | - 4 ) 5');
  assert.deepEqual([...slurredNotes(doc.sections[0])].filter((n) => n.symbol !== '-').map((n) => n.symbol), ['2', '3', '4']);
});
