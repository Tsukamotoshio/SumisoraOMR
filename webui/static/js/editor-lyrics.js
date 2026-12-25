// webui/static/js/editor-lyrics.js — 在谱面上录入歌词。
'use strict';

import { $, t, toast } from './core.js';
import { slurredNotes } from './jianpu-slurs.js';
import { lyricCommands, printableLyric, splitLyrics, typedLyric } from './lyric-entry.js';
import { refEquals, noteRef } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edSave } from './editor.js';
import { edSetSelection } from './editor-select.js';
import {
  edFocusedRef, edPushModel, edPushing, edPushesOut, edConfirmFirstEdit, edUndoRedo, edModelNote,
} from './editor-edit.js';

// ── 歌词录入（阶段 8.7）─────────────────────────────────────────────────────
// 输入框跟着选中的那个音走：空格、连字符把字放到这个音上，选区移到下一个音，框也就到了那里。
// 于是撤销、状态栏、滚进视野都不用另写——历史每一步记着动手前的选区，撤销一步就回到那个音。

const ED_MAX_VERSE = 9;      // jianpu-ly 的段号只认一位数
let edLyric = null;          // { verse, ref, touched }：框开着时；touched＝用户改过框里的字

/** The notes that take a syllable -- a slur's later ones do not -- each with its place among the drawn notes. */
const edLyricNotes = () => {
  const { section } = ed.selection;
  const slurred = slurredNotes(ed.doc.sections[section]);
  return (ed.sectionNotes[section] || []).map((n, index) => {
    const ref = noteRef(section, n.ref.measure, n.ref.index);
    return { ref, note: edModelNote(ref), index };
  }).filter(({ note }) => !slurred.has(note));
};
/** Which of *notes* (see edLyricNotes) sings at the *focus*-th drawn note: that one, or the one its slur began on. */
const edLyricAt = (notes, focus) => notes.findLastIndex((n) => n.index <= focus);

export async function edOpenLyrics(verse = 1) {
  while (edPushesOut) await edPushing;   // 上一次编辑画完会重设选区，那时框里可能已经打了字
  if (!ed.selection || !ed.doc || !await edConfirmFirstEdit() || !ed.selection) return;
  edLyric = { verse, ref: null, touched: false };
  $('ed-lyric').classList.remove('hidden');
  const notes = edLyricNotes();
  edSetSelection(ed.selection.section, notes[edLyricAt(notes, Math.min(ed.selection.anchor, ed.selection.focus))].index, false);
  $('ed-lyric-text').focus();
}

/** Puts the box under the selected note, with its syllable when it is another note than before. */
export function edFollowLyric() {
  if (!edLyric) return;
  const ref = edFocusedRef();
  const note = edModelNote(ref);
  if (!note) { edCloseLyrics(); return; }
  // 撤销可能把选区还到圆滑线里面的音上：框要回到唱字的那个音
  const notes = edLyricNotes();
  const { index } = notes[edLyricAt(notes, ed.selection.focus)];
  if (index !== ed.selection.focus) { edSetSelection(ed.selection.section, index, false); return; }
  const text = $('ed-lyric-text');
  if (!edLyric.ref || !refEquals(edLyric.ref, ref)) {
    const entry = (note.lyrics || {})[edLyric.verse];
    Object.assign(edLyric, { ref, touched: false });
    text.value = entry ? typedLyric(entry[0]) : '';
    text.select();
    $('ed-lyric-verse').textContent = t('w.ed.lyric.verse', { n: edLyric.verse });
  }
  edPlaceLyric();
}

function edPlaceLyric() {
  if (!edLyric || !ed.selection) return;
  const staff = $('ed-gr-container').children[ed.selection.section];
  const drawn = (ed.sectionNotes[ed.selection.section] || [])[ed.selection.focus];
  const g = staff && drawn && staff.querySelector(`g[data-id="${CSS.escape(window.jr.noteElementId(drawn.start, drawn.pitch))}"]`);
  if (!g) return;
  const note = g.getBoundingClientRect();
  // 已经有字：盖在那个字上；还没有：贴着音符下面
  const word = staff.querySelector(`text[data-lyric-at="${drawn.start}"][data-lyric="${edLyric.verse}"]`);
  const stage = $('ed-gr-stage').getBoundingClientRect();
  const view = $('ed-gr-container').getBoundingClientRect();
  const box = $('ed-lyric');
  const top = word ? word.getBoundingClientRect().top - 3 : note.bottom + 4;
  box.style.left = `${Math.max(4, Math.min(note.left - $('ed-lyric-text').offsetLeft, view.right - box.offsetWidth - 4) - stage.left)}px`;
  box.style.top = `${top - stage.top}px`;
  // 谱面滚走时框不能浮在工具条上；用透明而不是隐藏，隐藏会丢掉键盘焦点
  box.style.opacity = note.bottom < view.top || top > view.bottom - 10 ? '0' : '';
}

/**
 * Puts what is in the box on the notes, from the current one on: { count: notes used, changed }.
 * *hyphen*: whether the last syllable goes on into the next; left out, it stays as it was.
 */
