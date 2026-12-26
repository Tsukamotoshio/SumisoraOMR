// webui/static/js/editor-header.js — 标题、作曲、速度、调号、拍号的就地编辑。
'use strict';

import { $, t, toast } from './core.js';
import { barNumber } from './jianpu-status.js';
import {
  KEY_TONICS, TIME_SIG_DENOMINATORS, formatKeyHeader, formatTimeSig, parseKeyHeader, parseTimeSig,
} from './jianpu-edit.js';
import { changeCommands, inForceAt, mayChangeAt } from './jianpu-repeats.js';
import { ed } from './editor-state.js';
import { edSyncZoomUI } from './editor-score.js';
import { edBars, edSyncFollowers } from './editor-status.js';
import { edDrawnIsBehind, edFocusedRef, edPushModel, edConfirmFirstEdit } from './editor-edit.js';
import { edSlotsOf } from './editor-input.js';
import { edPaletteOpen } from './editor-palette.js';

// ── 表头字段编辑（阶段5.6b-1）────────────────────────────────────────────────
// 只管标题/作曲/速度这三样：它们在 SVG 上**没有对应图元**，没得可点，只能给表单。
// 调号与拍号走另一条路——它们是画出来的，用户已定"点谱面就地编辑"（5.6b-2/b-3）。

/** 表单字段 → 模型字段。速度是数字，另外两个是字符串。 */
const ED_HEADER_FIELDS = [
  { input: 'ed-hdr-title', field: 'title', numeric: false },
  { input: 'ed-hdr-composer', field: 'composer', numeric: false },
  { input: 'ed-hdr-tempo', field: 'tempo', numeric: true },
];

/** 用模型的值刷新表单。**跳过正在编辑的那个框**，否则会把用户打了一半的字冲掉。 */
export function edSyncHeaderForm() {
  $('ed-gr-toolbar').classList.toggle('hidden', !ed.doc);
  $('ed-palette').classList.toggle('hidden', !ed.doc || !edPaletteOpen);   // 开关在工具条上，跟着它一起收
  edSyncFollowers();
  if (!ed.doc) { edCloseHdrPop(); return; }
  edSyncZoomUI();
  const measures = Math.max(...ed.doc.sections.map((sec) => sec.measures.length), 0);
  $('ed-gr-goto').min = String(barNumber(0, edBars(0)));
  $('ed-gr-goto').max = String(Math.max(1, barNumber(measures - 1, edBars(0))));
  for (const { input, field } of ED_HEADER_FIELDS) {
    const el = $(input);
    if (el === document.activeElement) continue;
    const value = ed.doc[field];
    el.value = value ? String(value) : '';      // 没写速度时模型里是 0
  }
}

/**
 * 提交一个表头字段。
 *
 * 绑的是 `change` 而不是 `input`：`input` 每敲一个字符都触发，撤销栈会被打字过程
 * 塞满——而 B5③ 要求撤销粒度是**一次语义操作**。`change` 在失焦或回车时才发出，
 * 正好一次编辑一条记录。值没变时 `set_doc_field` 会拒绝，所以点进点出不留痕迹。
 */
async function edCommitHeaderField(spec) {
  if (!ed.doc || !ed.history) return;
  const el = $(spec.input);
  let value;
  if (spec.numeric) {
    const n = parseInt(el.value, 10);
    // 速度非法（0、负数、文字）或清空就退回模型现值，不写进去——与其存一个
    // 序列化不出来的 tempo，不如让输入框弹回去，用户一眼看得见没生效。
    if (!Number.isFinite(n) || n <= 0) { edSyncHeaderForm(); return; }
    value = n;
  } else {
    value = el.value.trim();
  }
  if (!await edConfirmFirstEdit()) { edSyncHeaderForm(); return; }
  if (!ed.history.do({ type: 'set_doc_field', field: spec.field, value })) {
    edSyncHeaderForm();   // 被拒（多半是值没变）——让表单与模型保持一致
    return;
  }
  // 表头改动不牵涉任何音符地址，选区/光标原样留着即可。
  await edPushModel(edFocusedRef(), ed.selection ? ed.selection.focus : 0);
}

for (const spec of ED_HEADER_FIELDS) {
  $(spec.input).addEventListener('change', () => edCommitHeaderField(spec));
}

// ── 表头浮层（阶段 8.0c）──────────────────────────────────────────────────────
// 标题/作曲/速度原是谱面上方常驻的一排表单，占去约 130 px 谱面高度（窄屏还折成两行）。
// 改成浮层：工具条上的「表头」按钮打开，点谱面上画出的标题或作曲也能打开——与调号、
// 拍号的就地编辑同一个手势。提交仍走各输入框的 change（失焦或回车），一次编辑一条撤销。
let edHdrPopOpen = false;

