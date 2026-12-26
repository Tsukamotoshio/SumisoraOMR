// webui/static/js/editor.js — 简谱编辑页的入口：打开、保存、渲染预览、导出。
// 左边谱面，右边参考侧栏，底下文本。保存、渲染、导出走桥，头部 # 注释块由 Python 侧保护。
// 从简谱预览页「编辑」进入。各功能在 editor-*.js，共用的状态在 editor-state.js；
// 它们互相调用，但只在函数里：顶层代码不碰别的 editor-*.js，所以循环导入不影响加载。
'use strict';

import { $, api, t, toast, showPage } from './core.js';
import { PdfView } from './pdfview.js';
import { jianpuPlayer } from './jianpu-play.js';
import { drawPages, printSheets } from './scorepage.js';
import { ed } from './editor-state.js';
import {
  edDirty, edDiagnostics, edJumpTo, ERROR_TOASTS, edRunLint, edSetDirty, edUpdateGutter,
} from './editor-text.js';
import { edShowTab, edSyncPdfBar } from './editor-panels.js';
import {
  edLoadJianpuRenderLib, edPageBreaks, edOffscreenHost, edGraphicalTimer, edHeaderMarks, edRenderGraphical,
} from './editor-score.js';
import { edSyncTransport } from './editor-playback.js';
import { edEndLasso } from './editor-select.js';
import { edSettledText } from './editor-edit.js';
import { edSyncHeaderForm, edClosePopovers } from './editor-header.js';
import { edCloseMenu } from './editor-keys.js';

// 页码不交给 PdfView 自己写：两个视图共用侧栏底部那一条，由 edSyncPdfBar 按当前标签填。
export const edPvView = new PdfView($('ed-pv-canvas'), $('ed-pv-stage'), null);
export const edRefView = new PdfView($('ed-ref-canvas'), $('ed-ref-stage'), null);
export let edLoaded = false;

let edWantGraphical = false;

/** The experimental graphical editor on or off, from the next score opened on: the one open keeps what it has. */
export function edSetGraphical(on) {
  edWantGraphical = on;
}

export function edApplyLoad(r) {
  edLoaded = true;
  ed.graphical = edWantGraphical;
  $('page-editor').classList.toggle('text-only', !ed.graphical);
  edLoadedPath = r.path;
  $('ed-name').textContent = r.name;
  $('ed-hint').textContent = '';
  const ta = $('ed-text');
  ta.disabled = false;
  ta.value = r.body || '';
  edSetDirty(false);
  edUpdateGutter();
  edRunLint();
  // 左栏参考
  const img = $('ed-ref-img');
  const ph = $('ed-ref-ph');
  edRefView.close();
  img.classList.add('hidden');
  if (r.source && r.source.kind === 'image') {
    img.src = `/file?path=${encodeURIComponent(r.source.path)}`;
    img.classList.remove('hidden');
    ph.parentElement.classList.add('hidden');
    $('ed-left-name').textContent = r.source.path.split(/[\\/]/).pop();
  } else if (r.source && r.source.kind === 'pdf') {
    ph.parentElement.classList.add('hidden');
    $('ed-left-name').textContent = r.source.path.split(/[\\/]/).pop();
    edRefView.open(`/file?path=${encodeURIComponent(r.source.path)}`).then(edSyncPdfBar, () => {});
  } else {
    ph.parentElement.classList.remove('hidden');
    ph.textContent = t('w.ed.no_source');
    $('ed-left-name').textContent = '';
  }
  // 预览面板复位
  edPreviewFailed = false;
  edPvView.close();
  $('ed-pv-ph').parentElement.classList.remove('hidden');
  $('ed-pv-ph').textContent = t('w.ed.no_preview_yet');
  // 图形预览复位（换文件后旧渲染作废，切到该 tab 时才重新拉取，见 edRenderGraphical）
  clearTimeout(edGraphicalTimer);
  ed.loadGen += 1;
  ed.drawnText = null;
  ed.graphicalSeq += 1;          // 作废上一个文件那次还在飞的渲染请求
  ed.graphicalRendered = false;
  ed.graphicalStale = false;
  ed.renderers = [];             // 容器即将清空，实例引用一并作废
  ed.highlighted = [];
  ed.sectionNotes = [];
  ed.sectionIdIndex = [];
  ed.sectionSlots = [];
  ed.selection = null;
  ed.inputMode = false;          // 换文件不该带着上一份谱子的录入状态
  ed.cursor = null;
  ed.lossy = null;               // 新文件重新判定，确认也要重新问一次
  ed.lossyAcked = false;
  edClosePopovers();
  edCloseMenu();
  edEndLasso();
  jianpuPlayer.load([]);        // 新文件画出来才有得播；解析失败时不能还放着上一份
  edSyncTransport();
  ed.doc = null;                 // 换文件：旧模型与它的撤销历史一并作废
  ed.history = null;
  edSyncHeaderForm();
  $('ed-gr-container').replaceChildren();
  $('ed-gr-ph').parentElement.classList.remove('hidden');
  $('ed-gr-ph').textContent = t('w.ed.graphical_placeholder');
  edShowTab(r.source ? 'ref' : 'pv');
  showPage('editor');
  // 谱面是主画布，打开即画（以前要等用户点「图形预览」标签）。页面刚露面、面板
  // 宽度此刻已经量得到，所以第一次就按真实宽度换行，不会先画一遍长行再重排。
  edRenderGraphical();
}

