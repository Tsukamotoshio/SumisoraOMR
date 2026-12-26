// webui/static/js/editor-keys.js — 快捷键、右键菜单、快捷键帮助；键位在 shortcuts.js。
'use strict';

import { $, t } from './core.js';
import { CONTEXT_MENU, SHORTCUTS, SHORTCUT_GROUPS, matchShortcut } from './shortcuts.js';
import { noteRef } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edSave } from './editor.js';
import { edEditorVisible, edNarrow, edSideOpen, edSetSide } from './editor-panels.js';
import { edApplyZoom, edZoomStep } from './editor-score.js';
import { edSelectionRange, edSetSelection, edClearSelection, edNoteAt } from './editor-select.js';
import { edOpenLyrics } from './editor-lyrics.js';
import {
  edFocusedRef, edDrawnIsBehind, edSelectedRefs, edUndoRedo, edEditSelection, edInsertMeasure, edDeleteMeasure,
  edClipboard, edCopySelection, edCutSelection, edPasteClipboard,
} from './editor-edit.js';
import {
  edSlotsOf, edRenderCursor, edNormalizeCursor, edMoveCursor, edMoveCursorByMeasure, edSetInputMode, edInsertAtCursor, edSetInputAttrs,
  edInputOctave, edInputStep, edInputDot,
} from './editor-input.js';
import { edChangeAt, edKeyPopOpen, edTimePopOpen, edClosePopovers, edOpenChangePop } from './editor-header.js';
import { edFocusPalette } from './editor-palette.js';

/** 左右方向键移动选择，不改内容；到头了就不动。 */
function edStepSelection(delta, extend) {
  if (!ed.selection) return false;
  const next = ed.selection.focus + delta;
  if (next < 0 || next >= (ed.sectionNotes[ed.selection.section] || []).length) return false;
  edSetSelection(ed.selection.section, next, extend);
  return true;
}

/** The notes to go to by measure (*delta* of -1, 1) or at an end of the part (-Infinity, Infinity), as an index; -1 for none. */
function edNoteByMeasure(delta) {
  const { section, focus } = ed.selection;
  const measures = (ed.sectionNotes[section] || []).map((n) => n.ref.measure);
  if (delta === -Infinity) return 0;
  if (delta === Infinity) return measures.length - 1;
  if (delta > 0) return measures.findIndex((m) => m > measures[focus]);
  // 不在小节的第一个音上时，先回到它
  const first = measures.indexOf(measures[focus]);
  return first < focus ? first : measures.indexOf(measures[focus - 1]);
}

/** Moves by measure, or to an end: the cursor while entering notes, else the selection (*extend*: its far end). */
function edMoveByMeasure(delta, extend) {
  if (ed.inputMode) { edMoveCursorByMeasure(delta); return true; }
  const index = ed.selection ? edNoteByMeasure(delta) : -1;
  if (index < 0) return false;
  edSetSelection(ed.selection.section, index, extend);
  return true;
}

/** Every note of the part the selection is in, or of the first. */
function edSelectAll() {
  const section = ed.selection ? ed.selection.section : 0;
  const count = (ed.sectionNotes[section] || []).length;
  if (!count) return false;
  edSetSelection(section, 0, false);
  edSetSelection(section, count - 1, true);
  return true;
}

/** Esc：先关浮层，再退出录入模式；清选区由后面那个 Esc 监听器做。 */
function edEscape() {
  if (edKeyPopOpen || edTimePopOpen || edChangeAt) edClosePopovers();
  else if (ed.inputMode) edSetInputMode(false);
  else return false;
  return true;
}

