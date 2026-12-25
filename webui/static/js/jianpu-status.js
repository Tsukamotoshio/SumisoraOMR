// jianpu-status.js — what the status bar says about the selection (stage 8.5).
//
// Pure: works out bar, beat and duration from the model, and leaves the wording
// to the editor. A bar is numbered as the score prints it, which is not always
// the measure's place in the text. `bars` says how the two differ, from the
// render payload (render_json.py):
//   joined   0-based measures a repeat cuts off in mid-bar; the next one carries the bar on
//   pickup   the score opens with one: it is bar 0, as LilyPond counts
//   offsets  how far into its bar a measure begins, in quarters, where that is not 0
import { meterAt, parseTimeSig } from './jianpu-edit.js';
import { quarters } from './jianpu-tuplets.js';

/** The printed number of the bar a 0-based measure belongs to. */
export function barNumber(measure, { joined = [], pickup = false } = {}) {
  return measure + (pickup ? 0 : 1) - joined.filter((j) => j < measure).length;
}

/** The 0-based measure bar *n* begins in; past either end, the nearest bar. */
export function measureOfBar(n, count, bars) {
  const bar = Math.min(barNumber(count - 1, bars), Math.max(barNumber(0, bars), n));
  for (let m = 0; m < count; m++) if (barNumber(m, bars) === bar) return m;
  return 0;
}

/** Where a slot begins: { bar, beat }, the beat counted from 1 in the time signature's unit (an eighth in 6/8). */
export function positionOf(section, ref, bars = {}) {
  const { den } = parseTimeSig(meterAt(section, ref.measure));
  const before = (section.measures[ref.measure] || []).slice(0, ref.index);
  const at = before.reduce((sum, n) => sum + quarters(n), (bars.offsets || {})[ref.measure] || 0);
  return { bar: barNumber(ref.measure, bars), beat: Math.round(at * (den || 4) / 4 * 1000) / 1000 + 1 };
}

/** How long a note sounds, in quarters: itself and the dashes that carry it on, over barlines too. */
export function soundingLength(section, ref) {
  let { measure, index } = ref;
  let total = quarters(section.measures[measure][index]);
  for (;;) {
    index += 1;
    while (measure < section.measures.length && index >= section.measures[measure].length) { measure += 1; index = 0; }
    const next = (section.measures[measure] || [])[index];
    if (!next || next.symbol !== '-') return total;
    total += quarters(next);
  }
}

const NAMED = [4, 2, 1, 0.5, 0.25, 0.125];

/** A length in quarters as a note value: { name: 4 | 2 | … | 0.125, dotted }, or null when no single note is that long. */
export function noteValue(length) {
  const near = (x) => Math.abs(length - x) < 1e-4;
  for (const name of NAMED) {
    if (near(name)) return { name, dotted: false };
    if (near(name * 1.5)) return { name, dotted: true };
  }
  return null;
}
