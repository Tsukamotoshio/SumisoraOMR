// webui/static/js/editor-input.js — 录入模式：插入光标与逐音录入。
'use strict';

import { $, t } from './core.js';
import { enterNoteCommands, noteRef, steppedDuration } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edReveal, edCaretGeometry } from './editor-score.js';
import { edSay, edSyncStatus } from './editor-status.js';
import { SVGNS } from './editor-select.js';
import { edFocusedRef, edPushModel, edConfirmFirstEdit } from './editor-edit.js';

// ── 录入模式（阶段5.4，B5① 已定的"甲：显式双模式"）──────────────────────────
// 两种模式泾渭分明，照抄 MuseScore 的心智模型：
//   选择模式（默认）：按 1–7 是**改**光标所在音符的音高；
//   录入模式（Shift+N 进出）：按 1–7 是**插入**一个新音符，光标随之前进。
// 同一个键在两种模式下做两件事，正是显式双模式的全部意义——不必为"插入"另找
// 一套组合键，代价是用户得知道自己在哪个模式里，所以模式必须一眼可见（工具条
// 上的胶囊标签 + 谱面上闪烁的插入光标）。
//
// 为什么是 Shift+N 而不是裸 n：小写 n 在选择模式下已经是"还原号"（本位音），
// 那是 B5④ 定的常用键。大写 N 与计划里写的"N 键"字面一致，又不与之冲突。
//
// 光标与选中是两个东西。选中指向**一个已存在的音符**，只能落在画得出来的音符
// 上；而录入光标指向**下一个音符会插进哪里**，必须能停在休止符和延音横线上——
// 空白谱通篇就只有这两样东西（4/4 的空小节是 `0 - - -`，解析成 1 个休止符 +
// 3 个延音横线），光标要是也只能停在音符上，在空白谱上就无处可去，而"从零录入
// 一个小节"恰恰是本阶段的验收目标。这就是 Python 侧除 notes 之外还要送一份
// slots（每个模型音符一个，含休止符与横线）的原因。

// 录入时的"当前音符属性"，沿用 MuseScore 的黏滞语义：设一次，之后每个新音符都
// 用它，直到再改。比"每个音符敲完再修"少一半按键，也让 1234 连打的结果可预期。
let edInputAttrs = { duration: 1.0, duration_dots: 0, octave: 0, accidental: '' };

/** 取某个分段的槽位数组。 */
export function edSlotsOf(section) {
  return ed.sectionSlots[section] || [];
}

/** 光标所在槽位的起始时刻（四分音符为单位）；末尾追加位取谱段总长。 */
function edCursorStart() {
  if (!ed.cursor) return null;
  const slots = edSlotsOf(ed.cursor.section);
  const hit = slots.find(
    (s) => s.ref.measure === ed.cursor.measure && s.ref.index === ed.cursor.index);
  if (hit) return hit.start;
  // 追加位：落在最后一个槽位的末尾。
  const before = slots.filter(
    (s) => s.ref.measure < ed.cursor.measure
      || (s.ref.measure === ed.cursor.measure && s.ref.index < ed.cursor.index));
  if (!before.length) return slots.length ? slots[0].start : 0;
  const last = before[before.length - 1];
  return last.start + (last.duration || 0);
}

export function edRenderCursor() {
  if (ed.inputMode) edSyncStatus();
  const container = $('ed-gr-container');
  container.querySelectorAll('.jp-caret').forEach((el) => el.remove());
  if (!ed.inputMode || !ed.cursor) return;
  const staff = container.children[ed.cursor.section];
  if (!staff) return;
  const at = edCursorStart();
  if (at === null) return;
  const geom = edCaretGeometry(staff, at);
  if (!geom || !geom.layer) return;
  const rect = document.createElementNS(SVGNS, 'rect');
  rect.setAttribute('class', 'jp-caret');
  rect.setAttribute('x', `${geom.x - 1}`);
  rect.setAttribute('y', `${geom.y}`);
  rect.setAttribute('width', '2');
  rect.setAttribute('height', `${geom.height}`);
  geom.layer.appendChild(rect);
  // 阶段5.6c-2：光标走到哪谱面跟到哪。不跟的话，往右敲几下就在看不见的地方录入
  // 了——阶段5.6c-1 刚把光标从会被裁掉的 overlay 里救出来，它才刚刚变得"画得
  // 出来"；要真能用，还得能"跟得上"。
  edReveal(rect);
}

/** 工具条上的模式标签：模式 + 当前时值/八度/临时记号，一眼看全录入状态。 */
function edRenderModeChip() {
  const chip = $('ed-gr-mode');
  chip.classList.toggle('hidden', !ed.inputMode);
  if (!ed.inputMode) return;
  const { duration, duration_dots: dots, octave, accidental } = edInputAttrs;
  const beats = dots > 0 ? `${duration / 1.5}.` : `${duration}`;
  const marks = (accidental || '')
    + (octave > 0 ? '↑'.repeat(octave) : '')
    + (octave < 0 ? '↓'.repeat(-octave) : '');
  chip.textContent = `${t('w.ed.input_mode')} ${beats}${marks ? ' ' + marks : ''}`;
}

