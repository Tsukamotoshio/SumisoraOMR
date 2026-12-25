import test from 'node:test';
import assert from 'node:assert/strict';
import { barNumber, measureOfBar, noteValue, positionOf, soundingLength } from './jianpu-status.js';

/** `5` a quarter, `5/8` that long in quarters (0.5), `-` a dash; bars apart by `|`. */
const section = (time_sig, body) => ({ time_sig, measures: body.split('|').map((bar) => bar.trim().split(/\s+/).map((w) => {
  const [symbol, quarters] = w.split(':');
  return { symbol, duration: Number(quarters || 1) };
})) });
const at = (measure, index) => ({ measure, index });

test('bar and beat are counted from one', () => {
  const s = section('4/4', '1 2 3:0.5 4:0.5 5 | 6 7 1 2');
  assert.deepEqual(positionOf(s, at(0, 0)), { bar: 1, beat: 1 });
  assert.deepEqual(positionOf(s, at(0, 3)), { bar: 1, beat: 3.5 });
  assert.deepEqual(positionOf(s, at(1, 2)), { bar: 2, beat: 3 });
  assert.deepEqual(positionOf(s, at(1, 4)), { bar: 2, beat: 5 }, 'the place after the last note');
});

test('the beat is the unit of the time signature', () => {
  assert.equal(positionOf(section('6/8', '1:0.5 2:0.5 3:0.5 4:0.5 5:0.5 6:0.5'), at(0, 3)).beat, 4);
});

test('a pickup is bar 0, counted back from its barline', () => {
  const s = section('3/4,4', '5 | 1 2 3');
  const bars = { pickup: true, offsets: { 0: 2 } };
  assert.deepEqual(positionOf(s, at(0, 0), bars), { bar: 0, beat: 3 });
  assert.deepEqual(positionOf(s, at(1, 0), bars), { bar: 1, beat: 1 });
  assert.deepEqual([-1, 0, 1, 9].map((n) => measureOfBar(n, 2, bars)), [0, 0, 1, 1]);
});

test('a bar cut in two by a repeat keeps one number and goes on counting', () => {
  const s = section('4/4', '1 2 3 4 | 5 6 | 7 1 | 2 3 4 5');
  const bars = { joined: [1], offsets: { 2: 2 } };
  assert.deepEqual([0, 1, 2, 3].map((m) => barNumber(m, bars)), [1, 2, 2, 3]);
  assert.deepEqual(positionOf(s, at(2, 0), bars), { bar: 2, beat: 3 });
  assert.deepEqual([1, 2, 3, 9, 0].map((n) => measureOfBar(n, 4, bars)), [0, 1, 3, 3, 0]);
});

test('a note lasts through its dashes, over the barline too', () => {
  const s = section('4/4', '1 2 3 - | - 0 - 5');
  assert.equal(soundingLength(s, at(0, 2)), 3);
  assert.equal(soundingLength(s, at(0, 1)), 1);
  assert.equal(soundingLength(s, at(1, 3)), 1, 'the last note');
});

test('lengths have a note name or none', () => {
  assert.deepEqual(noteValue(1.5), { name: 1, dotted: true });
  assert.deepEqual(noteValue(0.125), { name: 0.125, dotted: false });
  assert.deepEqual(noteValue(0.1875), { name: 0.125, dotted: true });
  assert.equal(noteValue(5), null);
  assert.equal(noteValue(2.5), null);
});
