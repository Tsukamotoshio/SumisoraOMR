import test from 'node:test';
import assert from 'node:assert/strict';
import { EditHistory } from './jianpu-edit.js';
import { changeCommands, hasEnding, hasRepeat, headerRepeats, inForceAt, mayChangeAt, withEnding, withRepeat } from './jianpu-repeats.js';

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

test('other parts do not move the header\'s marks', () => {
  const doc = docOf('4S', section(6), section(6));
  edit(doc, 'insert_measure', 0, 1);
  assert.equal(marksOf(doc), '4S');
});

test('meters and keys stay on their measures', () => {
  const changesAfter = (type, measure, changes) => {
    const doc = { key_header: '1=C', ...docOf('', section(5, { changes })) };
    edit(doc, type, measure);
    return doc.sections[0].changes.map((c) => `${c.at}:${c.token}`).join(' ');
  };
  const changes = [{ at: 2, token: '3/4' }, { at: 2, token: '1=D' }, { at: 3, token: '4/4' }];
  assert.equal(changesAfter('insert_measure', 2, changes), '3:3/4 3:1=D 4:4/4', 'a measure put in there is in the old meter');
  assert.equal(changesAfter('insert_measure', 3, changes), '2:3/4 2:1=D 4:4/4');
  assert.equal(changesAfter('delete_measure', 0, changes), '1:3/4 1:1=D 2:4/4');
  assert.equal(changesAfter('delete_measure', 2, changes), '2:1=D', 'the only 3/4 measure is gone, and 4/4 is what it was');
  assert.equal(changesAfter('delete_measure', 4, [{ at: 4, token: '3/4' }]), '');
  const doc = { key_header: '1=C', ...docOf('', section(5, { changes: [{ at: 1, token: '3/4' }] })) };
  assert.equal(new EditHistory(doc).do({ type: 'delete_measure', at: { section: 0, measure: 0 } }), false, 'a part cannot open with a change');
});

test('a change is set in every part, replaced, and taken off with what it made different', () => {
  const doc = { key_header: '1=C', tempo: 120, ...docOf('', section(5, {}), section(4, { changes: [{ at: 1, token: '1=A' }] })) };
  const history = new EditHistory(doc);
  const set = (measure, wanted) => history.doGroup(changeCommands(doc, measure, wanted));
  const changes = () => doc.sections.map((s) => (s.changes || []).map((c) => `${c.at}:${c.token}`).join(' '));
  assert.ok(set(2, { meter: '3/4', tempo: '4=80' }));
  assert.deepEqual(changes(), ['2:3/4 2:4=80', '1:1=A 2:3/4'], 'the tempo in the first part alone');
  assert.deepEqual(inForceAt(doc, { section: 1, measure: 3 }), { meter: '3/4', key: '1=A', tempo: '4=80' });
  assert.ok(set(4, { key: '1=D' }));
  assert.deepEqual(changes(), ['2:3/4 2:4=80 4:1=D', '1:1=A 2:3/4'], 'the second part has no such measure');
  assert.ok(set(2, { meter: '4/4', tempo: '4=0' }));
  assert.deepEqual(changes(), ['4:1=D', '1:1=A'], '4/4 is what it was');
  assert.equal(set(3, { meter: '4/4' }), false);
  history.undo();
  assert.ok(set(2, null));
  assert.deepEqual(changes(), ['4:1=D', '1:1=A']);
});

test('a change of another kind that changes nothing is left as written', () => {
  const doc = { key_header: '1=C', tempo: 0, ...docOf('', section(5, { changes: [{ at: 2, token: '1=C' }] })) };
  assert.ok(new EditHistory(doc).doGroup(changeCommands(doc, 3, { tempo: '4=80' })));
  assert.deepEqual(doc.sections[0].changes.map((c) => c.token), ['1=C', '4=80']);
});

test('at the first measure it is the header that changes, and a pickup stays', () => {
  const doc = { key_header: '1=C', tempo: 0, ...docOf('', section(3, { time_sig: '4/4,8' })) };
  assert.ok(new EditHistory(doc).doGroup(changeCommands(doc, 0, { meter: '3/4', key: '6=E', tempo: '4=90' })));
  assert.deepEqual([doc.sections[0].time_sig, doc.key_header, doc.tempo], ['3/4,8', '6=E', 90]);
});

test('no change inside a repeat, nor between its body and its endings', () => {
  const repeats = [{ at: 1, token: 'R{' }, { at: 3, token: '}' }, { at: 3, token: 'A{' }, { at: 4, token: '|' }, { at: 5, token: '}' }];
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((m) => mayChangeAt({ repeats }, m)), [true, true, false, false, false, true]);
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
