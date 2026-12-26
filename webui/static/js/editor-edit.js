// webui/static/js/editor-edit.js — 编辑：命令送进模型、写回文本与谱面，撤销，增删小节，复制粘贴。
'use strict';

import { $, api, t, toast } from './core.js';
import { cutCommands, deleteCommands } from './jianpu-tuplets.js';
import {
  getNote, allRefs, barQuarterLength, blankMeasureNotes, extractFragment, meterAt, noteRef, orderBatch, pasteMeasuresCommands,
  pasteNotesCommands, selectionSpan, steppedDuration,
} from './jianpu-edit.js';
import { changeWouldOpen } from './jianpu-repeats.js';
import { ed } from './editor-state.js';
import { edRunLint, edSetDirty, edUpdateGutter } from './editor-text.js';
import { edDrawRenders, edGraphicalTimer, edParseProblem } from './editor-score.js';
import { edSay, edSyncFollowers } from './editor-status.js';
import { edSelectionRange, edRenderSelection, edEndLasso } from './editor-select.js';
import { edRenderCursor, edNormalizeCursor } from './editor-input.js';
import { edSyncHeaderForm } from './editor-header.js';

// ── 键盘编辑（阶段5.3b）──────────────────────────────────────────────────────
// 一次按键 → 一条语义命令 → 命令栈（阶段5.1）改常驻模型 → 模型过桥序列化
// （阶段5.3a）→ 回来的文本灌进 textarea、回来的 renders 直接重画。
// 注意方向：**模型是事实源**，文本和图形都是它的投影。所以这里不去拼文本、
// 也不重新解析，只把模型算出来的结果铺到两个视图上。

/** 选中焦点音符在模型里的地址（渲染投影是有损的，靠 Python 带回的 ref 反查）。 */
export function edFocusedRef() {
  if (!ed.selection) return null;
  const notes = ed.sectionNotes[ed.selection.section] || [];
  const note = notes[ed.selection.focus];
  if (!note || !note.ref) return null;
  return noteRef(ed.selection.section, note.ref.measure, note.ref.index);
}

/** 编辑后把选区落回同一个音符；音符已被删掉时退而选原位置上的那个。 */
function edReselect(ref, fallbackIndex, lastRef) {
  if (!ref) { edSyncFollowers(); return; }   // 选区多半刚被清掉（删除、粘贴之后）
  const notes = ed.sectionNotes[ref.section] || [];
  const locate = (r) => notes.findIndex(
    (n) => n.ref && n.ref.measure === r.measure && n.ref.index === r.index);
  let index = locate(ref);
  if (index < 0) index = Math.min(fallbackIndex, notes.length - 1);
  if (index < 0) { ed.selection = null; edRenderSelection(); return; }
  // 批量变换之后整段应当仍然选中——否则用户想连着按两次（比如升八度再升一次）
  // 第二次就只作用在一个音符上了。lastRef 缺省时退化成原来的单音符行为。
  let focus = index;
  if (lastRef) {
    const last = locate(lastRef);
    if (last >= 0) focus = last;
  }
  ed.selection = { section: ref.section, anchor: index, focus };
  edRenderSelection();
  ed.playElsewhere = true;
}

/** 把当前模型送去序列化，并用返回结果刷新两个视图。 */
export function edPushModel(...args) {
  edPushesOut += 1;
  edEndLasso();   // 框选认的是旧画面上的音
  const push = edSendModel(...args).finally(() => { edPushesOut -= 1; });
  edPushing = Promise.allSettled([edPushing, push]);
  return push;
}

export let edPushing = Promise.resolve();   // 还在路上的图形编辑
export let edPushesOut = 0;
let edPushSeq = 0;     // 发出的次序；桥的每次调用各在一个线程里，回来的次序不保证
let edPushShown = 0;

/** True while the drawn score is behind the model or the text: what is seen there may be something else by now. */
export const edDrawnIsBehind = () => edPushesOut > 0 || ed.drawnText !== $('ed-text').value;

/** Refuses a graphical edit, saying why, while the text holds something the model does not: the edit would write over it. */
function edTextIsAhead() {
  if (edPushesOut || ed.drawnText === $('ed-text').value) return false;
  toast(t('w.ed.text_ahead', { why: edParseProblem }), { severity: 'warning' });
  return true;
}