function edCloseHdrPop() {
  edHdrPopOpen = false;
  $('ed-hdrpop').classList.add('hidden');
}

/** `focus` names the field to put the caret in: the one the user clicked on the score. */
function edOpenHdrPop(target, focus = 'ed-hdr-title') {
  if (!ed.doc) return;
  edSyncHeaderForm();
  edPositionPopover($('ed-hdrpop'), target);
  edHdrPopOpen = true;
  const el = $(focus);
  el.focus();
  if (el.select) el.select();
}

$('ed-gr-hdr').addEventListener('click', (e) => {
  const wasOpen = edHdrPopOpen;
  edClosePopovers();
  if (!wasOpen) edOpenHdrPop(e.currentTarget);
});

// 回车：change 已经提交了，收起浮层回到谱面。Esc：放弃没提交的输入、收起。两者都把焦点
// 交还给页面，键盘编辑接着可用。截住冒泡——document 上的 Esc 监听器会清选区。
$('ed-hdrpop').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') {
    for (const { input, field } of ED_HEADER_FIELDS) {
      const value = ed.doc ? ed.doc[field] : null;
      $(input).value = value === null || value === undefined ? '' : String(value);
    }
  }
  if (document.activeElement) document.activeElement.blur();   // 回车时这一下触发 change
  edCloseHdrPop();
});

// ── 调号就地编辑（阶段5.6b-2）────────────────────────────────────────────────
// 用户已定：点谱面上画出来的调号直接改，用下拉栏而不是自由文本，且**不提供
// "升/降半音"按钮**——升降半音必须替用户决定同音异名怎么拼，而首调记谱下用户
// 本来就按"这首是什么调"在想。
//
// 首调记谱下改调号**就是整曲移调**：音符数字一个都不动，变的是每个数字对应的
// 绝对音高。midi 是派生字段，Python 侧过桥时按新调号统一重算，所以这里只改
// 一个字符串就够了，不需要遍历音符。

export let edKeyPopOpen = false;

function edPopulateTonics(sel) {
  if (sel.options.length) return;
  for (const k of KEY_TONICS) {
    const opt = document.createElement('option');
    opt.value = k;
    // 与新建向导一致，界面上用真正的乐理符号，值仍是 ASCII 的 '#'/'b'。
    opt.textContent = k.replace('#', '♯').replace('b', '♭');
    sel.appendChild(opt);
  }
}

/** Selects *value*, adding it when a hand-written file has one the list has not: the first would show in its place. */
function edSelect(sel, value) {
  if (![...sel.options].some((o) => o.value === value)) sel.add(new Option(value, value));
  sel.value = value;
}

function edCloseKeyPop() {
  edKeyPopOpen = false;
  $('ed-keypop').classList.add('hidden');
}

/** 把浮层摆到被点中的调号字样下方，位置相对 #ed-gr-stage。 */
function edOpenKeyPop(target) {
  if (!ed.doc) return;
  edPopulateTonics($('ed-keypop-tonic'));
  const { degree, tonic } = parseKeyHeader(ed.doc.key_header);
  $('ed-keypop-mode').value = degree === '6' ? 'minor' : 'major';
  edSelect($('ed-keypop-tonic'), tonic);

  edPositionPopover($('ed-keypop'), target);
  edKeyPopOpen = true;
}

/** 把浮层摆到被点中的那个字样下方（位置相对 #ed-gr-stage，它是定位参照）。 */
function edPositionPopover(pop, target) {
  pop.classList.remove('hidden');
  const stageEl = $('ed-gr-stage');
  const stage = stageEl.getBoundingClientRect();
  const box = target.getBoundingClientRect();
  // 按钮在工具条右端（力度、表头）时，左对齐会让浮层伸出谱面卡片——收回到右边界以内。
  const maxLeft = stageEl.clientWidth - pop.offsetWidth - 4;
  pop.style.left = `${Math.max(4, Math.min(box.left - stage.left, maxLeft))}px`;
  // 下面放不下就放到上面：谱面最后几行也要够得着「确定」
  const below = box.bottom - stage.top + 6;
  const fits = below + pop.offsetHeight <= stageEl.clientHeight;
  pop.style.top = `${fits ? below : Math.max(4, box.top - stage.top - pop.offsetHeight - 6)}px`;
}

