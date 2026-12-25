// webui/static/js/editor-status.js — 底栏中间的状态：选中的是什么、刚做了什么。
'use strict';

import { $, t } from './core.js';
import { tupletFit } from './jianpu-tuplets.js';
import { noteValue, positionOf, soundingLength } from './jianpu-status.js';
import { ed } from './editor-state.js';
import { edRenders } from './editor-score.js';
import { edFollowLyric } from './editor-lyrics.js';
import { edSelectedRefs, edModelNote } from './editor-edit.js';
import { edSyncPalette } from './editor-palette.js';

// ── 状态栏（阶段 8.5）────────────────────────────────────────────────────────
// 底栏中间一行：选中的是第几小节第几拍、什么音、多长。操作的回执（「已复制 3 个音符」）
// 也说在这里几秒钟，不再弹提示条盖住谱面。

let edSaidTimer = 0;

/** How a section's measures make up its printed bars, for jianpu-status.js. */
export function edBars(section) {
  const render = (edRenders || [])[section] || {};
  return { joined: (render.repeats || {}).joined, pickup: !!render.anacrusis, offsets: render.barOffsets };
}

/** Says something in the status bar for a while; the next selection takes its place. */
export function edSay(text) {
  clearTimeout(edSaidTimer);
  $('ed-selinfo').textContent = text;
  $('ed-selinfo').title = text;
  edSaidTimer = setTimeout(edSyncStatus, 3000);
}

const edPlaceText = ({ bar, beat }) => (bar > 0 ? t('w.ed.st.place', { bar, beat }) : t('w.ed.st.pickup', { beat }));

/** The name of a length ("dotted quarter"), or its number of beats when no single note is that long. */
function edLengthText(quarters, tuplet = 0) {
  const written = tuplet && noteValue(quarters * tuplet / tupletFit(tuplet));
  if (written) return `${edLengthText(quarters * tuplet / tupletFit(tuplet))} · ${t('w.ed.st.tuplet', { n: tuplet })}`;
  const value = noteValue(quarters);
  if (!value) return t('w.ed.st.quarters', { n: Math.round(quarters * 1000) / 1000 });
  const name = t(`w.ed.st.value_${String(value.name).replace('.', '_')}`);
  return value.dotted ? t('w.ed.st.dotted', { name }) : name;
}

function edPitchText(note) {
  const octave = (note.upper_dots || 0) - (note.lower_dots || 0);
  const digit = `${{ '#': '♯', b: '♭' }[note.accidental] || ''}${note.symbol}`;
  return octave ? t(`w.ed.st.${octave > 0 ? 'up' : 'down'}_${Math.min(3, Math.abs(octave))}`, { digit }) : digit;
}

/** What the status bar says now: the cursor while entering notes, else the selection, else nothing. */
function edStatusText() {
  const refs = ed.inputMode ? [ed.cursor].filter(Boolean) : edSelectedRefs();
  const section = refs.length && ed.doc ? ed.doc.sections[refs[0].section] : null;
  if (!section) return '';
  const bars = edBars(refs[0].section);
  // 声部中途换拍号会另开一个分段，它仍是同一个声部
  const partAt = (upTo) => ed.doc.sections.filter((s, i) => i <= upTo && (i === 0 || s.opens_part !== false)).length;
  const said = partAt(ed.doc.sections.length - 1) > 1 ? [t('w.ed.st.part', { n: partAt(refs[0].section) })] : [];
  said.push(edPlaceText(positionOf(section, refs[0], bars)));
  if (ed.inputMode) return [t('w.ed.input_mode'), ...said].join(' · ');
  const last = refs[refs.length - 1];
  if (refs.length > 1) {
    said[said.length - 1] += ` – ${edPlaceText(positionOf(section, last, bars))}`;
    return [...said, t('w.ed.st.count', { n: refs.length })].join(' · ');
  }
  const note = edModelNote(last);
  if (!note) return '';
  return [...said, edPitchText(note), edLengthText(soundingLength(section, last), note.tuplet), note.dynamic].filter(Boolean).join(' · ');
}

export function edSyncStatus() {
  clearTimeout(edSaidTimer);
  const text = edStatusText();
  $('ed-selinfo').textContent = text;
  $('ed-selinfo').title = text;   // 窄窗口下放不下时悬停可看全
}

/** Brings what shows the selection besides the score up to date. */
export function edSyncFollowers() {
  edFollowLyric();
  edSyncPalette();
  edSyncStatus();
}