// 动作表（阶段 8.3）：键是 shortcuts.js 里的 id，值拿到按键事件。动作返回 false 表示此刻无事可做。
// 两边由 shortcuts.test.js 对齐，少一个或多一个都不通过。
const ED_ACTIONS = {
  pitch: (e) => edEditSelection('pitch', e.key),
  rest: () => edEditSelection('rest'),
  'octave-up': () => edEditSelection('octave-up'),
  'octave-down': () => edEditSelection('octave-down'),
  longer: () => edEditSelection('longer'),
  shorter: () => edEditSelection('shorter'),
  dot: () => edEditSelection('dot'),
  sharp: () => edEditSelection('sharp'),
  flat: () => edEditSelection('flat'),
  natural: () => edEditSelection('natural'),
  'delete-note': () => edEditSelection('delete-note'),
  palette: () => (edSelectedRefs().length ? edFocusPalette() : false),
  lyrics: () => (edSelectedRefs().length ? edOpenLyrics() : false),
  'select-prev': (e) => edStepSelection(-1, e.shiftKey),
  'select-next': (e) => edStepSelection(1, e.shiftKey),
  'input-mode': () => edSetInputMode(!ed.inputMode),
  'insert-note': (e) => edInsertAtCursor(e.key),
  'input-octave-up': () => edInputOctave(1),
  'input-octave-down': () => edInputOctave(-1),
  'input-longer': () => edInputStep(1),
  'input-shorter': () => edInputStep(-1),
  'input-dot': () => edInputDot(),
  'input-accidental': (e) => edSetInputAttrs({ accidental: e.key === 'n' ? '' : e.key }),
  'cursor-prev': () => edMoveCursor(-1),
  'cursor-next': () => edMoveCursor(1),
  // 打字时的"退格"就该是"收回我刚敲的那个"。撤销正好是这个意思，而且因为一次录入是一个
  // 命令组，被吃掉的休止符会连同插入一起还原——手写一个"删掉前一个音符"反而做不到。
  'take-back': () => edUndoRedo(false).then(() => edMoveCursor(-1)),
  // at：右键菜单带来的位置，按键事件没有它
  'insert-measure': (e) => edInsertMeasure(e.at),
  'delete-measure': (e) => edDeleteMeasure(e.at),
  change: (e) => edOpenChangePop(e.at, e.box),
  'select-all': () => edSelectAll(),
  'measure-prev': (e) => edMoveByMeasure(-1, e.shiftKey),
  'measure-next': (e) => edMoveByMeasure(1, e.shiftKey),
  'to-start': (e) => edMoveByMeasure(-Infinity, e.shiftKey),
  'to-end': (e) => edMoveByMeasure(Infinity, e.shiftKey),
  cut: () => edCutSelection(),
  copy: () => edCopySelection(),
  paste: (e) => edPasteClipboard(e.at),
  play: (e) => ($('ed-gr-play').disabled ? false : void (e.repeat || $('ed-gr-play').click())),
  undo: () => edUndoRedo(false),
  redo: () => edUndoRedo(true),
  save: () => { edSave(); },
  'zoom-in': () => edZoomStep(1),
  'zoom-out': () => edZoomStep(-1),
  'zoom-reset': () => edApplyZoom(1),
  escape: () => edEscape(),
  help: (e) => { if (!e.repeat) edOpenKeys(); },
};

// ── 右键菜单（阶段 8.4）──────────────────────────────────────────────────────
// 菜单项就是动作表里的动作，走的是与按键同一个函数；这里只管显示、定位与焦点。

/** The model address of the drawn slot (a digit, a rest or a dash) *el* is part of, or null. */
export function edSlotRefAt(el) {
  const g = el.closest('[data-block-start]');
  const staff = el.closest('.graphical-staff');
  if (!g || !staff) return null;
  const section = [...$('ed-gr-container').children].indexOf(staff);
  const start = parseFloat(g.getAttribute('data-block-start'));
  const slot = edSlotsOf(section).find((s) => Math.abs(s.start - start) < 1e-6);
  return slot ? noteRef(section, slot.ref.measure, slot.ref.index) : null;
}

export const edCloseMenu = () => $('ed-menu').classList.add('hidden');

/** Opens the menu with its corner at x, y (window coordinates); *at* is the place the measure actions and paste mean. */
function edOpenMenu(kind, at, x, y) {
  const menu = $('ed-menu');
  menu.replaceChildren();
  CONTEXT_MENU[kind].forEach((group, n) => {
    if (n) {
      const line = document.createElement('div');
      line.className = 'menuline';
      line.setAttribute('role', 'separator');
      menu.append(line);
    }
    for (const { id, label } of group) {
      const row = SHORTCUTS.find((s) => s.id === id);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menuitem';
      item.dataset.action = id;
      item.tabIndex = -1;
      item.setAttribute('role', 'menuitem');
      const key = document.createElement('kbd');
      key.textContent = row ? row.show : '';
      item.append(t(label || row.label), key);
      item.disabled = id === 'paste' && !edClipboard;
      item.addEventListener('click', () => { edCloseMenu(); ED_ACTIONS[id]({ at, box: { getBoundingClientRect: () => new DOMRect(x, y) } }); });
      menu.append(item);
    }
  });
  menu.classList.remove('hidden');
  // 靠近右边、下边时往回收，整个菜单都要在窗口里
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;
  menu.focus();
}

