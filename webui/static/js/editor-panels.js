// webui/static/js/editor-panels.js — 工作区：参考侧栏的开关与标签、文本底栏的开关、预览与参考图的翻页缩放。
'use strict';

import { $, t } from './core.js';
import { ed } from './editor-state.js';
import { edPvView, edRefView } from './editor.js';
import { edUpdateGutter } from './editor-text.js';
import { edReveal } from './editor-score.js';

/**
 * Switch the side panel between the reference image and the PDF preview.
 * `reveal` also opens the panel if the user had closed it -- only for actions
 * whose whole point is to show that view (rendering a preview).
 */
export function edShowTab(which, { reveal = false } = {}) {
  $('ed-tab-ref').setAttribute('aria-selected', String(which === 'ref'));
  $('ed-tab-pv').setAttribute('aria-selected', String(which === 'pv'));
  $('ed-ref-stage').classList.toggle('hidden', which !== 'ref');
  $('ed-pv-stage').classList.toggle('hidden', which !== 'pv');
  edSyncPdfBar();
  if (reveal) edSetSide(true);
}
$('ed-tab-ref').addEventListener('click', () => edShowTab('ref'));
$('ed-tab-pv').addEventListener('click', () => edShowTab('pv'));

// 侧栏底部的翻页/缩放（阶段 8.0c）跟着当前标签走：参考图是 PDF 时管参考图，预览标签管预览；
// 当前视图里没有 PDF（参考是图片、还没渲染预览）就收起。以前它只认预览——在参考图标签下点，
// 翻的是看不见的那份预览，多页的参考 PDF 反倒翻不了页。

/** The PDF view the side panel is showing, or null when that view holds no PDF. */
function edActivePdfView() {
  const view = $('ed-tab-pv').getAttribute('aria-selected') === 'true' ? edPvView : edRefView;
  return view.doc ? view : null;
}

export function edSyncPdfBar() {
  const view = edActivePdfView();
  $('ed-pv-bar').classList.toggle('hidden', !view);
  if (!view) return;
  $('ed-pv-pageinfo').textContent = t('w.pv.page_info', { n: view.pageNo, t: view.doc.numPages });
  $('ed-pv-prev').disabled = view.pageNo <= 1;
  $('ed-pv-next').disabled = view.pageNo >= view.doc.numPages;
}

// ── 工作区（阶段 8.0a）─────────────────────────────────────────────────────
// 谱面常驻主画布；参考侧栏与文本底栏各自开关。两者都只切 CSS 类、不碰 DOM，
// 所以选区、光标、撤销栈、滚动锚点都不受影响——谱面宽度变了由 V2d 的
// ResizeObserver 重排，视野由 V2e 的滚动锚点留在同一段音乐上。

/** True while the editor page is on screen (the score itself is never hidden now). */
export function edEditorVisible() {
  return !$('page-editor').classList.contains('hidden');
}

/** What the user is working on: the caret in input mode, else the selection's focus note. */
function edWorkingElement() {
  const container = $('ed-gr-container');
  const caret = container.querySelector('rect.jp-caret');
  if (caret) return caret;
  if (!ed.selection) return null;
  const note = (ed.sectionNotes[ed.selection.section] || [])[ed.selection.focus];
  const staff = container.children[ed.selection.section];
  if (!note || !staff) return null;
  return staff.querySelector(`g[data-id="${CSS.escape(window.jr.noteElementId(note.start, note.pitch))}"]`);
}

/** Whether `el` lies inside the score's visible height. */
function edInScoreView(el) {
  const c = $('ed-gr-container');
  const top = c.getBoundingClientRect().top + c.clientTop;
  const r = el.getBoundingClientRect();
  return r.top >= top - 1 && r.bottom <= top + c.clientHeight + 1;
}

/**
 * Apply a workspace layout change without losing the note being worked on: if it
 * was in view before, it is still in view after. Only then -- someone who has
 * scrolled away from it on purpose is not pulled back.
 */