/** The text to save or print: waits for a graphical edit still on its way into the text box. */
export async function edSettledText() {
  await edPushing;
  return $('ed-text').value;
}

async function edSendModel(keepRef, fallbackIndex, lastRef) {
  const gen = ed.loadGen;
  const seq = ++edPushSeq;
  edSetDirty(true);   // 模型已经改了：结果回来之前点“返回”也要问
  const r = await api().editor_apply_doc(ed.doc);
  if (gen !== ed.loadGen || seq < edPushShown) return;   // 等待期间打开了别的文件，或更新的一次已经先回来
  edPushShown = seq;
  if (!r.ok) {
    toast(t('w.ed.edit_failed', { e: r.error || '' }), { severity: 'error' });
    return;
  }
  // 程序化赋值不会触发 'input' 事件，所以不会反过来又踢一次"文本改了→重解析"
  // 的防抖链路（那会把刚生成的模型再解析一遍，白跑且可能覆盖选区）。代价是
  // input 处理器顺带做的那几件事得在这里自己做一遍。
  const ta = $('ed-text');
  ta.value = r.text;
  edUpdateGutter();
  edRunLint();
  clearTimeout(edGraphicalTimer);   // 作废可能还在等的那次文本触发重绘
  await edDrawRenders(r.renders);
  ed.drawnText = r.text;
  // 函数：到这时才问该选谁。歌词录入一个音接一个音，画完这次时用户多半已经在下一个音上了
  edReselect(typeof keepRef === 'function' ? keepRef() : keepRef, fallbackIndex, lastRef);
  edRenderCursor();
  edSyncHeaderForm();
}

/**
 * 首次图形编辑前的一次性确认。返回 false 表示用户选择了取消，调用方必须在
 * **改动模型之前**就此收手——所以每个会改模型的入口都在最前面 await 它，而不是
 * 等到 edPushModel 再拦（那时命令已经施加，还得再撤回去）。
 */
export async function edConfirmFirstEdit() {
  if (edTextIsAhead()) return false;
  if (!ed.lossy || ed.lossyAcked) return true;
  const parts = [];
  if (ed.lossy.comments) parts.push(t('w.ed.lossy_comments', { n: ed.lossy.comments }));
  if (ed.lossy.layout) parts.push(t('w.ed.lossy_layout'));
  if (ed.lossy.syllables) parts.push(t('w.ed.lossy_syllables', { n: ed.lossy.syllables }));
  if (!confirm(t('w.ed.lossy_confirm', { what: parts.join(t('w.ed.lossy_join')) }))) return false;
  ed.lossyAcked = true;
  return true;
}

/** 选区里每个音符的模型地址，按谱面顺序（阶段5.6a 批量变换的作用域）。 */
export function edSelectedRefs() {
  const range = edSelectionRange();
  if (!range) return [];
  const notes = ed.sectionNotes[range.section] || [];
  const refs = [];
  for (let i = range.from; i <= range.to; i++) {
    const note = notes[i];
    if (note && note.ref) refs.push(noteRef(range.section, note.ref.measure, note.ref.index));
  }
  return refs;
}

/**
 * 对整个选区施加一批命令，作为**一次**撤销（阶段5.6a）。
 *
 * 选中什么就作用在什么上——选区在谱面上是看得见的蓝底，所以这不会造成"我以为
 * 只改一个音符"的意外，而且与 MuseScore 的行为一致。
 *
 * *cmds* 与 *refs* 一一对应；某个音符上这个键没有意义时（比如时值已到阶梯尽头）
 * 对应项是 null，orderBatch 会把它滤掉——其余音符照常生效，不因一个到顶的音符
 * 让整次操作作废。
 */
export async function edRunSelectionCommands(cmds, refs) {
  if (!ed.doc || !ed.history) return;
  if (!await edConfirmFirstEdit()) return;
  const ordered = orderBatch(cmds);
  if (!ordered.length) return;
  const structural = ordered.some((c) => c.type === 'delete_note');
  const fallbackIndex = ed.selection ? Math.min(ed.selection.anchor, ed.selection.focus) : 0;
  if (!ed.history.doGroup(ordered)) return;
  if (structural) {
    // 选中的音符已经不存在了，没有"原位置"可留——显式清空，别让选区
    // 带着旧下标继续指向别的音符（5.5a 删小节时踩过同一个坑）。
    ed.selection = null;
    await edPushModel(null, 0);
    return;
  }
  await edPushModel(refs[0], fallbackIndex, refs[refs.length - 1]);
}

