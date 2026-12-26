// palette.js — what the marks palette offers (stage 8.2).
//
// One entry per mark, nothing else to add for a new one: the editor builds the
// buttons, their pressed state, keyboard focus and undo from this table. An
// entry names itself (`title`, an i18n key, or `face` alone), says whether the
// selection carries it (`isOn`, given its focus note, its first and its last), and
// turns a selection into edit commands (`commands`, given { ref, note } for each
// selected note; `on`: the mark is carried, so the click takes it off again; and
// the same pairs for every note of the part, for marks that reach past the selection).
// Both are also given where the selection is, { doc, span }, for marks that belong to
// measures: `span` is { first, last }, counted from the start of the part. An entry `of` 'measures' is one.
// `refused` (an i18n key) is what to say when a selection gives no commands.
import { ARTICULATIONS, DYNAMIC_MARKS } from './jianpu-lint.js';
import { plainCommands, tripletCommands } from './jianpu-tuplets.js';
import { slurCommands } from './jianpu-slurs.js';
import { hasEnding, hasRepeat, withEnding, withRepeat } from './jianpu-repeats.js';

/**
 * The command that brings one mark of a picked note to *value*, or none when it is there already: a group
 * with a command that changes nothing is refused as a whole.
 */
const COMMANDS = { dynamic: 'set_dynamic', hairpin_start: 'set_hairpin_start', hairpin_end: 'set_hairpin_end' };
const set = ({ ref, note }, field, value) => (
  (note[field] || (value === false ? false : '')) === value ? [] : [{ type: COMMANDS[field], ref, value }]);

/** 选区里每个音符都设成同一个值——与其它编辑键一致（5.6a）；再点一次全部去掉。 */
const onEach = (field, value, off) => (picked, on) => picked.flatMap((p) => set(p, field, on ? off : value));

/** Where the hairpin begun on note *i* is closed by a `\!`; -1 when a dynamic, another hairpin or nothing closes it. */
function closingOf(all, i) {
  for (let j = i + 1; j < all.length; j++) {
    if (all[j].end) return j;
    if (all[j].start || all[j].dynamic) return -1;
  }
  return -1;
}

/**
 * A hairpin over the selection: from its first note to its last, replacing any it runs across; when the first
 * note carries it already, that hairpin is taken off, wherever it ends. On a single note only the start is
 * set; where it ends is another entry (or the next dynamic).
 */
const hairpin = (direction) => (picked, on, part) => {
  // 渐强渐弱是成对的记号，结尾可能在选区外：在整个声部的草稿上改完，再把有变化的音符变成命令。
  // 去掉一个开头时连同**它自己的** \! 一起去掉——别的渐强渐弱不动，也不留下没有开头的 \!。
  const all = part.map(({ note }) => ({ start: note.hairpin_start || '', end: note.hairpin_end === true, dynamic: note.dynamic || '' }));
  const drop = (i) => {
    const close = closingOf(all, i);
    all[i].start = '';
    if (close >= 0) all[close].end = false;
  };
  const from = part.findIndex((p) => p.note === picked[0].note);
  const to = part.findIndex((p) => p.note === picked[picked.length - 1].note);
  if (on) drop(from);
  else if (from === to) all[from].start = direction;
  else {
    // 更早开始、跨过选区开头的那条，到新的开头为止；它原来的 \! 就没有对象了。
    let before = from - 1;
    while (before >= 0 && !all[before].start) before -= 1;
    const close = before >= 0 ? closingOf(all, before) : -1;
    if (close > from) all[close].end = false;
    for (let i = from; i < to; i++) {
      if (all[i].start) drop(i);
      if (i > from) all[i].end = false;
    }
    all[from].start = direction;
    all[to].end = true;
  }
  return part.flatMap((p, i) => [...set(p, 'hairpin_start', all[i].start), ...set(p, 'hairpin_end', all[i].end)]);
};

const ARTICULATION_FACES = { tenuto: '–', staccatissimo: '▾', accent: '>', trill: 'tr', fermata: '𝄐' };
const carries = (note, mark) => (note.articulations || []).includes(mark);
const articulation = (mark) => ({
  id: mark, face: ARTICULATION_FACES[mark], title: `w.ed.${mark}`,
  isOn: (note) => carries(note, mark),
  commands: (picked, on) => picked.filter(({ note }) => carries(note, mark) === on)
    .map(({ ref }) => ({ type: 'set_articulation', ref, mark, value: !on })),
});

const barline = (id, face, which) => ({
  id, face, title: `w.ed.${id.replace('-', '_')}`, of: 'measures',
  isOn: (_, __, ___, { doc, span }) => hasRepeat(doc, span, which),
  commands: (_, on, __, { doc, span }) => [{ type: 'set_repeats', value: withRepeat(doc, span, which, !on) }],
});

const ending = (number) => ({
  id: `ending-${number}`, face: `${number}.`, title: 'w.ed.ending', of: 'measures',
  isOn: (_, __, ___, { doc, span }) => hasEnding(doc, span, number),
  commands: (_, on, __, { doc, span }) => [{ type: 'set_repeats', value: withEnding(doc, span, number, !on) }],
});

const triplet = {
  id: 'triplet', face: '3', title: 'w.ed.triplet', refused: 'w.ed.triplet_refused',
  isOn: (note) => note.tuplet > 0,
  commands: (picked, on, _, { doc }) => (on ? plainCommands(doc, picked.map((p) => p.ref))
    : tripletCommands(doc, picked[0].ref, picked[picked.length - 1].ref)),
};

const slur = {
  id: 'slur', face: '( )', title: 'w.ed.slur', refused: 'w.ed.slur_refused',
  isOn: (_, first) => first.slur_start === true,
  commands: slurCommands,
};

export const PALETTE = [
  {
    id: 'dynamics',
    title: 'w.ed.pal_dynamics',
    items: [...DYNAMIC_MARKS].map((mark) => ({
      id: `dyn-${mark}`,
      face: mark,
      look: 'dynamic',
      isOn: (note) => note.dynamic === mark,
      commands: onEach('dynamic', mark, ''),
    })),
  },
  {
    id: 'hairpins',
    title: 'w.ed.pal_hairpins',
    items: [
      { id: 'cresc', face: '<', title: 'w.ed.hairpin_cresc', isOn: (_, first) => first.hairpin_start === '<', commands: hairpin('<') },
      { id: 'dim', face: '>', title: 'w.ed.hairpin_dim', isOn: (_, first) => first.hairpin_start === '>', commands: hairpin('>') },
      {
        id: 'hairpin-end', face: '!', title: 'w.ed.hairpin_end', isOn: (_, __, last) => last.hairpin_end === true,
        commands: (picked, on) => set(picked[picked.length - 1], 'hairpin_end', !on),   // 一条只有一个结尾：最后一个音
      },
    ],
  },
  { id: 'articulations', title: 'w.ed.pal_articulations', items: ARTICULATIONS.map(articulation) },
  { id: 'groups', title: 'w.ed.pal_groups', items: [slur, triplet] },
  {
    id: 'repeats',
    title: 'w.ed.pal_repeats',
    items: [
      barline('repeat-pair', '|: :|', { start: true, end: true }),
      barline('repeat-start', '|:', { start: true }),
      barline('repeat-end', ':|', { end: true }),
      ending('1'),
      ending('2'),
    ],
  },
];