/** 把光标挪到合法位置：越过小节末尾就进下一小节，全谱末尾停在追加位。 */
export function edNormalizeCursor() {
  if (!ed.cursor || !ed.doc) return;
  const section = ed.doc.sections[ed.cursor.section];
  if (!section || !section.measures.length) { ed.cursor = null; return; }
  let { measure, index } = ed.cursor;
  // 先把小节号夹回有效范围。删掉末小节之后光标会正好指到"末小节+1"，而下面
  // 那个 while 只搬运 index 的溢出、从不动越界的 measure——不夹的话光标会停
  // 在一个不存在的小节上：谱面上照常画着，敲音符却什么都不发生（插入命令拿
  // 不到那个小节，直接被拒绝），而且没有任何提示。
  measure = Math.max(0, Math.min(measure, section.measures.length - 1));
  while (measure < section.measures.length - 1 && index >= section.measures[measure].length) {
    index -= section.measures[measure].length;
    measure += 1;
  }
  const last = section.measures[measure] || [];
  // 末小节允许 index === 长度（追加位），这样谱尾还能继续往后录。
  index = Math.max(0, Math.min(index, last.length));
  ed.cursor = { section: ed.cursor.section, measure, index };
}

export function edMoveCursor(delta) {
  ed.playElsewhere = true;
  if (!ed.cursor || !ed.doc) return;
  const section = ed.doc.sections[ed.cursor.section];
  if (!section) return;
  let { measure, index } = ed.cursor;
  index += delta;
  while (index < 0 && measure > 0) {
    measure -= 1;
    index += section.measures[measure].length;
  }
  ed.cursor = { section: ed.cursor.section, measure, index: Math.max(0, index) };
  edNormalizeCursor();
  edRenderCursor();
}

/** Moves the cursor to the start of another measure; past the last one, to the end of the part. */
export function edMoveCursorByMeasure(delta) {
  if (!ed.cursor || !ed.doc) return;
  ed.playElsewhere = true;
  const { section, measure, index } = ed.cursor;
  const last = measure + delta >= ed.doc.sections[section].measures.length;
  if (last) ed.cursor = { section, measure: Infinity, index: Infinity };
  else ed.cursor = { section, measure: Math.max(0, measure + (delta < 0 && index > 0 ? delta + 1 : delta)), index: 0 };
  edNormalizeCursor();
  edRenderCursor();
}

/** *at*: the slot to start entering from; the selected note when left out. */
export function edSetInputMode(on, at = null) {
  ed.inputMode = !!on;
  if (ed.inputMode) {
    // 进入录入模式：从当前选中的音符起录；没有选中就从谱头起。
    const ref = at || edFocusedRef();
    ed.cursor = ref
      ? { section: ref.section, measure: ref.measure, index: ref.index }
      : { section: 0, measure: 0, index: 0 };
    edNormalizeCursor();
  } else {
    ed.cursor = null;
  }
  edRenderModeChip();
  edRenderCursor();
  edSay(t(ed.inputMode ? 'w.ed.input_mode_on' : 'w.ed.input_mode_off'));
}

/** 用当前黏滞属性造一个待插入的音符。 */
function edNoteToInsert(symbol) {
  const isRest = symbol === '0';
  return {
    symbol,
    accidental: isRest ? '' : edInputAttrs.accidental,
    upper_dots: isRest ? 0 : Math.max(0, edInputAttrs.octave),
    lower_dots: isRest ? 0 : Math.max(0, -edInputAttrs.octave),
    duration: edInputAttrs.duration,
    duration_dots: edInputAttrs.duration_dots,
    // midi 是派生字段：Python 侧 jianpu_doc_from_dict 会按 key_header 重算，
    // 前端算一份只会多一处能与它不一致的地方。
    midi: null,
    is_rest: isRest,
    lyrics: {},
  };
}

/** 在光标处录入一个音符（决议"丙"：插入并从后面吃掉同样的时值），光标前进。 */
export async function edInsertAtCursor(symbol) {
  if (!ed.doc || !ed.history || !ed.cursor) return;
  if (!await edConfirmFirstEdit()) return;
  const at = noteRef(ed.cursor.section, ed.cursor.measure, ed.cursor.index);
  const cmds = enterNoteCommands(ed.doc, at, edNoteToInsert(symbol));
  if (!cmds || !ed.history.doGroup(cmds)) return;
  ed.cursor = { section: at.section, measure: at.measure, index: at.index + 1 };
  edNormalizeCursor();
  await edPushModel(null, 0);
}

/** 录入时的时值、八度、附点、升降号都是黏滞属性：设一次，之后每个新音符都用它，不改已录入的音符。 */
export function edSetInputAttrs(change) {
  Object.assign(edInputAttrs, change);
  edRenderModeChip();
}
export const edInputOctave = (delta) => edSetInputAttrs({ octave: Math.max(-3, Math.min(3, edInputAttrs.octave + delta)) });
export const edInputStep = (dir) => edSetInputAttrs(steppedDuration(edInputAttrs, dir) || {});
export function edInputDot() {
  const dotted = edInputAttrs.duration_dots > 0;
  edSetInputAttrs({ duration_dots: dotted ? 0 : 1, duration: dotted ? edInputAttrs.duration / 1.5 : edInputAttrs.duration * 1.5 });
}