export async function edUndoRedo(redo) {
  while (edPushesOut) await edPushing;   // 连按时一步一步来：上一步画完，选区的地址才对得上
  if (!ed.doc || !ed.history || edTextIsAhead()) return;
  const keepRef = edFocusedRef();
  const kept = edModelNote(keepRef);
  const fallbackIndex = ed.selection ? ed.selection.focus : 0;
  if (!(redo ? ed.history.redo() : ed.history.undo())) return;
  // 选区回到那一步之前的样子（#15）。那时什么也没选，就留着现在选的音——只要它还在谱里
  const mark = ed.inputMode ? null : ed.history.restored;
  if (mark) { await edPushModel(mark.anchor, fallbackIndex, mark.focus); return; }
  const still = kept && allRefs(ed.doc).find((ref) => getNote(ed.doc, ref) === kept);
  if (!still) ed.selection = null;
  await edPushModel(still || null, fallbackIndex);
}

/** The command an editing action (an id of shortcuts.js) means for one note, or null when it means nothing there. */
function edNoteCommand(action, ref, key) {
  switch (action) {
    case 'pitch': return { type: 'set_pitch', ref, symbol: key };
    case 'rest': return { type: 'set_rest', ref };
    case 'octave-up': return { type: 'set_octave', ref, delta: 1 };
    case 'octave-down': return { type: 'set_octave', ref, delta: -1 };
    case 'dot': return edModelNote(ref).tuplet ? null : { type: 'toggle_dot', ref };   // 连音里的时值不改
    case 'sharp': return { type: 'set_accidental', ref, accidental: '#' };
    case 'flat': return { type: 'set_accidental', ref, accidental: 'b' };
    case 'natural': return { type: 'set_accidental', ref, accidental: '' };
    case 'longer':
    case 'shorter': {
      // 时值靠模型里的当前值算下一档，而不是靠渲染投影里的 length——投影已经把
      // 延音横线折进前一个音符，读它会算错。批量时每个音符各算各的，所以这里必须
      // 按 ref 取，不能沿用焦点音符。
      const model = edModelNote(ref);
      const next = model && !model.tuplet && steppedDuration(model, action === 'longer' ? 1 : -1);
      return next ? { type: 'set_duration', ref, ...next } : null;
    }
    default: return null;
  }
}

/** Runs an editing action on **the whole selection** (阶段5.6a); false when there is nothing for it to do. */
export function edEditSelection(action, key) {
  const refs = edSelectedRefs();
  const cmds = action === 'delete-note' ? deleteCommands(ed.doc, refs) : refs.map((ref) => edNoteCommand(action, ref, key));
  if (!cmds.some(Boolean)) return false;
  return edRunSelectionCommands(cmds, refs);
}

// ── 小节插入/删除（阶段5.5a）─────────────────────────────────────────────────
// 计划文档明确写了键位：`Enter` 插入小节。删除没有明确写，照抄 MuseScore 的
// "Ctrl+Delete 删除选中小节"——与已经建立的"照抄 MuseScore 肌肉记忆"基调一致，
// 且不会跟已占用的 Delete（删音符）/Backspace（录入模式回退）冲突。
// 两个操作在选择模式和录入模式下语义相同：都是对"光标/选中音符所在的那个小节"
// 动手，所以先统一算出"当前在哪个小节"，两条路径共用。

/** 当前操作对象所在的小节地址；选择模式看选中音符，录入模式看光标。 */
function edCurrentMeasureRef() {
  if (ed.inputMode) return ed.cursor ? { section: ed.cursor.section, measure: ed.cursor.measure } : null;
  const ref = edFocusedRef();
  return ref ? { section: ref.section, measure: ref.measure } : null;
}

/**
 * Where the selected notes are once *delta* measures have gone in (or out) at measure *from* of *section*:
 * [first, last], or null with nothing selected or one of them in a measure being taken out.
 */
