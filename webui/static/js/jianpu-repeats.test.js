import test from 'node:test';
import assert from 'node:assert/strict';
import { EditHistory } from './jianpu-edit.js';
import { hasEnding, hasRepeat, headerRepeats, measureInPart, withEnding, withRepeat } from './jianpu-repeats.js';

const note = (symbol) => ({ symbol, is_rest: false, duration: 4 });
const section = (n, over = {}) => ({ time_sig: '4/4', measures: Array.from({ length: n }, (_, i) => [note(String(i + 1))]), ...over });
/** Marks as `1S 2E 1-2:1.`: measure and flags, or first-last:number. */
const docOf = (marks, ...sections) => {
  const doc = { sections, repeat_barlines: {}, volta_brackets: [] };
  for (const w of marks.split(' ').filter(Boolean)) {
    const [, first, last, number] = /^(\d+)-(\d+):(\d+)$/.exec(w) || [];
    if (number) doc.volta_brackets.push({ number, first: Number(first), last: Number(last) });
    else doc.repeat_barlines[parseInt(w, 10)] = { start: w.includes('S'), end: w.includes('E') };
  }
  return doc;
};
const marksOf = (doc) => [
  ...Object.entries(headerRepeats(doc).repeat_barlines).map(([i, f]) => `${i}${f.start ? 'S' : ''}${f.end ? 'E' : ''}`),
  ...headerRepeats(doc).volta_brackets.map((v) => `${v.first}-${v.last}:${v.number}`)].join(' ');
const edit = (doc, type, measure, sectionIndex = 0) => {
  const before = structuredClone(doc);
  const history = new EditHistory(doc);
  const done = history.do({ type, at: { section: sectionIndex, measure }, notes: [note('0')] });
  if (done) {
    const after = structuredClone(doc);
    history.undo();
    assert.deepEqual(doc, before, 'undo');
    history.redo();
    assert.deepEqual(doc, after, 'redo');
  }
  return done;
};

test('marks keep to their notes when a measure goes in', () => {
  for (const [at, want] of [[0, '2S 4E 4-4:1'], [1, '2S 4E 4-4:1'], [2, '1S 4E 4-4:1'], [4, '1S 3E 3-3:1']]) {
    const doc = docOf('1S 3E 3-3:1', section(5));
    edit(doc, 'insert_measure', at);
    assert.equal(marksOf(doc), want, `at ${at}`);
  }
});

test('and when one goes out: the next measure takes over its |: and the one before it its :|', () => {
  for (const [marks, at, want] of [
    ['1S 3E 3-4:1', 0, '0S 2E 2-3:1'], ['1S 3E 3-4:1', 1, '1S 2E 2-3:1'], ['1S 3E 3-4:1', 3, '1S 2E 3-3:1'],
    ['2SE', 2, ''], ['2-2:1 3-3:2', 2, '2-2:2'], ['0E', 0, ''], ['4S', 4, ''], ['1E 2S', 2, '1E 2S'], ['1E 2S', 1, '0E 1S']]) {
    const doc = docOf(marks, section(5));
    edit(doc, 'delete_measure', at);
    assert.equal(marksOf(doc), want, `${marks} without ${at}`);
  }
});

test('the header counts the first part through its meter changes; other parts do not move it', () => {
  const doc = docOf('4S', section(3), section(3, { opens_part: false }), section(6));
  assert.equal(measureInPart(doc, 1, 2), 5);
  assert.equal(measureInPart(doc, 2, 2), 2);
  edit(doc, 'insert_measure', 0, 1);
  assert.equal(marksOf(doc), '5S');
  edit(doc, 'insert_measure', 0, 2);
  assert.equal(marksOf(doc), '5S');
});

test('the repeat words of the text move too, and no pair is left empty', () => {
  const words = (text) => text.split(' ').map((w) => ({ at: Number(w[0]), token: w.slice(1) }));
  const after = (text, type, at) => {
    const doc = docOf('', section(5, { repeats: words(text) }));
    return edit(doc, type, at) && doc.sections[0].repeats.map((w) => w.at + w.token).join(' ');
  };
  assert.equal(after('1R{ 3} 3A{ 4| 5}', 'insert_measure', 1), '2R{ 4} 4A{ 5| 6}');
  assert.equal(after('1R{ 3} 3A{ 4| 5}', 'insert_measure', 3), '1R{ 3} 3A{ 5| 6}');
  assert.equal(after('1R{ 3}', 'delete_measure', 0), '0R{ 2}');
  assert.equal(after('1R{ 3}', 'delete_measure', 1), '1R{ 2}');
  // already empty in the text: no reason to refuse other measures
  assert.equal(after('0R{ 2} 2A{ 3| 3}', 'insert_measure', 1), '0R{ 3} 3A{ 4| 4}');
  assert.equal(after('0R{ 2} 2A{ 3| 3}', 'delete_measure', 4), '0R{ 2} 2A{ 3| 3}');
  assert.equal(after('1R{ 2}', 'delete_measure', 1), false);
  assert.equal(after('1R{ 3} 3A{ 4| 5}', 'delete_measure', 3), false);
});

test('a repeat goes on the selected measures and off again', () => {
  const doc = docOf('0E', section(5));
  const span = { first: 1, last: 3 };
  const both = { start: true, end: true };
  Object.assign(doc, withRepeat(doc, span, both, true));
  assert.equal(marksOf(doc), '0E 1S 3E');
  assert.ok(hasRepeat(doc, span, both) && !hasRepeat(doc, { first: 1, last: 2 }, both));
  Object.assign(doc, withRepeat(doc, span, { end: true }, false));
  assert.equal(marksOf(doc), '0E 1S');
});

test('an ending replaces those it runs over', () => {
  const doc = docOf('0-1:1 2-3:2', section(5));
  Object.assign(doc, withEnding(doc, { first: 1, last: 1 }, '2', true));
  assert.equal(marksOf(doc), '1-1:2 2-3:2');
  assert.ok(hasEnding(doc, { first: 0, last: 1 }, '2') && !hasEnding(doc, { first: 0, last: 0 }, '2'));
  Object.assign(doc, withEnding(doc, { first: 2, last: 2 }, '2', false));
  assert.equal(marksOf(doc), '1-1:2');
});
