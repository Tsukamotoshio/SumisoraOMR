// webui/static/js/jianpu-play.test.js — unit tests for the 阶段4.1 playback
// timeline builder. The acceptance criterion is that the scheduled note events
// match the source score note-for-note, so these assert the timeline itself
// rather than relying on "it sounded right".
import test from 'node:test';
import assert from 'node:assert/strict';

import { JianpuPlayer, activeNotesAt, beatsOf, buildTimeline } from './jianpu-play.js';

/** Minimal stand-in for one section of what editor_graphical_data returns. */
function section(notes, qpm = 120, ) {
  return { notes, tempos: [{ start: 0, qpm }], keySignatures: [], timeSignatures: [] };
}

test('converts quarter-note positions to seconds using the tempo', () => {
  // At 120 qpm a quarter note is exactly 0.5s.
  const { notes, duration } = buildTimeline([section([
    { start: 0, length: 1, pitch: 60, intensity: 80 },
    { start: 1, length: 1, pitch: 62, intensity: 80 },
    { start: 2, length: 2, pitch: 64, intensity: 80 },
  ])]);
  assert.deepEqual(notes.map((n) => [n.t, n.dur, n.pitch]), [
    [0, 0.5, 60],
    [0.5, 0.5, 62],
    [1.0, 1.0, 64],
  ]);
  assert.equal(duration, 2.0);
});

test('a different tempo scales every time proportionally', () => {
  // 60 qpm -> a quarter note is 1s, i.e. exactly twice the 120 qpm timings.
  const { notes, duration } = buildTimeline([section([
    { start: 0, length: 1, pitch: 60 },
    { start: 1, length: 1, pitch: 62 },
  ], 60)]);
  assert.deepEqual(notes.map((n) => [n.t, n.dur]), [[0, 1], [1, 1]]);
  assert.equal(duration, 2);
});

test('duration spans to the end of the last note, not its onset', () => {
  const { duration } = buildTimeline([section([
    { start: 0, length: 1, pitch: 60 },
    { start: 4, length: 4, pitch: 62 },   // ends at beat 8 -> 4.0s at 120qpm
  ])]);
  assert.equal(duration, 4.0);
});

test('each section gets its own MIDI channel so voices do not cut each other off', () => {
  const { notes } = buildTimeline([
    section([{ start: 0, length: 1, pitch: 60 }]),
    section([{ start: 0, length: 1, pitch: 64 }]),
    section([{ start: 0, length: 1, pitch: 67 }]),
  ]);
  const byPitch = Object.fromEntries(notes.map((n) => [n.pitch, n.ch]));
  assert.equal(byPitch[60], 0);
  assert.equal(byPitch[64], 1);
  assert.equal(byPitch[67], 2);
  assert.equal(new Set(notes.map((n) => n.ch)).size, 3, 'three distinct channels');
});

test('skips the GM percussion channel when assigning voices', () => {
  // 10 sections -> channels 0..9, but 9 is percussion in General MIDI, so the
  // 10th voice must land on 10 instead or it would play as drums.
  const sections = Array.from({ length: 10 }, (_v, i) =>
    section([{ start: 0, length: 1, pitch: 60 + i }]));
  const { notes } = buildTimeline(sections);
  const channels = notes.map((n) => n.ch);
  assert.ok(!channels.includes(9), `channel 9 must be skipped, got ${channels}`);
  assert.equal(channels[9], 10, 'the 10th voice lands on channel 10');
});

test('events come out sorted by time even when sections interleave', () => {
  const { notes } = buildTimeline([
    section([{ start: 0, length: 1, pitch: 60 }, { start: 2, length: 1, pitch: 62 }]),
    section([{ start: 1, length: 1, pitch: 64 }, { start: 3, length: 1, pitch: 65 }]),
  ]);
  const times = notes.map((n) => n.t);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.deepEqual(notes.map((n) => n.pitch), [60, 64, 62, 65]);
});

test('falls back to 120 qpm when a section carries no tempo', () => {
  const { notes } = buildTimeline([{ notes: [{ start: 2, length: 1, pitch: 60 }] }]);
  assert.equal(notes[0].t, 1.0, '2 quarters at 120qpm = 1.0s');
});