function edSelectionMoved(section, from, delta) {
  const refs = edSelectedRefs();
  if (!refs.length) return null;
  const moved = (ref) => (ref.section === section && ref.measure >= from ? { ...ref, measure: ref.measure + delta } : ref);
  if (delta < 0 && refs.some((r) => r.section === section && r.measure === from)) return null;
  return [moved(refs[0]), moved(refs[refs.length - 1])];
}

/** 在 *at*（缺省为当前小节）之后插入一个空白小节（内容按当前拍号贪心拆成休止符）。 */
export async function edInsertMeasure(at = edCurrentMeasureRef()) {
  if (!ed.doc || !ed.history) return;
  if (!at) return;
  if (!await edConfirmFirstEdit()) return;
  const section = ed.doc.sections[at.section];
  if (!section) return;         // 地址失效（模型刚被换掉）时安静收手，不要抛
  const insertAt = { section: at.section, measure: at.measure + 1 };
  const notes = blankMeasureNotes(barQuarterLength(meterAt(section, at.measure)));
  const kept = ed.inputMode ? null : edSelectionMoved(at.section, insertAt.measure, 1);   // 选择模式下仍选着原来的音符
  if (!ed.history.do({ type: 'insert_measure', at: insertAt, notes })) return;
  if (ed.inputMode) ed.cursor = { section: insertAt.section, measure: insertAt.measure, index: 0 };
  await edPushModel(kept && kept[0], ed.selection ? ed.selection.focus : 0, kept && kept[1]);
}

/** 删除 *at*（缺省为当前小节）。拒绝删空整个分段的最后一个小节（命令层已经会拒绝，这里
 * 只负责删除成功后把选择/光标落到一个仍然存在的位置上）。 */
export async function edDeleteMeasure(at = edCurrentMeasureRef()) {
  if (!ed.doc || !ed.history || !at) return;
  const section = ed.doc.sections[at.section];
  if (section && section.measures.length === 1) { toast(t('w.ed.only_measure')); return; }
  if (section && changeWouldOpen(section, at.measure)) { toast(t('w.ed.change_would_open')); return; }
  if (!await edConfirmFirstEdit()) return;
  const kept = edSelectionMoved(at.section, at.measure, -1);
  if (!ed.history.do({ type: 'delete_measure', at: { section: at.section, measure: at.measure } })) {
    toast(t('w.ed.only_in_repeat'));
    return;
  }
  if (ed.inputMode) {
    ed.cursor = { section: at.section, measure: at.measure, index: 0 };
    edNormalizeCursor();
    await edPushModel(null, 0);
    return;
  }
  // 右键删的可以是别处的小节：选区不在里面就留着
  if (kept) { await edPushModel(kept[0], 0, kept[1]); return; }
  // 被选中的音符连同它所在的小节一起消失了，没有"原位置"可循——显式清空选择，
  // 而不是让选区带着删除前的下标继续留在内存里（那会在下一次按键时
  // 悄悄指向一个毫不相干的音符）。
  ed.selection = null;
  await edPushModel(null, 0);
}

/** The note object of the model at *ref*. */
export function edModelNote(ref) {
  const section = ref && ed.doc ? ed.doc.sections[ref.section] : null;
  const measure = section && section.measures && section.measures[ref.measure];
  return (measure && measure[ref.index]) || null;
}

// ── 复制 / 粘贴（阶段5.5b）────────────────────────────────────────────────────
// 剪贴板刻意**声明在换文件的重置之外**：验收要的就是"片段跨文件粘贴保真"，
// 复制完换个文件再粘贴是主用法，一重置就没了。它存的是纯模型对象，与来源文档
// 没有任何引用关系（extractFragment 做的是深拷贝），所以拿到别的文档里粘也不会
// 牵连原文件。
export let edClipboard = null;   // { aligned:true, measures:[[note]] } | { aligned:false, notes:[note] }

/** 复制的落点：选区第一个和最后一个**画出来的**音符各自的模型地址。 */
function edSelectionRefs() {
  const range = edSelectionRange();
  if (!range) return null;
  const notes = ed.sectionNotes[range.section] || [];
  const first = notes[range.from];
  const last = notes[range.to];
  if (!first || !first.ref || !last || !last.ref) return null;
  return {
    section: range.section,
    from: noteRef(range.section, first.ref.measure, first.ref.index),
    to: noteRef(range.section, last.ref.measure, last.ref.index),
  };
}

