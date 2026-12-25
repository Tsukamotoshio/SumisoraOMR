import test from 'node:test';
import assert from 'node:assert/strict';
import { lyricCommands, printableLyric, splitLyrics, typedLyric } from './lyric-entry.js';
import { EditHistory, noteRef } from './jianpu-edit.js';

const words = (text) => splitLyrics(text).map(([t, hyphen]) => (hyphen ? `${t}-` : t));

test('words split at spaces and hyphens', () => {
  assert.deepEqual(words('  are you  go-ing to '), ['are', 'you', 'go-', 'ing', 'to']);
  assert.deepEqual(words(' - '), []);
  assert.deepEqual(words("don't, a"), ["don't,", 'a']);
});

test('each hanzi takes a note, its punctuation with it', () => {
  assert.deepEqual(words('大海啊，故乡'), ['大', '海', '啊，', '故', '乡']);
  assert.deepEqual(words('天空“之”城'), ['天', '空', '“之”', '城']);
  assert.deepEqual(words('天_空之城'), ['天空', '之', '城']);
  assert.deepEqual(words('la 天'), ['la', '天']);
});

test('a syllable comes back from the box as it was', () => {
  for (const text of ['天空', '啊，', 'going', '“天”地', '天“空”', '《天》空']) assert.deepEqual(splitLyrics(typedLyric(text)), [[text, false]], text);
});

test('what LilyPond cannot print is left out', () => {
  assert.equal(printableLyric('a1"b{c}\\'), 'abc');
  assert.equal(printableLyric('３天｛％，地－'), '天，地-', 'jianpu-ly turns full-width ASCII into ASCII');
  assert.equal(printableLyric('1. Amazing grace'), 'Amazing grace');
});

test('syllables go on successive notes, and one undo takes them off', () => {
  const note = (lyrics = {}) => ({ symbol: '1', is_rest: false, duration: 1, lyrics });
  const doc = { sections: [{ measures: [[note({ 2: ['x', false] }), note({ 1: ['b', false] }), note()]] }] };
  const at = (from) => [0, 1, 2].slice(from).map((i) => ({ ref: noteRef(0, 0, i), note: doc.sections[0].measures[0][i] }));
  const sung = () => doc.sections[0].measures[0].map((n) => n.lyrics[1] || null);
  const history = new EditHistory(doc);
  const cmds = lyricCommands(at(0), 1, splitLyrics('a- b c d'));
  assert.equal(cmds.length, 2, 'b is there already, d has no note');
  assert.ok(history.doGroup(cmds));
  assert.deepEqual(sung(), [['a', true], ['b', false], ['c', false]]);
  assert.deepEqual(doc.sections[0].measures[0][0].lyrics[2], ['x', false], 'the other verse stays');
  history.undo();
  assert.deepEqual(sung(), [null, ['b', false], null]);
  assert.ok(history.doGroup(lyricCommands(at(1), 1, [])));
  assert.deepEqual(sung(), [null, null, null]);
  assert.deepEqual(lyricCommands(at(1), 1, []), []);
});