async function edCommitKey() {
  if (!ed.doc || !ed.history) return;
  const degree = $('ed-keypop-mode').value === 'minor' ? '6' : '1';
  const header = formatKeyHeader(degree, $('ed-keypop-tonic').value);
  edCloseKeyPop();
  if (!await edConfirmFirstEdit()) return;
  if (!ed.history.do({ type: 'set_doc_field', field: 'key_header', value: header })) return;
  toast(t('w.ed.key_changed', { k: header }));
  // 调号不牵涉音符地址，选区原样保留。
  await edPushModel(edFocusedRef(), ed.selection ? ed.selection.focus : 0);
}

$('ed-keypop-mode').addEventListener('change', edCommitKey);
$('ed-keypop-tonic').addEventListener('change', edCommitKey);

// ── 拍号就地编辑（阶段5.6b-3）──────────────────────────────
// 改拍号**不重新分小节**（B5② 仅警告不自动调整）：小节内容一字不动，
// 只换标记，超/欠拍交给校验层标黄。分母用下拉而不是自由输入，把 `4/0`
// 这类值挡在源头——它曾让 blankMeasureNotes 死循环把页面卡死（5.5a 实测）。

export let edTimePopOpen = false;

function edPopulateDenominators(sel) {
  if (sel.options.length) return;
  for (const d of TIME_SIG_DENOMINATORS) {
    const opt = document.createElement('option');
    opt.value = String(d);
    opt.textContent = String(d);
    sel.appendChild(opt);
  }
}

function edCloseTimePop() {
  edTimePopOpen = false;
  $('ed-timepop').classList.add('hidden');
}

// ── 从某一小节起换拍号、调号、速度 ────────────────────────────────────────────
// 点谱面上中途印出的记号，或用右键菜单打开。三样一次改完，是一条撤销；与前面相同的就不算变化。

export let edChangeAt = null;      // 浮层开着时：从哪里起，{ section, measure }

export function edCloseChangePop() {
  edChangeAt = null;
  $('ed-changepop').classList.add('hidden');
}

/** Opens the meter, key and tempo that hold from *at* on, below *target*, with the caret in the *focus* field. */
export function edOpenChangePop(at, target, focus = 'ed-changepop-num') {
  if (!ed.doc) return;
  edClosePopovers();
  if (at.measure && ed.doc.sections.some((s) => at.measure < s.measures.length && !mayChangeAt(s, at.measure))) {
    toast(t('w.ed.no_change_here'));
    return;
  }
  const now = inForceAt(ed.doc, at);
  $('ed-changepop-from').textContent = t('w.ed.change_from', { n: barNumber(at.measure, edBars(at.section)) });
  edPopulateDenominators($('ed-changepop-den'));
  const { num, den } = parseTimeSig(now.meter);
  $('ed-changepop-num').value = String(num);
  edSelect($('ed-changepop-den'), String(den));
  edPopulateTonics($('ed-changepop-tonic'));
  const { degree, tonic } = parseKeyHeader(now.key);
  $('ed-changepop-mode').value = degree;
  edSelect($('ed-changepop-tonic'), tonic);
  $('ed-changepop-qpm').value = now.tempo === '4=0' ? '' : now.tempo.slice(2);
  $('ed-changepop-qpm').disabled = at.measure >= ed.doc.sections[0].measures.length;
  $('ed-changepop-remove').classList.toggle('hidden', !at.measure
    || !ed.doc.sections.some((s) => (s.changes || []).some((c) => c.at === at.measure)));
  edPositionPopover($('ed-changepop'), target);
  edChangeAt = { section: at.section, measure: at.measure };
  $(focus).focus();
  if ($(focus).select) $(focus).select();
}

/** Makes *wanted* (see changeCommands) hold from where the popover was opened, and closes that. */
async function edCommitChange(wanted) {
  const { measure } = edChangeAt;
  edCloseChangePop();
  if ((wanted && !Object.keys(wanted).length) || !await edConfirmFirstEdit()) return;
  if (!ed.history.doGroup(changeCommands(ed.doc, measure, wanted))) return;
  await edPushModel(edFocusedRef(), ed.selection ? ed.selection.focus : 0);
}

$('ed-changepop').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!edChangeAt || !e.target.reportValidity()) return;
  const now = inForceAt(ed.doc, edChangeAt);
  const wanted = {
    meter: `${Number($('ed-changepop-num').value)}/${$('ed-changepop-den').value}`,
    key: `${$('ed-changepop-mode').value}=${$('ed-changepop-tonic').value}`,
    tempo: `4=${Number($('ed-changepop-qpm').value)}`,
  };
  // 没动过的不写：各声部的调号可以本来就不同
  edCommitChange(Object.fromEntries(Object.entries(wanted).filter(([kind, token]) => token !== now[kind])));
});
$('ed-changepop-remove').addEventListener('click', () => edCommitChange(null));
$('ed-changepop').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target === e.currentTarget) e.target.requestSubmit();   // 点过浮层空白处，焦点在浮层自己身上
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  document.activeElement.blur();
  edCloseChangePop();
});

