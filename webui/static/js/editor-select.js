// webui/static/js/editor-select.js — 在谱面上选音：点选、框选。
'use strict';

import { $ } from './core.js';
import { jianpuPlayer } from './jianpu-play.js';
import { noteRef, heldNoteIndex } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edReveal, edMeasureSpan } from './editor-score.js';
import { edSyncFollowers } from './editor-status.js';
import { edOpenLyrics } from './editor-lyrics.js';
import { edDrawnIsBehind } from './editor-edit.js';
import { edSetInputMode } from './editor-input.js';
import { edClosePopovers } from './editor-header.js';
import { edSetPalette } from './editor-palette.js';
import { edSlotRefAt } from './editor-keys.js';

// ── 鼠标选择（阶段5.2）────────────────────────────────────────────────────────
// 选中态**不能**复用 fork 的高亮机制：那套是直接改 `<text>`/`<path>` 的 fill
// （见 vendor 里的 highlightElement），播放高亮一染色就会把选中色盖掉，反之亦然。
// 所以选中用另一条视觉通道——在音符分组里插一个垫在最底下的圆角矩形。fork 的
// highlight/reset 只挑 text/path 处理，碰不到 rect，两者因此可以同时存在：
// 一个音符可以既"被选中"（蓝底）又"正在响"（红字）。
export const SVGNS = 'http://www.w3.org/2000/svg';

/** 选区归一化成闭区间 [from, to]（anchor 在后、focus 在前时也要正确）。 */
export function edSelectionRange() {
  if (!ed.selection) return null;
  const { section, anchor, focus } = ed.selection;
  return { section, from: Math.min(anchor, focus), to: Math.max(anchor, focus) };
}

/** The selection by model address, for the history to hand back: { anchor, focus }, or null. */
export function edSelectionMark() {
  if (!ed.selection || ed.inputMode) return null;   // 录入时那个选区是进模式前留下的，与改动无关
  const at = (index) => {
    const note = (ed.sectionNotes[ed.selection.section] || [])[index];
    return note && note.ref ? noteRef(ed.selection.section, note.ref.measure, note.ref.index) : null;
  };
  const anchor = at(ed.selection.anchor);
  const focus = at(ed.selection.focus);
  return anchor && focus ? { anchor, focus } : null;
}

/** *reveal*: scroll the focus note into view; not while a drag is choosing the notes. */
export function edRenderSelection({ reveal = true } = {}) {
  edSyncFollowers();
  const container = $('ed-gr-container');
  container.querySelectorAll('.jp-sel-rect').forEach((el) => el.remove());
  const range = edSelectionRange();
  if (!range) return;
  const staff = container.children[range.section];
  if (!staff) return;
  const notes = ed.sectionNotes[range.section] || [];
  let focusG = null;
  // 先把位置全量完再插色块：量一个插一个会让浏览器逐个音重新排版，长谱上框选时每帧都要付一遍
  const groups = new Map();
  for (const g of staff.querySelectorAll('g[data-id]')) {
    const id = g.getAttribute('data-id');
    if (!groups.has(id)) groups.set(id, g);
  }
  const found = [];
  for (let i = range.from; i <= range.to; i++) {
    const note = notes[i];
    const g = note && groups.get(window.jr.noteElementId(note.start, note.pitch));
    if (!g) continue;
    let box;
    try {
      box = g.getBBox();
    } catch (_e) {
      continue;   // 未布局的元素取 bbox 会抛，跳过即可
    }
    if (!box || box.width <= 0) continue;
    if (i === ed.selection.focus) focusG = g;
    found.push([g, box]);
  }
  for (const [g, box] of found) {
    const pad = 2;
    const rect = document.createElementNS(SVGNS, 'rect');
    rect.setAttribute('class', 'jp-sel-rect');
    rect.setAttribute('x', `${box.x - pad}`);
    rect.setAttribute('y', `${box.y - pad}`);
    rect.setAttribute('width', `${box.width + pad * 2}`);
    rect.setAttribute('height', `${box.height + pad * 2}`);
    rect.setAttribute('rx', '3');
    // 垫到最底下，否则会盖住音符数字。
    g.insertBefore(rect, g.firstChild);
  }
  // 阶段5.6c-2：方向键移选择、或编辑后重新落回某个音符时，把**焦点**那一个滚进来。
  // 只看焦点不看整个选区：整段比视野长时，用户关心的是自己刚走到的那一头。
  if (reveal) edReveal(focusG);
}