test('empty and missing input produce an empty timeline rather than throwing', () => {
  assert.deepEqual(buildTimeline([]), { notes: [], duration: 0, clicks: [] });
  assert.deepEqual(buildTimeline(undefined), { notes: [], duration: 0, clicks: [] });
  assert.deepEqual(buildTimeline([section([])]), { notes: [], duration: 0, clicks: [] });
});

test('timeline entries carry their section index and original quarter-note note', () => {
  // 阶段4.2 highlighting calls redraw(note, true), which wants the original
  // object in quarter-note units -- not the seconds the audio side uses.
  const src = { start: 2, length: 1, pitch: 64, intensity: 80 };
  const { notes } = buildTimeline([section([]), section([src])]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].section, 1);
  assert.equal(notes[0].note, src, 'passes the very same object through, not a copy');
  assert.equal(notes[0].t, 1.0, 'seconds for audio');
  assert.equal(notes[0].note.start, 2, 'quarters preserved for the renderer');
});

// ── activeNotesAt: what the playback highlight asks for every frame ──────────

const ACTIVE_FIXTURE = buildTimeline([
  section([
    { start: 0, length: 1, pitch: 60 },   // 0.0 - 0.5s
    { start: 2, length: 1, pitch: 62 },   // 1.0 - 1.5s
  ]),
  section([
    { start: 1, length: 1, pitch: 67 },   // 0.5 - 1.0s
  ]),
]);

test('activeNotesAt: reports the note sounding in each section at that instant', () => {
  const at = (s) => {
    const m = activeNotesAt(ACTIVE_FIXTURE.notes, s);
    return [m.get(0) && m.get(0).pitch, m.get(1) && m.get(1).pitch];
  };
  assert.deepEqual(at(0.25), [60, undefined], 'only section 0 is sounding');
  assert.deepEqual(at(0.75), [undefined, 67], 'section 0 has stopped, section 1 sounds');
  assert.deepEqual(at(1.25), [62, undefined], 'section 0 again on its second note');
});

test('activeNotesAt: a note is active at its exact onset and silent at its exact end', () => {
  const pitchAt = (s) => {
    const n = activeNotesAt(ACTIVE_FIXTURE.notes, s).get(0);
    return n && n.pitch;
  };
  assert.equal(pitchAt(0), 60, 'active exactly at onset (half-open interval start)');
  assert.equal(pitchAt(0.499999), 60, 'still active just before the end');
  assert.equal(pitchAt(0.5), undefined, 'silent exactly at its end (half-open interval end)');
});

test('activeNotesAt: nothing is active before the first note or after the last', () => {
  assert.equal(activeNotesAt(ACTIVE_FIXTURE.notes, -1).size, 0);
  assert.equal(activeNotesAt(ACTIVE_FIXTURE.notes, 999).size, 0);
});

test('activeNotesAt: overlapping notes in one section resolve to the latest onset', () => {
  // A chord/overlap in a single section: the highlight only needs one
  // representative, and the most recently struck note is the right one.
  const { notes } = buildTimeline([section([
    { start: 0, length: 4, pitch: 60 },   // 0.0 - 2.0s, still sounding
    { start: 2, length: 1, pitch: 72 },   // 1.0 - 1.5s, struck later
  ])]);
  assert.equal(activeNotesAt(notes, 1.2).get(0).pitch, 72);
  assert.equal(activeNotesAt(notes, 0.4).get(0).pitch, 60, 'before the later note starts');
});

// ── speed, loop, metronome (stage 8.8) ───────────────────────────────────────
/** *measures* measures of 4/4 at 60 qpm, a quarter note on every beat. */
const quarters = (measures) => ({
  ...section(Array.from({ length: measures * 4 }, (_, i) => ({ start: i, length: 1, pitch: 60 + i })), 60),
  timeSignatures: [{ numerator: 4, denominator: 4 }], totalLength: measures * 4,
  slots: Array.from({ length: measures * 4 }, (_, i) => ({ start: i, ref: { measure: Math.floor(i / 4), index: i % 4 } })),
});