export async function edOpenForPdf(pdfPath) {
  const r = await api().editor_load_for_pdf(pdfPath);
  if (!r.ok) {
    toast(r.error === 'no_txt' ? t('w.jp.no_txt', { name: r.name }) : t('w.tp.open_failed', { e: r.error || '' }));
    return;
  }
  edApplyLoad(r);
}

$('ed-open').addEventListener('click', async () => {
  const r = await api().editor_pick_open();
  if (r.error === 'cancelled') return;
  if (!r.ok) { toast(t('w.tp.open_failed', { e: r.error || '' })); return; }
  edApplyLoad(r);
});

/** Clears the unsaved mark, unless the text or the header's marks went on changing while these were being saved. */
function edMarkSaved(text, marks, gen) {
  const same = !marks || JSON.stringify(marks) === JSON.stringify(edHeaderMarks());
  if (gen === ed.loadGen && $('ed-text').value === text && same) edSetDirty(false);
}

export async function edSave() {
  if (!edLoaded) return false;
  const gen = ed.loadGen;
  const text = await edSettledText();
  if (gen !== ed.loadGen) return false;
  const marks = edHeaderMarks();
  const breaks = await edPageBreaks(text);
  if (gen !== ed.loadGen) return false;   // 等待期间换了文件：这份文本不属于现在这个文件
  const r = await api().editor_save(text, breaks.lines, breaks.pages, marks);
  if (r.ok) {
    edMarkSaved(text, marks, gen);
    toast(t('w.ed.saved', { name: r.name }));
    return true;
  }
  toast(t('w.ed.save_failed', { e: r.error || '' }));
  return false;
}
$('ed-save').addEventListener('click', edSave);

$('ed-render').addEventListener('click', async () => {
  if (!edLoaded) return;
  const gen = ed.loadGen;
  const text = await edSettledText();
  if (gen !== ed.loadGen) return;
  const marks = edHeaderMarks();
  const breaks = await edPageBreaks(text);
  if (gen !== ed.loadGen) return;
  const r = await api().editor_render_preview(text, breaks.lines, breaks.pages, marks);
  if (!r.ok) { toast(t('w.ed.save_failed', { e: r.error || '' })); return; }
  edMarkSaved(text, marks, gen);   // render 内部已保存
  edShowTab('pv', { reveal: true });
  edPvView.close();
  edSyncPdfBar();
  $('ed-pv-ph').parentElement.classList.remove('hidden');
  $('ed-pv-ph').textContent = t('w.tp.rendering');
});
window.addEventListener('editor_preview_ready', (e) => {
  const d = e.detail || {};
  edPreviewFailed = !d.ok;
  if (!d.ok) {
    $('ed-pv-ph').textContent = t('w.st.render_failed', { e: d.error || '' });
    toast(t('w.st.render_failed', { e: d.error || '' }), { severity: 'error', action: edDrawnExportAction() });
    return;
  }
  $('ed-pv-ph').parentElement.classList.add('hidden');
  edShowTab('pv', { reveal: true });
  edPvView.open(`/file?path=${encodeURIComponent(d.pdf)}`)
    .then(edSyncPdfBar, (e2) => toast(t('w.pv.open_failed', { e: e2 })));
});