/**
 * 把片段镜像到系统剪贴板。纯附赠功能：粘贴永远只读内部剪贴板，所以这里失败
 * 了也只是少一个便利，绝不能反过来让复制本身失败——因此全程吞掉异常。
 */
async function edMirrorToSystemClipboard(fragment, section) {
  try {
    const measures = fragment.aligned ? fragment.measures : [fragment.notes];
    const r = await api().editor_fragment_text({
      title: '', composer: '', key_header: ed.doc.key_header, tempo: 0,
      sections: [{ time_sig: section.time_sig, measures }],
    });
    if (r && r.ok && r.text && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(r.text);
    }
  } catch (_e) {
    // 系统剪贴板不可用（权限、非安全上下文……）——内部剪贴板已经存好了，静默即可
  }
}

/** Ctrl+C：把选中的音符区间收进剪贴板。 */
export function edCopySelection() {
  if (!ed.doc) return false;
  const refs = edSelectionRefs();
  if (!refs) return false;
  const span = selectionSpan(ed.doc, refs.section, refs.from, refs.to);
  const fragment = span ? extractFragment(ed.doc, refs.section, span) : null;
  if (!fragment) return false;
  edClipboard = fragment;
  const count = fragment.aligned
    ? fragment.measures.reduce((sum, m) => sum + m.length, 0)
    : fragment.notes.length;
  edSay(t(fragment.aligned ? 'w.ed.copied_measures' : 'w.ed.copied_notes',
    { n: fragment.aligned ? fragment.measures.length : count }));
  edMirrorToSystemClipboard(fragment, ed.doc.sections[refs.section]);
  return true;
}

/** Cuts what copying takes; rests stay in its place, so the measures keep their length. */
export async function edCutSelection() {
  const refs = edSelectionRefs();
  if (!edCopySelection() || !await edConfirmFirstEdit()) return;
  if (!ed.history.doGroup(cutCommands(ed.doc, refs.section, selectionSpan(ed.doc, refs.section, refs.from, refs.to)))) return;
  ed.selection = null;
  await edPushModel(null, 0);
}

/** Ctrl+V：整小节片段整小节插入；零碎片段按音符流录到光标处（决议甲）。*where*：右键点中的那一格。 */
export async function edPasteClipboard(where = null) {
  if (!ed.doc || !ed.history) return;
  if (!edClipboard) { toast(t('w.ed.clipboard_empty')); return; }
  if (!await edConfirmFirstEdit()) return;
  const at = where || edCurrentMeasureRef();
  if (!at) { toast(t('w.ed.paste_no_target')); return; }
  const section = ed.doc.sections[at.section];
  if (!section) return;

  if (edClipboard.aligned) {
    const cmds = pasteMeasuresCommands(at.section, at.measure, edClipboard.measures);
    if (!cmds || !ed.history.doGroup(cmds)) return;
    // 粘进来的小节占住了原来的位置，原内容整体后移；光标跟着落到第一个新小节。
    if (ed.inputMode) { ed.cursor = { section: at.section, measure: at.measure, index: 0 }; edNormalizeCursor(); }
    ed.selection = null;
    await edPushModel(null, 0);
    return;
  }

  // 零碎片段：落点是光标（录入模式）或选中音符（选择模式）所在的那一格。
  const target = where || (ed.inputMode
    ? (ed.cursor && noteRef(ed.cursor.section, ed.cursor.measure, ed.cursor.index))
    : edFocusedRef());
  if (!target) { toast(t('w.ed.paste_no_target')); return; }
  const cmds = pasteNotesCommands(ed.doc, target, edClipboard.notes);
  if (!cmds) toast(t('w.ed.paste_in_tuplet'));
  if (!cmds || !ed.history.doGroup(cmds)) return;
  if (ed.inputMode) {
    ed.cursor = { section: target.section, measure: target.measure, index: target.index + edClipboard.notes.length };
    edNormalizeCursor();
  }
  await edPushModel(ed.inputMode ? null : target, ed.selection ? ed.selection.focus : 0);
}