export function edClosePopovers() {
  edCloseChangePop();
  edCloseKeyPop();
  edCloseTimePop();
  edCloseHdrPop();
}

function edOpenTimePop(target) {
  if (!ed.doc || !ed.doc.sections || !ed.doc.sections.length) return;
  edPopulateDenominators($('ed-timepop-den'));
  const { num, den } = parseTimeSig(ed.doc.sections[0].time_sig);
  $('ed-timepop-num').value = String(num);
  $('ed-timepop-den').value = String(TIME_SIG_DENOMINATORS.includes(den) ? den : 4);
  edPositionPopover($('ed-timepop'), target);
  edTimePopOpen = true;
}

async function edCommitTimeSig() {
  if (!ed.doc || !ed.history || !ed.doc.sections.length) return;
  // 弱起后缀（`3/4,8` 里的 `8`）记的是"第一小节是个几分音符的弱起"，与
  // 拍号无关，改拍号时必须原样带着走——本地语料里有 5 个文件带它。
  const { pickup } = parseTimeSig(ed.doc.sections[0].time_sig);
  const value = formatTimeSig(
    parseInt($('ed-timepop-num').value, 10), $('ed-timepop-den').value, pickup);
  edCloseTimePop();
  if (!await edConfirmFirstEdit()) return;
  if (!ed.history.do({ type: 'set_time_sig', value })) return;
  toast(t('w.ed.time_changed', { t: value }));
  await edPushModel(edFocusedRef(), ed.selection ? ed.selection.focus : 0);
}

$('ed-timepop-num').addEventListener('change', edCommitTimeSig);
$('ed-timepop-den').addEventListener('change', edCommitTimeSig);

// fork 给调号与拍号字样都打了 data-signature（5.6b-2 加的，此前是匿名
// <text>，没有任何可命中的属性）。换行排版时两者画在第一行行首的组里，
// 不换行时在固定 overlay 里，都带这个标记。
$('ed-gr-container').addEventListener('click', (e) => {
  const header = e.target.closest ? e.target.closest('[data-header]') : null;
  if (header) {
    e.stopPropagation();
    const wasOpen = edHdrPopOpen;
    edClosePopovers();
    if (!wasOpen) edOpenHdrPop(header, header.getAttribute('data-header') === 'composer' ? 'ed-hdr-composer' : 'ed-hdr-title');
    return;
  }
  const change = e.target.closest ? e.target.closest('[data-change]') : null;
  if (change) {
    e.stopPropagation();
    if (edDrawnIsBehind()) return;
    const section = [...$('ed-gr-container').children].indexOf(change.closest('.graphical-staff'));
    const start = Number(change.getAttribute('data-change'));
    const slot = edSlotsOf(section).find((s) => Math.abs(s.start - start) < 1e-6);
    const field = { key: 'ed-changepop-tonic', time: 'ed-changepop-num' }[change.dataset.signature] || 'ed-changepop-qpm';
    if (slot) edOpenChangePop({ section, measure: slot.ref.measure }, change, field);
    return;
  }
  if (e.target.closest && e.target.closest('[data-tempo]')) {
    e.stopPropagation();
    edClosePopovers();
    edOpenHdrPop(e.target.closest('[data-tempo]'), 'ed-hdr-tempo');
    return;
  }
  const hit = e.target.closest ? e.target.closest('[data-signature]') : null;
  if (!hit) return;
  e.stopPropagation();   // 别让它冒泡成"点空白处取消选择"
  const kind = hit.getAttribute('data-signature');
  const wasOpen = kind === 'key' ? edKeyPopOpen : edTimePopOpen;
  edClosePopovers();
  if (wasOpen) return;                      // 再点一下就关掉
  if (kind === 'key') edOpenKeyPop(hit);
  else if (kind === 'time') edOpenTimePop(hit);
});

document.addEventListener('click', (e) => {
  if (!edKeyPopOpen && !edTimePopOpen && !edHdrPopOpen && !edChangeAt) return;
  // 表头浮层的开关按钮自己会 toggle，别让这里抢在前头把它关掉又打开。
  if (e.target.closest && e.target.closest('#ed-keypop, #ed-timepop, #ed-hdrpop, #ed-changepop, #ed-gr-hdr, #ed-menu')) return;
  edClosePopovers();
});