/** Before playing: goes to the selection (or the cursor's measure), as in MuseScore; a paused position is resumed. */
export function edSeekToSelection() {
  if (!ed.playElsewhere && jianpuPlayer.positionSec > 0) return;
  ed.playElsewhere = false;
  let section = 0;
  let start = 0;
  if (ed.inputMode && ed.cursor) {
    const span = edMeasureSpan(ed.cursor.section, ed.cursor.measure);
    if (!span) return;
    ({ section } = ed.cursor);
    ({ start } = span);
  } else if (ed.selection) {
    ({ section } = ed.selection);
    ({ start } = ed.sectionNotes[section][Math.min(ed.selection.anchor, ed.selection.focus)]);
  } else return;
  const timed = jianpuPlayer.notes.find((n) => n.section === section && n.note.start >= start - 1e-6);
  if (timed) jianpuPlayer.seek(timed.t);
}

export function edSetSelection(section, index, extend) {
  if (extend && ed.selection && ed.selection.section === section) {
    ed.selection = { section, anchor: ed.selection.anchor, focus: index };
  } else {
    // Shift 点到了另一个声部：跨谱表选区在音乐上没有意义（那是两条独立声部），
    // 直接把锚点挪过去、当成在新声部里重新起选。
    ed.selection = { section, anchor: index, focus: index };
  }
  edRenderSelection();
  ed.playElsewhere = true;
}

export function edClearSelection() {
  if (!ed.selection) return;
  ed.selection = null;
  edRenderSelection();
}

/** True when a drawn group shows a digit (a note or a reprint of one), not a dash or a rest. */
function edIsDrawnDigit(g) {
  return [...g.querySelectorAll('text')].some((el) => !el.hasAttribute('data-dynamic') && /^[1-7]$/.test(el.textContent));
}

/** The part and the note (an index into ed.sectionNotes) a drawn element belongs to; null when it is no note. */
export function edNoteAt(el) {
  const staff = el.closest('.graphical-staff');
  const section = staff ? [...$('ed-gr-container').children].indexOf(staff) : -1;
  if (section < 0) return null;
  // 歌词画在整行的歌词层里、不在音符分组里（V2i，否则选中框和光标都会被歌词撑大），
  // 点一个字按它记下的起点找回音符。
  const syllable = el.closest('text[data-lyric-at]');
  if (syllable) {
    const at = parseFloat(syllable.getAttribute('data-lyric-at'));
    const sung = (ed.sectionNotes[section] || []).findIndex((n) => Math.abs(n.start - at) < 1e-6);
    return sung >= 0 ? { section, index: sung } : null;
  }
  const g = el.closest('g[data-id]');
  if (!g) return null;
  const id = g.getAttribute('data-id');
  let index = ed.sectionIdIndex[section] ? ed.sectionIdIndex[section].get(id) : undefined;
  // 跨小节延续的音在小节线后被重印成数字（jianpu-ly 的印法，V1h）——它不是独立的音符，
  // 点它就选中它延续的那个音（V1i）。只认画成数字的分组：横线不在此列。
  if (index === undefined && edIsDrawnDigit(g)) {
    const cut = id.lastIndexOf('-');
    const held = heldNoteIndex(ed.sectionNotes[section], parseFloat(id.slice(0, cut)), Number(id.slice(cut + 1)));
    if (held >= 0) index = held;
  }
  // 命中的可能是休止符块之类没有对应 render 音符的分组——那些不可选。
  return index === undefined ? null : { section, index };
}