function edPutLyrics(hyphen) {
  const all = edLyricNotes();
  const notes = all.slice(edLyricAt(all, ed.selection.focus));
  const had = ((notes[0].note || {}).lyrics || {})[edLyric.verse];
  if (!edLyric.touched && !(hyphen && had && !had[1])) return { count: 1, changed: false };   // 路过，没改
  const raw = $('ed-lyric-text').value;
  const text = edLyric.touched ? printableLyric(raw) : raw;
  const syllables = splitLyrics(text);
  if (!syllables.length && raw.trim()) {   // 打的全是印不出来的字符：不能当成清空，把原有的字删掉
    edLyric.touched = false;
    return { count: 1, changed: false, said: t('w.ed.lyric.unprintable') };
  }
  if (syllables.length) {
    const last = syllables[syllables.length - 1];
    if (hyphen !== undefined) last[1] = hyphen;
    else if (syllables.length === 1 && had) last[1] = last[1] || !!had[1];
  }
  const cmds = lyricCommands(notes, edLyric.verse, syllables);
  const changed = cmds.length > 0 && ed.history.doGroup(cmds);
  edLyric.touched = false;
  const extra = syllables.length - notes.length;
  const said = extra > 0 ? t('w.ed.lyric.too_long', { n: extra }) : (text !== raw ? t('w.ed.lyric.unprintable') : '');
  return { count: Math.min(notes.length, Math.max(1, syllables.length)), changed, said };
}

/** Puts the box's text down and goes *delta* notes on (counted past what was put down) or to verse *verse*. */
function edLyricStep(delta, { hyphen, verse = edLyric.verse } = {}) {
  const { count, changed, said } = edPutLyrics(hyphen);
  const { section, focus } = ed.selection;
  const notes = edLyricNotes();
  const last = notes.length - 1;
  const at = edLyricAt(notes, focus);
  const next = delta > 0 ? at + count - 1 + delta : at + delta;
  const ended = next > last;   // 后面没有音了：留在最后一个音上接着打，会把刚放好的字换掉
  if (ended) edCloseLyrics();
  else Object.assign(edLyric, { ref: null, verse });   // 重新读框里的字，哪怕还在同一个音上
  edSetSelection(section, notes[Math.max(0, Math.min(last, next))].index, false);
  if (changed) edPushModel(edFocusedRef, focus);
  if (said || ended) toast(said || t('w.ed.lyric.ended'), { severity: 'warning' });
}

async function edLyricUndo(redo) {
  const text = $('ed-lyric-text');
  text.readOnly = true;   // 撤销画完会把框移到别的音上，这之间打的字没处放
  edLyric.ref = null;
  try { await edUndoRedo(redo); } finally { text.readOnly = false; }
}

/** Closes the box; *keep*: with what was typed put down first. */
function edCloseLyrics(keep = false) {
  if (!edLyric) return;
  const { changed, said } = keep && ed.selection && ed.doc ? edPutLyrics() : {};
  edLyric = null;
  $('ed-lyric').classList.add('hidden');
  if (changed) edPushModel(edFocusedRef, ed.selection.focus);
  if (said) toast(said, { severity: 'warning' });
}

$('ed-lyric-text').addEventListener('input', () => { if (edLyric) edLyric.touched = true; edPlaceLyric(); });
// 切到别的窗口再回来，框还在；点到别处就收
$('ed-lyric-text').addEventListener('blur', () => { if (document.hasFocus()) edCloseLyrics(true); });
$('ed-gr-container').addEventListener('scroll', edPlaceLyric);
$('ed-lyric-text').addEventListener('keydown', (e) => {
  if (!edLyric || e.isComposing || e.keyCode === 229) return;   // 输入法正在组字：空格、方向键是选字用的
  const text = e.target;
  const ctrl = e.ctrlKey || e.metaKey;
  const caret = text.selectionStart === text.selectionEnd ? text.selectionStart : -1;
  const act = (run) => { e.preventDefault(); e.stopPropagation(); run(); };
  if (ctrl) {
    const key = e.key.toLowerCase();
    const redo = key === 'y' || (key === 'z' && e.shiftKey);
    if ((key === 'z' || redo) && !edLyric.touched) act(() => edLyricUndo(redo));
    else if (key === 's') act(() => { edLyricStep(0); edSave(); });
    else if (key === 'l') act(() => edCloseLyrics(true));
    return;
  }
  if (e.altKey) return;
  if (e.key === ' ' || e.key === 'Tab') act(() => edLyricStep(e.shiftKey ? -1 : 1, e.shiftKey || e.key === 'Tab' ? {} : { hyphen: false }));
  else if (e.key === '-') act(() => { if (text.value.trim()) edLyricStep(1, { hyphen: true }); });
  else if (e.key === '_' && !text.value) act(() => edLyricStep(1));          // 这个音不唱字（前一个字拖过来）
  else if (e.key === 'ArrowLeft' && caret === 0) act(() => edLyricStep(-1));
  else if (e.key === 'ArrowRight' && caret === text.value.length) act(() => edLyricStep(1));
  else if (e.key === 'Backspace' && !text.value) act(() => edLyricStep(-1));
  else if (e.key === 'ArrowUp') act(() => edLyricStep(0, { verse: Math.max(1, edLyric.verse - 1) }));
  else if (e.key === 'ArrowDown') act(() => edLyricStep(0, { verse: Math.min(ED_MAX_VERSE, edLyric.verse + 1) }));
  else if (e.key === 'Enter' || e.key === 'Escape') act(() => edCloseLyrics(true));
});