function edKeepWorkInView(change) {
  const before = edWorkingElement();
  const wasInView = !!before && edInScoreView(before);
  change();
  if (!wasInView) return;
  // 展开底栏只改了谱面高度、宽度不变，V2d 的重排不会触发，没人替它把焦点滚回来——
  // 实测 1280×900 下谱面视口从约 456 px 缩到约 148 px，选中的音直接掉出视野。
  requestAnimationFrame(() => {
    const el = edWorkingElement();
    if (el && !edInScoreView(el)) edReveal(el);
  });
}

// 阶段 8.0b：同一个开关在两种宽度下是两件事——宽屏是栅格里的一栏（side-off 收起），窄屏是盖在
// 谱面上的抽屉（drawer-open 打开）。两个状态分开记：宽屏关掉侧栏后窗口变窄，抽屉照样能开；
// 跨过断点时抽屉一律收起，免得窗口一变窄就有一块东西盖住谱面。断点与 app.css 的 @media 一致。
export const edNarrow = window.matchMedia('(max-width: 880px)');

/** Whether the side panel is showing: its column on a wide window, the drawer on a narrow one. */
export function edSideOpen() {
  const page = $('page-editor');
  return edNarrow.matches ? page.classList.contains('drawer-open') : !page.classList.contains('side-off');
}

function edSyncSideToggle() {
  $('ed-side-toggle').setAttribute('aria-pressed', String(edSideOpen()));
}

export function edSetSide(open) {
  edKeepWorkInView(() => {
    if (edNarrow.matches) $('page-editor').classList.toggle('drawer-open', open);
    else $('page-editor').classList.toggle('side-off', !open);
    edSyncSideToggle();
  });
}
$('ed-side-toggle').addEventListener('click', () => edSetSide(!edSideOpen()));
$('ed-side-close').addEventListener('click', () => edSetSide(false));
edNarrow.addEventListener('change', () => {
  $('page-editor').classList.remove('drawer-open');
  edSyncSideToggle();
});
edSyncSideToggle();

export function edSetTextBar(open) {
  edKeepWorkInView(() => {
    $('ed-textbar').classList.toggle('collapsed', !open);
    $('ed-text-toggle').setAttribute('aria-expanded', String(open));
  });
}
$('ed-text-toggle').addEventListener('click', () => {
  edSetTextBar($('ed-textbar').classList.contains('collapsed'));
});
// 参考图点击 → 按纵向比例映射到文本行（与 Flet 版同为粗略映射），定位光标并滚动到该行
$('ed-ref-img').addEventListener('click', (e) => {
  const ta = $('ed-text');
  if (ta.disabled || !ta.value) return;
  const rect = e.target.getBoundingClientRect();
  const frac = Math.min(0.999, Math.max(0, (e.clientY - rect.top) / rect.height));
  const lines = ta.value.split('\n');
  const target = Math.floor(frac * lines.length);
  let pos = 0;
  for (let i = 0; i < target; i++) pos += lines[i].length + 1;
  edSetTextBar(true);
  ta.focus();
  ta.setSelectionRange(pos, pos + (lines[target] ? lines[target].length : 0));
  const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 21;
  ta.scrollTop = Math.max(0, target * lineHeight - ta.clientHeight / 2);
  edUpdateGutter();
});

for (const [id, act] of [
  ['ed-pv-prev', (v) => v.prev()],
  ['ed-pv-next', (v) => v.next()],
  ['ed-pv-zoomin', (v) => v.zoom(1.2)],
  ['ed-pv-zoomout', (v) => v.zoom(1 / 1.2)],
  ['ed-pv-zoomfit', (v) => v.zoomFit()],
]) {
  $(id).addEventListener('click', () => {
    const view = edActivePdfView();
    if (!view) return;
    act(view);
    edSyncPdfBar();
  });
}