$('ed-gr-container').addEventListener('click', (e) => {
  // 点表头、调号、拍号、速度是去改它们（editor-header.js 的监听器开浮层），不是点空白处——选区留着。
  if (e.target.closest('[data-header], [data-signature], [data-tempo]')) return;
  const hit = edNoteAt(e.target);
  if (!hit) {   // 点空白处 = 取消选择；没对上音符的歌词除外
    if (!e.target.closest('text[data-lyric-at]')) edClearSelection();
    return;
  }
  edSetSelection(hit.section, hit.index, e.shiftKey);
  // 点在画出来的力度记号上：选中它的音符，并打开调色板——那里亮着的就是它。
  if (e.target.closest('text[data-dynamic]')) edSetPalette(true);
});

// ── 拖拽框选、双击（阶段 8.6）───────────────────────────────────────────────
// 选区是一个声部里**连续**的一段（复制、渐强、撤销都建立在这上面），所以框到的音取头尾、
// 中间补齐；框到几个声部时，取离起点最近的那个。边拖边显示，松手前就看得见会选中什么。

const ED_LASSO_START = 5;    // 移动这么多像素才算拖，手抖的点击仍是点击
let edLasso = null;          // { x0, y0, x, y, box, notes }：坐标都是谱面内容里的，滚动不影响
let edLassoJustEnded = false;

/** Window coordinates to the score's own, which scroll with it. */
function edScorePoint(clientX, clientY) {
  const c = $('ed-gr-container');
  const view = c.getBoundingClientRect();
  return { x: clientX - view.left + c.scrollLeft, y: clientY - view.top + c.scrollTop };
}

/** Every selectable note's place on the score. */
function edNotePlaces() {
  const places = [];
  for (const g of $('ed-gr-container').querySelectorAll('g[data-id]')) {
    const note = edNoteAt(g);
    const r = note && g.getBoundingClientRect();
    if (r && r.width > 0) places.push({ ...note, ...edScorePoint(r.left, r.top), w: r.width, h: r.height });
  }
  return places;
}