/** Plays *player* for *seconds* against a clock of our own: every note-on as [when, pitch], and the position at each tick. */
async function playFor(player, seconds) {
  const ctx = { currentTime: 0, state: 'running' };
  const on = [];
  const positions = [];
  player.synth = { getAudioContext: () => ctx, send: ([status, pitch, velocity], t) => { if (status >> 4 === 9 && velocity) on.push([Math.round((t - 0.06) * 1000) / 1000, pitch]); } };
  await player.play();
  clearInterval(player._timer);
  for (; ctx.currentTime < seconds && player.isPlaying; ctx.currentTime += 0.025) { player._schedule(); positions.push(player.positionSec); }
  return { on, positions };
}

test('the metronome follows a meter that changes', () => {
  const beats = beatsOf({ timeSignatures: [{ start: 0, numerator: 2, denominator: 4 }, { start: 2, numerator: 3, denominator: 8 }],
    totalLength: 3.5, slots: [{ start: 0, ref: { measure: 0, index: 0 } }, { start: 2, ref: { measure: 1, index: 0 } }] });
  assert.deepEqual(beats.map((b) => [b.at, b.strong]), [[0, true], [1, false], [2, true], [2.5, false], [3, false]]);
});

test('the metronome beats in the time signature\'s unit, a pickup counted back from its barline', () => {
  assert.deepEqual(beatsOf(quarters(1)).map((b) => b.strong), [true, false, false, false]);
  const pickup = { timeSignatures: [{ numerator: 6, denominator: 8 }], totalLength: 4, barOffsets: { 0: 2 },
    slots: [{ start: 0, ref: { measure: 0, index: 0 } }, { start: 1, ref: { measure: 1, index: 0 } }] };
  assert.deepEqual(beatsOf(pickup).map((b) => [b.at, b.strong]),
    [[0, false], [0.5, false], [1, true], [1.5, false], [2, false], [2.5, false], [3, false], [3.5, false]]);
});

test('clicks are only heard with the metronome on', async () => {
  const player = new JianpuPlayer();
  player.load([quarters(1)]);
  assert.deepEqual((await playFor(player, 5)).on.map(([, pitch]) => pitch), [60, 61, 62, 63]);
  player.setMetronome(true);
  const { on } = await playFor(player, 5);
  assert.deepEqual(on.filter(([, pitch]) => pitch >= 76), [[0, 76], [1, 77], [2, 77], [3, 77]]);
});

test('half the speed takes twice the time, and the position stays in score seconds', async () => {
  const player = new JianpuPlayer();
  player.load([quarters(1)]);
  player.setRate(0.5);
  const { on, positions } = await playFor(player, 20);
  assert.deepEqual(on.map(([t]) => t), [0, 2, 4, 6]);
  assert.ok(positions.length * 0.025 > 7.9 && Math.max(...positions) <= 4);
});

test('a loop repeats without a gap, and the position runs through it each time', async () => {
  const player = new JianpuPlayer();
  player.load([quarters(2)]);
  player.setLoop({ from: 2, to: 4 });
  const { on, positions } = await playFor(player, 6.1);
  assert.deepEqual(on.slice(0, 6), [[0, 62], [1, 63], [2, 62], [3, 63], [4, 62], [5, 63]]);
  assert.ok(positions.every((p) => p >= 2 - 0.07 && p <= 4 + 1e-6));
  assert.ok(positions.filter((p, i) => i && p < positions[i - 1]).length >= 2, 'back to the start at each pass');
  assert.ok(player.isPlaying, 'it does not end by itself');
});

test('a tempo that takes over changes the clock from there on, in every part', () => {
  const tempos = [{ start: 0, qpm: 120 }, { start: 4, qpm: 60 }];
  const notes = [{ start: 2, length: 4, pitch: 60 }, { start: 6, length: 1, pitch: 62 }];
  const { notes: out, duration } = buildTimeline([{ notes, tempos, totalLength: 8 }, { notes: [notes[1]], tempos: [{ start: 0, qpm: 120 }] }]);
  assert.deepEqual(out.map((n) => [n.t, n.dur]), [[1, 3], [4, 1], [4, 1]]);
  assert.equal(duration, 6);
});