document.addEventListener('contextmenu', (e) => {
  if (!edEditorVisible() || !ed.doc) return;
  if (e.target.closest('#ed-menu')) { e.preventDefault(); return; }
  // 菜单键、Shift+F10：音符拿不到焦点，事件落在 body 或刚点过的按钮上——开在选中的音符旁边
  const byKeyboard = e.button !== 2 && !e.target.closest('input, textarea, select') && !document.querySelector('.scrim:not(.hidden)');
  if (!byKeyboard && !e.target.closest('#ed-gr-container')) return;   // 文本框等处留着浏览器自己的菜单
  e.preventDefault();
  edCloseMenu();
  edClosePopovers();
  if (edDrawnIsBehind()) return;   // 上一次编辑还没画出来：此刻点中的未必还是看见的那个音
  if (byKeyboard) {
    const box = $('ed-gr-container').querySelector('.jp-sel-rect, .jp-caret');
    const at = ed.inputMode ? ed.cursor : edFocusedRef();
    if (!box || !at) return;
    const b = box.getBoundingClientRect();
    edOpenMenu(ed.inputMode ? 'measure' : 'note', { ...at }, b.left, b.bottom + 4);
    return;
  }
  const hit = edNoteAt(e.target);
  const slot = edSlotRefAt(e.target);
  if (ed.inputMode) {
    // 录入模式下没有「选中的音符」，动手的地方是光标——先把它移到点中的那一格
    if (!slot) return;
    ed.cursor = { ...slot };
    edNormalizeCursor();
    edRenderCursor();
  } else if (hit) {
    const range = edSelectionRange();
    // 点在选区里：对整个选区操作；点在外面：先选中点到的音
    if (!range || range.section !== hit.section || hit.index < range.from || hit.index > range.to) edSetSelection(hit.section, hit.index, false);
  } else if (!slot) return;
  const note = hit && ed.sectionNotes[hit.section][hit.index];
  const at = slot || (note && note.ref && noteRef(hit.section, note.ref.measure, note.ref.index));
  if (at) edOpenMenu(hit && !ed.inputMode ? 'note' : 'measure', at, e.clientX, e.clientY);
});

$('ed-menu').addEventListener('keydown', (e) => {
  e.stopPropagation();   // 菜单开着时，按键不落到谱面上
  e.preventDefault();
  const items = [...$('ed-menu').querySelectorAll('.menuitem:not(:disabled)')];
  const at = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') items[(at + 1) % items.length].focus();
  else if (e.key === 'ArrowUp') items[at > 0 ? at - 1 : items.length - 1].focus();
  else if (e.key === 'Home') items[0].focus();
  else if (e.key === 'End') items[items.length - 1].focus();
  else if ((e.key === 'Enter' || e.key === ' ') && at >= 0 && !e.repeat) items[at].click();
  else if (e.key === 'Escape' || e.key === 'Tab') edCloseMenu();
});
// 点别处（含滚动条）、滚轮、窗口变化都关掉它
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ed-menu')) edCloseMenu(); }, true);
$('ed-gr-container').addEventListener('wheel', edCloseMenu, { passive: true });   // 不听 scroll：选中音符时谱面会自己滚一下
window.addEventListener('resize', edCloseMenu);
window.addEventListener('blur', edCloseMenu);

// ── 快捷键帮助（阶段 8.3）────────────────────────────────────────────────────

let edKeysReturnTo = null;   // 关掉帮助后键盘焦点回到哪里

/** Lists shortcuts.js, marking the keys that do something else in MuseScore. */
function edOpenKeys() {
  const body = $('ed-keys-body');
  body.replaceChildren();
  const cell = (tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    return el;
  };
  for (const group of SHORTCUT_GROUPS) {
    body.append(cell('h4', '', t(`w.ed.key.group_${group}`)));
    const list = cell('dl', 'keylist', '');
    for (const row of SHORTCUTS.filter((s) => s.group === group)) {
      const what = cell('dd', '', t(row.label));
      if (row.differs) what.append(cell('span', 'keydiff', t(row.differs)));
      const key = cell('dt', '', '');
      key.append(cell('kbd', '', row.show));
      list.append(key, what);
    }
    body.append(list);
  }
  edKeysReturnTo = document.activeElement;
  $('ed-keys-overlay').classList.remove('hidden');
  body.scrollTop = 0;
  body.focus();   // 方向键、翻页键直接滚动它
}