function edDrawLasso() {
  const c = $('ed-gr-container');
  const view = c.getBoundingClientRect();
  const clampX = (x) => Math.max(view.left, Math.min(view.right, x + view.left - c.scrollLeft));
  const clampY = (y) => Math.max(view.top, Math.min(view.bottom, y + view.top - c.scrollTop));
  const { x0, y0, x, y, box } = edLasso;
  const [left, right] = [clampX(Math.min(x0, x)), clampX(Math.max(x0, x))];
  const [top, bottom] = [clampY(Math.min(y0, y)), clampY(Math.max(y0, y))];
  Object.assign(box.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
}

function edSelectByLasso() {
  const { x0, y0, x, y, notes } = edLasso;
  const [left, right, top, bottom] = [Math.min(x0, x), Math.max(x0, x), Math.min(y0, y), Math.max(y0, y)];
  const inside = notes.filter((n) => n.x < right && n.x + n.w > left && n.y < bottom && n.y + n.h > top);
  const away = (n) => Math.hypot(n.x + n.w / 2 - x0, n.y + n.h / 2 - y0);
  const nearest = inside.reduce((best, n) => (!best || away(n) < away(best) ? n : best), null);
  let next = null;
  if (nearest) {
    const picked = inside.filter((n) => n.section === nearest.section).map((n) => n.index);
    const [from, to] = [Math.min(...picked), Math.max(...picked)];
    // 从后往前拖时焦点在前面：接着按 Shift+方向键，动的是刚拖到的那一头
    next = nearest.index - from <= to - nearest.index
      ? { section: nearest.section, anchor: from, focus: to } : { section: nearest.section, anchor: to, focus: from };
  }
  if (JSON.stringify(next) === JSON.stringify(ed.selection)) return;
  ed.selection = next;
  edRenderSelection({ reveal: false });
}

/** Follows the pointer; past the top or bottom edge the score scrolls along. */
function edLassoFrame() {
  if (!edLasso || !edLasso.box) return;
  if (edDrawnIsBehind()) { edEndLasso(); return; }
  const c = $('ed-gr-container');
  const view = c.getBoundingClientRect();
  const { clientX, clientY } = edLasso;
  const over = clientY < view.top ? clientY - view.top : Math.max(0, clientY - view.bottom);
  if (over) c.scrollTop += Math.max(-24, Math.min(24, over / 3));
  Object.assign(edLasso, edScorePoint(clientX, clientY));
  edDrawLasso();
  edSelectByLasso();
  requestAnimationFrame(edLassoFrame);
}

export function edEndLasso() {
  if (edLasso && edLasso.box) edLasso.box.remove();
  edLasso = null;
}

$('ed-gr-container').addEventListener('pointerdown', (e) => {
  edEndLasso();
  edLassoJustEnded = false;
  const c = $('ed-gr-container');
  const at = edScorePoint(e.clientX, e.clientY);
  // 滚动条上按下也会到这里；触摸拖动是滚屏；录入模式下没有选区；Shift+点击是扩选
  const onBar = at.x - c.scrollLeft >= c.clientWidth || at.y - c.scrollTop >= c.clientHeight;
  if (e.button !== 0 || e.pointerType !== 'mouse' || e.shiftKey || ed.inputMode || onBar || edDrawnIsBehind()) return;
  edLasso = { x0: at.x, y0: at.y, clientX: e.clientX, clientY: e.clientY, box: null };
});
window.addEventListener('pointermove', (e) => {
  if (!edLasso) return;
  if (!(e.buttons & 1)) { edEndLasso(); return; }   // 在窗口外松开的
  Object.assign(edLasso, { clientX: e.clientX, clientY: e.clientY });
  if (edLasso.box) return;
  const at = edScorePoint(e.clientX, e.clientY);
  if (Math.hypot(at.x - edLasso.x0, at.y - edLasso.y0) < ED_LASSO_START) return;
  edClosePopovers();   // 拖动之后没有 click，浮层等不到关它的那一下
  edLasso.notes = edNotePlaces();
  edLasso.box = document.createElement('div');
  edLasso.box.className = 'ed-lasso';
  document.body.append(edLasso.box);
  edLassoFrame();
});
window.addEventListener('pointerup', (e) => {
  if (edLasso && edLasso.box) {
    Object.assign(edLasso, { clientX: e.clientX, clientY: e.clientY }, edScorePoint(e.clientX, e.clientY));
    edSelectByLasso();
    ed.playElsewhere = true;
    edLassoJustEnded = true;   // 紧跟着的那次 click 是拖动的尾巴，不是点击
    setTimeout(() => { edLassoJustEnded = false; }, 0);
  }
  edEndLasso();
});
window.addEventListener('pointercancel', edEndLasso);
document.addEventListener('click', (e) => {
  if (edLassoJustEnded) { edLassoJustEnded = false; e.stopPropagation(); }
}, true);

// 双击一格（音符、休止、横线都行）：从那里开始录入
$('ed-gr-container').addEventListener('dblclick', (e) => {
  if (edDrawnIsBehind() || e.target.closest('[data-header], [data-signature], [data-dynamic]')) return;
  if (e.target.closest('[data-lyric-at]')) {   // 双击一个字：改这个字
    const hit = ed.inputMode ? null : edNoteAt(e.target);
    if (!hit) return;
    edSetSelection(hit.section, hit.index, false);
    edOpenLyrics(Number(e.target.closest('[data-lyric]')?.dataset.lyric) || 1);
    return;
  }
  const at = edSlotRefAt(e.target);
  if (at) edSetInputMode(true, at);
});