// 阶段 V5a：jianpu-ly 拒收或 LilyPond 失败时的另一条路——把编辑器排好的 A4 页原样印成 PDF。
let edPreviewFailed = false;   // 最近一次渲染预览失败了：build/ 里若还有 PDF，也是更早的旧稿
let edExportingDrawn = false;
let edLoadedPath = '';

async function edExportAsDrawn() {
  if (!edLoaded || edExportingDrawn) return;
  edExportingDrawn = true;
  let draft = null;
  let sheets = null;
  try {
    const gen = ed.loadGen;
    const body = await edSettledText();
    if (gen !== ed.loadGen) return;
    const data = await api().editor_graphical_data(body, edHeaderMarks());
    if (!data.ok) {
      toast(data.error === 'parse_error' ? t('w.ed.export_as_drawn_unreadable', { line: data.line })
        : t('w.tp.export_failed', { e: data.message || data.error || '' }), { severity: 'error' });
      return;
    }
    const jr = await edLoadJianpuRenderLib();
    draft = edOffscreenHost();
    sheets = document.createElement('div');
    sheets.id = 'score-print';
    sheets.append(...printSheets(jr, drawPages(jr, data.renders, draft)));
    if (gen !== ed.loadGen) return;   // 等待期间换了文件：别把这份印到那份的名下
    document.body.appendChild(sheets);
    const r = await api().editor_export_as_drawn(edLoadedPath);
    if (r.ok) toast(t('w.ed.exported', { dest: r.dest }));
    else toast(t('w.tp.export_failed', { e: r.error || '' }), { severity: 'error' });
  } catch (e) {
    toast(t('w.tp.export_failed', { e: String(e) }), { severity: 'error' });
  } finally {
    if (draft) draft.remove();
    if (sheets) sheets.remove();
    edExportingDrawn = false;
  }
}

/** The toast button that does it -- for the file open now: the toast may outlive that file. None in the text editor. */
function edDrawnExportAction() {
  if (!ed.graphical) return null;
  const gen = ed.loadGen;
  return { label: t('w.ed.export_as_drawn'), onClick: () => { if (gen === ed.loadGen) edExportAsDrawn(); } };
}

$('ed-export').addEventListener('click', async () => {
  if (!edLoaded) return;
  // 不阻断原则：校验只警告，唯独 🔴 级别的非法 token 在导出这一步硬拦截（见 B5 校验层）。
  const firstError = edDiagnostics.find((d) => d.severity === 'error');
  if (firstError) {
    const blocked = (ERROR_TOASTS[firstError.code] || ERROR_TOASTS.generic).blocked;
    toast(t(blocked), {
      severity: 'error', onClick: () => edJumpTo(firstError.start, firstError.end), action: edDrawnExportAction(),
    });
    return;
  }
  if (edPreviewFailed) {
    toast(t('w.ed.export_after_failure'), { severity: 'error', action: edDrawnExportAction() });
    return;
  }
  const r = await api().editor_export_to_output();
  if (r.ok) toast(t('w.ed.exported', { dest: r.dest }));
  else if (r.error === 'no_preview') toast(t('w.ed.export_need_preview'));
  else toast(t('w.tp.export_failed', { e: r.error || '' }));
});

$('ed-export-midi').addEventListener('click', async () => {
  if (!edLoaded) return;
  const r = await api().editor_export_midi(await edSettledText());
  if (r.ok) toast(t('w.ed.exported', { dest: r.dest }));
  else if (r.error === 'parse_error') toast(t('w.ed.export_midi_unreadable', { line: r.line }), { severity: 'error' });
  else toast(t('w.tp.export_failed', { e: r.error || '' }));
});

$('ed-back').addEventListener('click', () => {
  if (edDirty && !confirm(t('w.ed.unsaved_confirm'))) return;
  jianpuPlayer.stop();   // 别让声音跟着用户飘到别的页面去
  showPage('jianpu');
});