function edCloseKeys() {
  $('ed-keys-overlay').classList.add('hidden');
  if (edKeysReturnTo) edKeysReturnTo.focus();
  edKeysReturnTo = null;
}

$('ed-keys').addEventListener('click', edOpenKeys);
$('ed-keys-close').addEventListener('click', edCloseKeys);
$('ed-keys-overlay').addEventListener('click', (e) => { if (e.target === $('ed-keys-overlay')) edCloseKeys(); });

document.addEventListener('keydown', (e) => {
  if (!edEditorVisible()) return;
  // 弹层盖着谱面时，按键不能落到看不见的谱面上；帮助自己认 Esc 和再按一次 ?。
  // Ctrl 组合键仍要拦下默认动作（WebView2 自己会缩放整个窗口、另存网页），其余放行：帮助文字可以复制。
  if (document.querySelector('.scrim:not(.hidden)')) {
    const action = matchShortcut(e, 'select');
    if ((e.ctrlKey || e.metaKey) && ['save', 'zoom-in', 'zoom-out', 'zoom-reset'].includes(action)) e.preventDefault();
    if ($('ed-keys-overlay').classList.contains('hidden')) return;
    if (action === 'escape' || action === 'help') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) edCloseKeys();   // 按住 ? 不放时别一开一关地闪
    } else if (e.key === 'Tab') {   // 只在正文与关闭按钮之间走，别让焦点跑到底下的页面去
      e.preventDefault();
      $(document.activeElement === $('ed-keys-close') ? 'ed-keys-body' : 'ed-keys-close').focus();
    }
    return;
  }
  // 播放选项开着时，Esc 也只关它
  if (e.key === 'Escape' && $('ed-playpop').matches(':popover-open')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    $('ed-playpop').hidePopover();
    return;
  }
  // 阶段 8.0b：窄屏抽屉开着时，Esc 只关抽屉——它是最上层的东西。不能顺带退出录入模式或清掉
  // 选区（后面那个 Esc 监听器会清选区，所以要截住它）：用户只是想把参考图收回去接着改。
  if (e.key === 'Escape' && edNarrow.matches && edSideOpen()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    edSetSide(false);
    return;
  }
  // 文本框有它自己的键盘语义（也有自己的撤销栈），不抢。输入类控件同理，
  // 一个键都不能截。
  const target = e.target;
  const inControl = target && typeof target.closest === 'function';
  if (inControl && target.closest('input, textarea, select, [contenteditable="true"], #ed-changepop')) return;
  // 按钮和链接则只让开 Enter / Space 这两个键——浏览器就是靠它们把键盘操作
  // 转成 click 的，一旦这里 preventDefault 掉，按钮看上去就是"按不动"，而且
  // 完全没有反馈（阶段5.5a 把 Enter 绑成"插入小节"时，播放按钮正是这样被按
  // 死的：实测 Enter 的 defaultPrevented=true、click 数 0，而未被绑定的
  // Space 是 defaultPrevented=false、click 数 1）。其余编辑键照常生效，所以
  // 用鼠标点过播放按钮之后仍然可以直接用数字键继续改谱。
  if ((e.key === 'Enter' || e.key === ' ') && inControl && target.closest('button, a[href]')) return;

  const action = matchShortcut(e, ed.inputMode ? 'input' : 'select');
  if (!ed.graphical && action !== 'save') return;   // 其余的键都是给谱面的
  // 返回 false 表示这个键此刻无事可做（多半是没有选中音符），交回给浏览器。
  // Ctrl 组合键不论做没做成都要拦下：WebView2 里 Ctrl+= / Ctrl+- 默认缩放**整个页面**。
  if (action && (ED_ACTIONS[action](e) !== false || e.ctrlKey || e.metaKey)) e.preventDefault();
});

// Esc 取消选择——图形区不是输入框，没有别的"退出当前状态"的自然手势。
// 只在图形 tab 可见时接管，免得抢了别处的 Esc。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!edEditorVisible()) return;
  edClearSelection();
});
