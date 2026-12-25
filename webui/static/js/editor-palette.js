// webui/static/js/editor-palette.js — 记号调色板的界面；有哪些记号在 palette.js。
'use strict';

import { $, t, toast } from './core.js';
import { PALETTE } from './palette.js';
import { measureInPart } from './jianpu-repeats.js';
import { noteRef } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edFocusedRef, edSelectedRefs, edRunSelectionCommands, edModelNote } from './editor-edit.js';

// ── 记号调色板（阶段8.2）────────────────────────────────────────────────────
// 谱面左边的一栏：选中音符，点一个记号，整个选区一起加上；再点一次去掉。
// 有哪些记号、点了变成什么命令，全在 palette.js 的表里，这里只管画按钮。
// 与原来的力度浮层不同，它开着不挡谱面、点完也不关，可以一处接一处地加。

export let edPaletteOpen = false;
const edPaletteItems = new Map();   // 按钮 → 条目

function edBuildPalette() {
  for (const group of PALETTE) {
    const box = document.createElement('div');
    box.className = 'palgroup';
    box.setAttribute('role', 'group');
    const title = document.createElement('div');
    title.className = 'paltitle';
    title.dataset.i18n = group.title;      // 换语言时由 retranslate() 统一刷新
    title.textContent = t(group.title);
    title.id = `ed-pal-${group.id}`;
    box.setAttribute('aria-labelledby', title.id);
    const grid = document.createElement('div');
    grid.className = 'palgrid';
    for (const item of group.items) {
      const btn = document.createElement('button');
      btn.className = `palbtn${item.look ? ` ${item.look}` : ''}${item.face.length > 3 ? ' long' : ''}`;
      btn.dataset.item = item.id;
      btn.textContent = item.face;
      if (item.title) {
        btn.dataset.i18nTitle = item.title;
        btn.title = t(item.title);
      }
      btn.addEventListener('click', () => edApplyPaletteItem(item));
      edPaletteItems.set(btn, item);
      grid.appendChild(btn);
    }
    box.append(title, grid);
    $('ed-palette').appendChild(box);
  }
}

/** Where the selection *refs* is, for marks that belong to measures (see palette.js). */
function edWhere(refs) {
  const at = (ref) => measureInPart(ed.doc, ref.section, ref.measure);
  return { doc: ed.doc, span: { first: at(refs[0]), last: at(refs[refs.length - 1]) } };
}

/** Which marks the focus note carries, and whether there is a note to put one on. */
export function edSyncPalette() {
  if (!edPaletteOpen) return;
  const note = edModelNote(edFocusedRef());
  const refs = edSelectedRefs();
  const first = edModelNote(refs[0]);
  const last = edModelNote(refs[refs.length - 1]);
  const where = note && refs.length ? edWhere(refs) : null;
  for (const [btn, item] of edPaletteItems) {
    // 用 aria-disabled 而不是 disabled：正拿着键盘焦点的按钮一 disabled，焦点就丢到页面上去了
    btn.setAttribute('aria-disabled', String(!note));
    btn.setAttribute('aria-pressed', String(!!where && item.isOn(note, first || note, last || note, where)));
  }
}

export function edSetPalette(open) {
  if (open && !edPaletteItems.size) edBuildPalette();
  edPaletteOpen = open;
  $('ed-palette').classList.toggle('hidden', !open);
  $('ed-gr-marks').setAttribute('aria-pressed', String(open));
  edSyncPalette();
}

async function edApplyPaletteItem(item) {
  const picked = edSelectedRefs().map((ref) => ({ ref, note: edModelNote(ref) })).filter((p) => p.note);
  const focus = edModelNote(edFocusedRef());
  if (!picked.length || !focus) { toast(t('w.ed.pal_no_note')); return; }
  // 正文里写着 R{ } 的谱，反复归正文管：在头部再加一份会画两遍，去也去不掉
  if (item.of === 'measures' && ed.doc.sections.some((s) => (s.repeats || []).length)) {
    toast(t('w.ed.repeats_in_text'));
    return;
  }
  const { section } = picked[0].ref;
  const where = edWhere(picked.map((p) => p.ref));
  const part = ed.doc.sections[section].measures.flatMap((m, measure) => m.map((note, index) => ({ ref: noteRef(section, measure, index), note })));
  const on = item.isOn(focus, picked[0].note, picked[picked.length - 1].note, where);
  const cmds = item.commands(picked, on, part, where);
  if (!cmds.length && item.refused) toast(t(item.refused));
  await edRunSelectionCommands(cmds, picked.map((p) => p.ref));
}

/** D：把键盘焦点交给调色板（没开就先打开），落在已经亮着的记号上，否则第一个。 */
export function edFocusPalette() {
  edSetPalette(true);
  const buttons = [...edPaletteItems.keys()];
  (buttons.find((b) => b.getAttribute('aria-pressed') === 'true') || buttons[0]).focus();
}

$('ed-gr-marks').addEventListener('click', () => edSetPalette(!edPaletteOpen));

// 用鼠标点不抢键盘焦点：点完记号接着按方向键、数字键，改的仍是谱面——正在输入框里的话先离开它。
$('ed-palette').addEventListener('mousedown', (e) => {
  if (!e.target.closest('.palbtn')) return;
  e.preventDefault();
  if (document.activeElement.matches('input, textarea, select')) document.activeElement.blur();
});

// 键盘焦点在调色板里时，方向键在按钮之间走，Esc 回到谱面；这几个键不能再传到谱面的快捷键去
//（方向键在那边是改八度、移动选择）。回车与空格由按钮自己处理。
$('ed-palette').addEventListener('keydown', (e) => {
  const buttons = [...edPaletteItems.keys()];
  const at = buttons.indexOf(document.activeElement);
  if (at < 0 || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    document.activeElement.blur();
    return;
  }
  const here = buttons[at].getBoundingClientRect();
  const rowStep = (dir) => {   // 上下：隔壁一行里横向最近的那个
    const rows = buttons.filter((b) => dir * (b.getBoundingClientRect().top - here.top) > 2);
    if (!rows.length) return null;
    const near = rows.reduce((d, b) => Math.min(d, Math.abs(b.getBoundingClientRect().top - here.top)), Infinity);
    return rows.filter((b) => Math.abs(Math.abs(b.getBoundingClientRect().top - here.top) - near) < 2)
      .reduce((best, b) => (Math.abs(b.getBoundingClientRect().left - here.left)
        < Math.abs(best.getBoundingClientRect().left - here.left) ? b : best));
  };
  const target = { ArrowRight: () => buttons[at + 1], ArrowLeft: () => buttons[at - 1],
    ArrowDown: () => rowStep(1), ArrowUp: () => rowStep(-1) }[e.key];
  if (!target) return;
  e.preventDefault();
  e.stopPropagation();
  const next = target();
  if (next) next.focus();
});
