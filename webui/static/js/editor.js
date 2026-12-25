// webui/static/js/editor.js — 简谱编辑页。
// 左栏双模式（参考图 / 渲染预览），右栏行号文本编辑器；保存/渲染/导出走桥，
// 头部 # 注释块由 Python 侧保护。从简谱预览页「编辑」进入。
// Split out of the former monolithic app.js (P0-3) — pure move, no behavior change.
'use strict';

import { $, api, t, toast, showPage } from './core.js';
import { PdfView } from './pdfview.js';
import { lintJianpuText, isHeaderLine } from './jianpu-lint.js';
import { jianpuPlayer, activeNotesAt } from './jianpu-play.js';
import { slurredNotes } from './jianpu-slurs.js';
import { deleteCommands, tupletFit } from './jianpu-tuplets.js';
import { barNumber, measureOfBar, noteValue, positionOf, soundingLength } from './jianpu-status.js';
import { lyricCommands, printableLyric, splitLyrics, typedLyric } from './lyric-entry.js';
import { PALETTE } from './palette.js';
import { headerRepeats, measureInPart } from './jianpu-repeats.js';
import { CONTEXT_MENU, SHORTCUTS, SHORTCUT_GROUPS, matchShortcut } from './shortcuts.js';
import {
  SCORE_FONTS, NOTE_HEIGHT, PAGE_STAFF_LENGTH, FIRST_INDENT, loadScoreFonts, canPage, drawPages, printSheets,
} from './scorepage.js';
import { refEquals, getNote, allRefs,
  EditHistory, KEY_TONICS, barQuarterLength, blankMeasureNotes, extractFragment,
  TIME_SIG_DENOMINATORS, formatKeyHeader, formatTimeSig, enterNoteCommands,
  noteRef, orderBatch, parseKeyHeader, parseTimeSig, pasteMeasuresCommands,
  heldNoteIndex, pasteNotesCommands, selectionSpan, steppedDuration,
} from './jianpu-edit.js';

// 页码不交给 PdfView 自己写：两个视图共用侧栏底部那一条，由 edSyncPdfBar 按当前标签填。
const edPvView = new PdfView($('ed-pv-canvas'), $('ed-pv-stage'), null);
const edRefView = new PdfView($('ed-ref-canvas'), $('ed-ref-stage'), null);
let edDirty = false;
let edLoaded = false;

// ── 语法高亮 + 实时校验（阶段1，见修复计划2与简谱编辑器规划.md B5/B6） ──────────
// .ed-text 本身文字透明，可见的彩色文字来自 .ed-highlight 的镜像内容（见 app.css
// 的说明注释）；两者绝对定位重叠，靠 edSyncHighlightScroll() 同步滚动位置。
const CLASS_FOR_SEVERITY = { error: 'tok-err', warning: 'measure-warn', info: 'tok-info' };
let edDiagnostics = [];
let edLastToastKey = '';
let edToastTimer = null;

function edEscapeHtml(s) {
  return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// 逐行标出注释（%…）/ 表头（title=、1=C、拍号…）行的字符区间，供高亮层染色；
// 纯视觉，不追求语法层面的绝对精度（精度要求见 jianpu-lint.js 的诊断逻辑）。
function edClassifyLines(text) {
  const ranges = [];
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    let cls = null;
    if (trimmed.startsWith('%')) cls = 'tok-comment';
    else if (trimmed && isHeaderLine(trimmed)) cls = 'tok-header';
    if (cls) ranges.push({ start: offset, end: offset + rawLine.length, cls });
    offset += rawLine.length + 1;
  }
  return ranges;
}

function edBuildHighlightHtml(text) {
  const { diagnostics } = lintJianpuText(text);
  const n = text.length;
  const base = new Array(n).fill('');
  const overlay = new Array(n).fill('');
  for (const r of edClassifyLines(text)) {
    for (let i = r.start; i < r.end && i < n; i++) base[i] = r.cls;
  }
  for (let i = 0; i < n; i++) {
    if (text[i] === '|' && !base[i]) overlay[i] = 'tok-bar';
  }
  for (const d of diagnostics) {
    const cls = CLASS_FOR_SEVERITY[d.severity];
    for (let i = d.start; i < d.end && i < n; i++) {
      overlay[i] = overlay[i] ? `${overlay[i]} ${cls}` : cls;
    }
  }
  let html = '';
  let i = 0;
  while (i < n) {
    const cls = [base[i], overlay[i]].filter(Boolean).join(' ');
    let j = i + 1;
    while (j < n && [base[j], overlay[j]].filter(Boolean).join(' ') === cls) j++;
    const chunk = edEscapeHtml(text.slice(i, j));
    html += cls ? `<span class="${cls}">${chunk}</span>` : chunk;
    i = j;
  }
  return { html, diagnostics };
}

function edSyncHighlightScroll() {
  const hl = $('ed-highlight');
  const ta = $('ed-text');
  hl.scrollTop = ta.scrollTop;
  hl.scrollLeft = ta.scrollLeft;
}

function edJumpTo(start, end) {
  const ta = $('ed-text');
  if (ta.disabled) return;
  edSetTextBar(true);   // 收着的底栏里 textarea 拿不到焦点，下面按 clientHeight 算的滚动也会是 0
  ta.focus();
  ta.setSelectionRange(start, end);
  const lineIdx = (ta.value.slice(0, start).match(/\n/g) || []).length;
  const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 21;
  ta.scrollTop = Math.max(0, lineIdx * lineHeight - ta.clientHeight / 2);
  edUpdateGutter();
  edSyncHighlightScroll();
}

// 每类校验警告的提示文案：单条时点名行号，多条时计数。新增一种警告 code 时在这里
// 登记；漏登记的会退回到通用措辞，不会借用别的种类的话。
const WARNING_TOASTS = {
  'measure-mismatch': { one: 'w.ed.lint.warning_at', many: 'w.ed.lint.warnings_toast' },
  'mark-no-note': { one: 'w.ed.lint.mark_no_note_at', many: 'w.ed.lint.mark_no_note_n' },
  'dynamic-twice': { one: 'w.ed.lint.dynamic_twice_at', many: 'w.ed.lint.dynamic_twice_n' },
  'hairpin-twice': { one: 'w.ed.lint.hairpin_twice_at', many: 'w.ed.lint.hairpin_twice_n' },
  'hairpin-end-twice': { one: 'w.ed.lint.hairpin_end_twice_at', many: 'w.ed.lint.hairpin_end_twice_n' },
  'hairpin-unterminated': { one: 'w.ed.lint.hairpin_unterminated_at', many: 'w.ed.lint.hairpin_unterminated_n' },
  'slur-unpaired': { one: 'w.ed.lint.slur_unpaired_at', many: 'w.ed.lint.slur_unpaired_n' },
  generic: { one: 'w.ed.lint.warning_generic_at', many: 'w.ed.lint.warnings_generic' },
};

// 错误同理按种类给措辞，外加导出被拦时的那句话。"非法记号"只说得了真不认识的 token；
// 一个合法的音越过了 jianpu-ly 数出的小节线是另一回事（L1），借那句话就是在说错话。
const ERROR_TOASTS = {
  'crosses-barline': {
    one: 'w.ed.lint.crosses_barline_at', many: 'w.ed.lint.crosses_barline_n',
    blocked: 'w.ed.lint.export_blocked_crossing',
  },
  'repeat-unpaired': {
    one: 'w.ed.lint.repeat_unpaired_at', many: 'w.ed.lint.repeat_unpaired_n',
    blocked: 'w.ed.lint.export_blocked_repeat',
  },
  'tuplet-unpaired': {
    one: 'w.ed.lint.tuplet_unpaired_at', many: 'w.ed.lint.tuplet_unpaired_n',
    blocked: 'w.ed.lint.export_blocked_tuplet',
  },
  generic: { one: 'w.ed.lint.error_at', many: 'w.ed.lint.errors_toast', blocked: 'w.ed.lint.export_blocked' },
};

// 汇总而非刷屏：同类问题合并计数一条 toast；诊断集合不变时不重复弹出。
function edShowLintToasts(diagnostics) {
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  const key = `${errors.length}:${errors[0] ? errors[0].start : ''}:${warnings.length}:${warnings[0] ? warnings[0].start : ''}`;
  if (key === edLastToastKey) return;
  edLastToastKey = key;
  const errorGroups = new Map();
  for (const eDiag of errors) {
    const code = ERROR_TOASTS[eDiag.code] ? eDiag.code : 'generic';
    if (!errorGroups.has(code)) errorGroups.set(code, []);
    errorGroups.get(code).push(eDiag);
  }
  for (const [code, list] of errorGroups) {
    const keys = ERROR_TOASTS[code];
    const first = list[0];
    const text = list.length === 1
      ? t(keys.one, { line: first.line, token: first.params.token || '' })
      : t(keys.many, { n: list.length });
    toast(text, { severity: 'error', onClick: () => edJumpTo(first.start, first.end) });
  }
  // 警告按种类各弹一条：各类的措辞与参数都不同，混在一起只能说个笼统的数，
  // 而用"小节拍数不符"去概括一个力度位置问题就是在说错话。
  const groups = new Map();
  for (const wDiag of warnings) {
    if (!groups.has(wDiag.code)) groups.set(wDiag.code, []);
    groups.get(wDiag.code).push(wDiag);
  }
  for (const [code, list] of groups) {
    const keys = WARNING_TOASTS[code] || WARNING_TOASTS.generic;
    const first = list[0];
    const text = list.length === 1
      ? t(keys.one, { line: first.line, ...first.params })
      : t(keys.many, { n: list.length });
    toast(text, { severity: 'warning', onClick: () => edJumpTo(first.start, first.end) });
  }
}

function edRunLint() {
  const { html, diagnostics } = edBuildHighlightHtml($('ed-text').value);
  $('ed-highlight').innerHTML = html;
  edSyncHighlightScroll();
  edDiagnostics = diagnostics;
  clearTimeout(edToastTimer);
  edToastTimer = setTimeout(() => edShowLintToasts(diagnostics), 300);
}

function edSetDirty(v) {
  edDirty = v;
  $('ed-dirty').classList.toggle('hidden', !v);
}

function edUpdateGutter() {
  const ta = $('ed-text');
  const lines = (ta.value.match(/\n/g) || []).length + 1;
  const cur = ta.value.slice(0, ta.selectionStart).split('\n').length;
  const g = $('ed-gutter');
  g.replaceChildren();
  for (let i = 1; i <= lines; i++) {
    const d = document.createElement('div');
    d.textContent = String(i);
    if (i === cur) d.className = 'cur';
    g.appendChild(d);
  }
  g.scrollTop = ta.scrollTop;
  const col = ta.selectionStart - ta.value.lastIndexOf('\n', ta.selectionStart - 1);
  $('ed-linecol').textContent = t('w.ed.line_col', { l: cur, c: col });
}

/**
 * Switch the side panel between the reference image and the PDF preview.
 * `reveal` also opens the panel if the user had closed it -- only for actions
 * whose whole point is to show that view (rendering a preview).
 */
function edShowTab(which, { reveal = false } = {}) {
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

function edSyncPdfBar() {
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
function edEditorVisible() {
  return !$('page-editor').classList.contains('hidden');
}

/** What the user is working on: the caret in input mode, else the selection's focus note. */
function edWorkingElement() {
  const container = $('ed-gr-container');
  const caret = container.querySelector('rect.jp-caret');
  if (caret) return caret;
  if (!edSelection) return null;
  const note = (edSectionNotes[edSelection.section] || [])[edSelection.focus];
  const staff = container.children[edSelection.section];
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
const edNarrow = window.matchMedia('(max-width: 880px)');

/** Whether the side panel is showing: its column on a wide window, the drawer on a narrow one. */
function edSideOpen() {
  const page = $('page-editor');
  return edNarrow.matches ? page.classList.contains('drawer-open') : !page.classList.contains('side-off');
}

function edSyncSideToggle() {
  $('ed-side-toggle').setAttribute('aria-pressed', String(edSideOpen()));
}

function edSetSide(open) {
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

function edSetTextBar(open) {
  edKeepWorkInView(() => {
    $('ed-textbar').classList.toggle('collapsed', !open);
    $('ed-text-toggle').setAttribute('aria-expanded', String(open));
  });
}
$('ed-text-toggle').addEventListener('click', () => {
  edSetTextBar($('ed-textbar').classList.contains('collapsed'));
});

// ── 图形化渲染（阶段3.2 只读渲染 + 阶段3.5 多声部 + 阶段3.6 实时更新）────────
// fork 自 flufy3d/JianpuRender（webui/static/vendor/jianpu-render/，见修复计划2
// 与简谱编辑器规划.md B9.3.1/B6 阶段3.2），构建产物 window.jr 走全局脚本注入，
// 与 tinysynth（midi.js）同一套懒加载手法。
let _jianpuRenderLibPromise = null;
async function edLoadJianpuRenderLib() {
  _jianpuRenderLibPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '../vendor/jianpu-render/dist/jianpurender.js';
    s.onload = () => resolve(window.jr);
    s.onerror = () => reject(new Error('jianpu-render load failed'));
    document.head.appendChild(s);
  });
  // 阶段 V4a：字体先到齐再画。载不到也照画，用替补字体。
  const [jr] = await Promise.all([_jianpuRenderLibPromise, loadScoreFonts()]);
  return jr;
}

// ── 谱面缩放（阶段5.6c-1）────────────────────────────────
// fork 里每一个尺寸——字号、基线、八度点偏移、减时线间距、连线缩放，
// 连 COMPACT 模式下的横向间距（estimatedNoteWidth = 字号 × 0.6）——都从
// noteHeight 推出来，而且 SVG 没有 viewBox（用户单位就是 CSS px）。所以"缩放"
// 就是换一个 noteHeight 重画：字依旧清晰（不是位图放大），选中框与光标因为本来就
// 画在 SVG 内部、用的是同一套用户坐标，自然跟着缩，不需要另外换算。
//
// 为什么不用 CSS transform: scale()：那样横向滚动容器的**布局**宽度不变、只有
// 绘制被放大，放大后谱面会溢出容器而滚动范围却没变，右半截掉根本看不到。
const ED_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];  // 离散档位，点一下跳一档
let edZoom = 1;
// 阶段 V3-pre：页面视图。照 PDF 的行宽排（A4 减去左右各 10 mm，合 108.1 个谱线间距），所以
// 断行与面板多宽、缩放多少都无关；排好以后整张用 CSS zoom 缩放，100% = 正好占满面板宽度。
// 不用 transform: scale()：理由同上，它不改变滚动范围；zoom 会。
let edPageView = false;
let edAligned = false;   // 屏幕上的各声部是否排成了系统（alignSystem 的结果）
let edDrawnText = null;   // edRenders 对应的那份文本
let edLoadGen = 0;        // 每打开一个文件加一：等待期间换了文件的保存要作废
let edRenders = null;   // 最近一次画上去的投影（缩放拿它重画，不再过一趟桥）

/**
 * 把一组 renders 画到容器里。两条路都走它：文本改动后的重新解析（阶段3.6），
 * 以及图形编辑后由模型直接算出的新投影（阶段5.3b）。两者共用同一段绘制代码，
 * 才不会出现"从文本来的画法"和"从模型来的画法"两套逐渐走样的实现。
 */
async function edDrawRenders(renders, { reload = true } = {}) {
  edCloseMenu();   // 菜单记着的是旧画面上的位置
  edEndLasso();
  const jr = await edLoadJianpuRenderLib();
  edRenders = renders;
  const container = $('ed-gr-container');
  const stage = $('ed-gr-stage');
  // 重绘会重建全部 DOM，滚动位置会归零；先记下来再还原，否则用户每敲一个字都会被
  // 弹回谱面开头。阶段 V2d 起谱面按面板宽度换行、往下长，纵向滚的是谱面容器自己
  // （窄窗口的单列布局下也可能是外面的 stage）；横向那层（JianpuRender 自己套的 div）
  // 只在没法换行时（面板还没布局）才会滚。
  const scrollTops = [container.scrollTop, stage.scrollTop];
  const anchor = edScrollAnchor();
  const scrollLefts = [...container.querySelectorAll('.graphical-staff > div')].map((d) => d.scrollLeft);
  container.replaceChildren();
  container.classList.remove('ed-system');
  // 阶段3.5：每个 NextPart 分段各自一个独立 renderer 实例，纵向堆叠成多行
  // 谱表——JianpuRender 本身没有"同一谱表多声部叠放"的概念（见 B9.3.1 spike
  // 结论），这是本项目自己在外层做的编排，不是改 fork 内部。
  edLayoutWidth = container.clientWidth;
  // 阶段 V2g：多声部的各分段一起排版——先各自画好小节（layoutLater），再由 alignSystem
  // 统一定断行和每小节的音列，同时起音的音上下对齐、各声部小节线落在同一 x。
  // 声部内换拍号也会另开一个分段（opensPart 为 false），那不是同时发声的声部，不能对齐。
  const together = renders.length > 1 && renders.every((r) => r.opensPart !== false);
  const staffs = renders.map(() => {
    const staff = document.createElement('div');
    staff.className = 'graphical-staff';
    container.appendChild(staff);
    return staff;
  });
  // 宽度在动笔之前一次量完（阶段 V2k）：画完一个声部再量下一个，会逼浏览器把刚画的整个声部
  // 先排版一遍。滚动条的位置是常留的（scrollbar-gutter），画完以后宽度也不变。
  const widths = staffs.map((staff) => Math.floor(staff.clientWidth));
  edRenderers = renders.map((render, i) => {
    // 阶段 V2d：按 LilyPond 的规则排版、按面板宽度换行（fork 的 lineWidth，V2b–V2c′）。
    // 面板还没布局（宽 0）时给 0 = 不换行；它一有宽度，ResizeObserver 会按真实宽度重排。
    // 留住实例：阶段4.2 的播放高亮要对每个分段调它自己的 redraw(note, true)。
    return new jr.JianpuSVGRender(render, {
      ...SCORE_FONTS,
      firstIndent: FIRST_INDENT,
      noteHeight: edPageView ? NOTE_HEIGHT : Math.round(NOTE_HEIGHT * edZoom),
      // 阶段 V3d：画出 A4 纸页。各分段各排各的时候不画——一段一张纸，和 PDF 对不上。
      ...(edPageView ? { staffLength: PAGE_STAFF_LENGTH, paper: together || renders.length === 1 }
        : { lineWidth: widths[i] }),
      layoutLater: together,
    }, staffs[i]);
  });
  // 阶段 V2h：排成了系统，各声部的 SVG 就同尺寸、同坐标，各声部的行在里面交错成一个个
  // 系统——叠放在一起（CSS 的 .ed-system）。各 staff 仍是容器的直接子元素：点击命中、
  // 选区与光标都按 container.children[分段] 找它。不换行（宽 0）或没对上时它返回 false，
  // 各声部照旧上下排开。
  edAligned = together && jr.JianpuSVGRender.alignSystem(edRenderers);
  if (edAligned) container.classList.add('ed-system');
  edFitPage();
  [container.scrollTop, stage.scrollTop] = scrollTops;
  edRestoreScrollAnchor(anchor);   // 重排以后像素位置对不上同一段音乐，再按块对一次
  edHighlighted = [];   // 实例全换了，上一轮记的"已高亮音符"作废
  // 阶段5.2：建 data-id → 该分段音符下标 的索引，供点击命中测试反查。
  // id 一律用 fork 自己的 noteElementId() 现算，不在这边另写一份同样的公式——
  // 那样两处一旦漂移（比如哪天量化精度改了），命中测试会静默失灵。
  edSectionNotes = renders.map((render) => render.notes || []);
  // 阶段5.4：槽位（含休止符与延音横线）是录入光标的落点，音符投影里没有它们。
  edSectionSlots = renders.map((render) => render.slots || []);
  edSectionIdIndex = edSectionNotes.map((notes) => {
    const map = new Map();
    notes.forEach((n, i) => map.set(jr.noteElementId(n.start, n.pitch), i));
    return map;
  });
  const scrollables = container.querySelectorAll('.graphical-staff > div');
  scrollables.forEach((d, i) => { if (scrollLefts[i] !== undefined) d.scrollLeft = scrollLefts[i]; });
  // 阶段4.1：播放引擎吃的是同一份 renders 数据（声音与画面同源）。
  // load() 会停掉正在进行的播放——内容已经变了，继续按旧时间轴放会驴唇不对马嘴。
  // 缩放是唯一的例外（reload=false）：音乐一个音符都没变，只是画大了点，
  // 没有任何理由把正在响的声音掉一半。
  if (reload) jianpuPlayer.load(renders);
  edSyncTransport();
}

/** Page view: scale the drawn page to the panel's width times the zoom. Lays nothing out again. */
function edFitPage() {
  if (!edPageView) return;
  const container = $('ed-gr-container');
  const cs = getComputedStyle(container);
  const room = container.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const width = Math.max(...edRenderers.map((r) => r.layoutWidth));
  if (!(room > 0) || !(width > 0)) return;
  edLayoutWidth = container.clientWidth;
  for (const staff of container.children) {
    staff.style.width = `${Math.ceil(width)}px`;
    staff.style.marginInline = 'auto';   // 缩到比面板窄时居中
    // 往下取一点整：正好占满时，舍入多出的零点几像素会冒出横向滚动条
    staff.style.zoom = String(Math.floor(room / Math.ceil(width) * edZoom * 1e4) / 1e4);
  }
}

/** Scale the page again after the panel or the zoom changed, keeping the same music in view. */
function edRefitPage() {
  const anchor = edScrollAnchor();
  edFitPage();
  edRestoreScrollAnchor(anchor);
}

/**
 * 阶段 V3b、V3d：*text* 在页面视图里每行（lines）、每页（pages）从哪一小节开始（0 基，不含
 * 第一行、第一页）——存进文件，PDF 照它断行、分页。
 * 与屏幕上正开着哪种视图无关：面板视图的断行随窗口宽度变，不能拿来排 PDF。
 * 排不出来（文本有错、各声部没对齐成系统、声部内换拍号另开了分段）时两者都是 null，由 LilyPond 自己断。
 */
async function edPageBreaks(text) {
  const none = { lines: null, pages: null };
  let host = null;
  try {
    let renders = edDrawnText === text ? edRenders : null;
    if (!renders) {
      const r = await api().editor_graphical_data(text, edHeaderMarks());
      if (!r.ok) return none;
      renders = r.renders;
    }
    if (!canPage(renders)) return none;
    if (renders === edRenders && edPageView && edEditorVisible()) return edCommonBreaks(edRenderers, edAligned);
    const jr = await edLoadJianpuRenderLib();
    host = edOffscreenHost();
    const { parts, aligned } = drawPages(jr, renders, host);
    return edCommonBreaks(parts, aligned);
  } catch (e) {
    console.warn('page breaks', e);
    return none;   // 断行只影响版面，不能让保存失败
  } finally {
    if (host) host.remove();
  }
}

/** 屏幕外的画布。要真的参与排版（不能 display:none），否则量不到文字宽度。 */
function edOffscreenHost() {
  const host = document.createElement('div');
  host.className = 'graphical-offscreen';
  document.body.appendChild(host);
  return host;
}

/**
 * The line and page starts all parts share, or nulls when they break their lines apart.
 * Parts not stacked as systems (*aligned* false) each fill pages of their own, which
 * says nothing about the score's: their pages are null, for LilyPond to turn.
 */
function edCommonBreaks(parts, aligned) {
  const starts = parts.map((r) => r.lineStarts);
  const common = starts.every((s) => s.join() === starts[0].join());
  if (!common) return { lines: null, pages: null };
  return { lines: starts[0], pages: aligned || parts.length === 1 ? parts[0].pageStarts : null };
}

async function edSetPageView(on) {
  edPageView = on;
  $('ed-gr-page').setAttribute('aria-pressed', String(on));
  if (!edRenders) return;
  await edDrawRenders(edRenders, { reload: false });
  edRenderSelection();
  edRenderCursor();
}

$('ed-gr-page').addEventListener('click', () => edSetPageView(!edPageView));

// ── 面板宽度变了就重排（阶段 V2d）───────────────────────────────────────────
// 谱面按面板宽度换行，所以窗口拉宽拉窄、单列/双列布局切换、图形页从隐藏到显示，
// 都要按新宽度重画一遍。只看宽度：重画会改变谱面高度，高度变化不该再触发重画。
// 防抖：拖动窗口边缘时宽度连续变，等它停下来再画。
let edLayoutWidth = 0;
let edRelayoutTimer = 0;
const ED_RELAYOUT_DEBOUNCE_MS = 120;

new ResizeObserver(() => {
  const width = $('ed-gr-container').clientWidth;
  // 编辑页隐藏期间有过改动（edScheduleGraphicalRender 记下的），页面一露面就补画。
  if (width && edGraphicalStale && edEditorVisible()) { edRenderGraphical(); return; }
  if (!edRenders || !width || Math.abs(width - edLayoutWidth) < 1) return;
  clearTimeout(edRelayoutTimer);
  if (edPageView) { edRefitPage(); return; }   // 只改缩放，断行不变
  edRelayoutTimer = setTimeout(async () => {
    if (!edRenders || !edEditorVisible()) return;
    await edDrawRenders(edRenders, { reload: false });   // 音乐没变，不惊动播放器
    edRenderSelection();
    edRenderCursor();
  }, ED_RELAYOUT_DEBOUNCE_MS);
}).observe($('ed-gr-container'));

/** 把当前档位反映到按钮上（百分比读数 + 到顶/到底时置灰）。 */
function edSyncZoomUI() {
  $('ed-gr-zoomlabel').textContent = `${Math.round(edZoom * 100)}%`;
  $('ed-gr-zoomout').disabled = edZoom <= ED_ZOOM_STEPS[0];
  $('ed-gr-zoomin').disabled = edZoom >= ED_ZOOM_STEPS[ED_ZOOM_STEPS.length - 1];
}

/**
 * 换一档缩放并就地重画。三件事必须一起做对：
 *
 * 1. **不惊动播放器**（reload=false）——缩放没有改动任何音乐内容。
 * 2. 视野留在同一段音乐上，不是同一个像素位置：放大之后行数变了，照搬旧的
 *    scrollTop 会把视野甩到别处去（阶段 V2e 起由 edDrawRenders 按块对齐）。
 * 3. 选中框与光标是重画时连同 DOM 一起被清掉的，要重新铺一遍。
 *
 * 它不进模型、不入撤销栈（B5）：缩放改的是"怎么看"，不是"是什么"。
 */
async function edApplyZoom(zoom) {
  const next = ED_ZOOM_STEPS.includes(zoom) ? zoom : 1;
  if (next === edZoom || !edRenders) { edZoom = next; edSyncZoomUI(); return; }
  edZoom = next;
  if (edPageView) { edRefitPage(); edSyncZoomUI(); return; }
  await edDrawRenders(edRenders, { reload: false });   // 它会把视野留在同一段音乐上
  edRenderSelection();
  edRenderCursor();
  edSyncZoomUI();
}

/** 按档位表进一步/退一步。 */
function edZoomStep(dir) {
  const at = ED_ZOOM_STEPS.indexOf(edZoom);
  const from = at >= 0 ? at : ED_ZOOM_STEPS.indexOf(1);
  const to = Math.min(ED_ZOOM_STEPS.length - 1, Math.max(0, from + dir));
  return edApplyZoom(ED_ZOOM_STEPS[to]);
}

$('ed-gr-zoomin').addEventListener('click', () => edZoomStep(1));
$('ed-gr-zoomout').addEventListener('click', () => edZoomStep(-1));
$('ed-gr-zoomreset').addEventListener('click', () => edApplyZoom(1));

// ── 滚动定位与跳转小节（阶段5.6c-2）────────────────────────────────────────
// 同样是纯视图能力：不进模型、不入撤销栈。长谱一行能拉好几屏，没有定位手段的
// 话，方向键走出可视区就相当于盲操作。

const ED_SCROLL_MARGIN = 24;

/** The element's ancestors that can scroll, innermost first, each with the axes it scrolls on. */
function edScrollers(el) {
  const out = [];
  for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
    const cs = getComputedStyle(e);
    const y = /^(auto|scroll)$/.test(cs.overflowY);
    const x = /^(auto|scroll)$/.test(cs.overflowX);
    if (x || y) out.push({ el: e, x, y });
  }
  return out;
}

/**
 * 把一个元素滚进可视区——**已经看得见就不动**。
 *
 * "不动"这一条是关键：这个函数会在每次重画、每次选区变化时被叫到，若无条件居中，
 * 用户手动拖到的位置会被不断扯回去。
 *
 * 阶段 V2e：谱面换行以后往下长，主要是**纵向**滚——滚的是谱面容器（#ed-gr-container），
 * 窄窗口单列布局下外面几层也可能要滚，所以从里往外每一层能滚的都照顾到，每滚一层重新量一次
 * 位置。横向那条也还在：面板还没布局、没法换行时，谱面仍是一长行。
 * `lead`：目标不在视野里时放在哪——'nearest' 是贴着边缘挪最少的距离（选区、光标逐个移动时
 * 用，视野不乱跳）；0–1 的数是离视野起点的比例（跳转、播放翻到下一行时用 0.25，后面几行
 * 也看得见）。目标比视野还大时一律对齐起点。
 */
function edReveal(el, { lead = 'nearest' } = {}) {
  if (!el) return;
  for (const s of edScrollers(el)) {
    for (const axis of ['y', 'x']) {
      if (!s[axis]) continue;
      const v = s.el.getBoundingClientRect();
      const start = axis === 'y' ? v.top + s.el.clientTop : v.left + s.el.clientLeft;
      const size = axis === 'y' ? s.el.clientHeight : s.el.clientWidth;
      if ((axis === 'y' ? s.el.scrollHeight : s.el.scrollWidth) <= size + 1) continue;
      const r = el.getBoundingClientRect();
      const a = (axis === 'y' ? r.top : r.left) - start;
      const b = (axis === 'y' ? r.bottom : r.right) - start;
      const margin = Math.min(ED_SCROLL_MARGIN, size / 4);
      if (a >= margin && b <= size - margin) continue;
      let delta;
      if (b - a >= size - 2 * margin) delta = a - margin;
      else if (lead === 'nearest') delta = a < margin ? a - margin : b - (size - margin);
      else delta = a - size * lead;
      if (axis === 'y') s.el.scrollTop += delta;
      else s.el.scrollLeft += delta;
    }
  }
}

/**
 * 重画前后让视野停在同一段音乐上（阶段 V2e）：记下谱面容器视野里最上面的那个块
 * （分段 + 起点）离视野上沿多远，画完把同一个块放回原处。只按像素还原的话，一旦重排
 * （拉宽拉窄窗口、缩放）行数变了，同一个 scrollTop 看到的就是别的小节。
 */
function edScrollAnchor() {
  const container = $('ed-gr-container');
  if (container.scrollHeight <= container.clientHeight + 1) return null;
  const top = container.getBoundingClientRect().top + container.clientTop;
  const staffs = [...container.children];
  for (let section = 0; section < staffs.length; section++) {
    for (const b of edStaffBlocks(staffs[section])) {
      const r = b.el.getBoundingClientRect();
      if (r.height > 0 && r.bottom > top) return { section, start: b.start, offset: r.top - top };
    }
  }
  return null;
}

function edRestoreScrollAnchor(anchor) {
  if (!anchor) return;
  const container = $('ed-gr-container');
  const staff = container.children[anchor.section];
  if (!staff) return;
  const b = edStaffBlocks(staff).find((blk) => Math.abs(blk.start - anchor.start) < 1e-6);
  if (!b) return;   // 那个块被这次编辑删掉了：留在按像素还原的位置
  const top = container.getBoundingClientRect().top + container.clientTop;
  container.scrollTop += b.el.getBoundingClientRect().top - top - anchor.offset;
}

/**
 * 算出某分段第 measure 小节（0 基）的时间区间 [start, end)。
 *
 * 走槽位而不是音符投影：空白小节里一个音符都没有（全是休止与延音线），用音符找
 * 小节会在最需要跳过去的那种谱上恰好失效。
 */
function edMeasureSpan(section, measure) {
  const slots = edSlotsOf(section);
  if (!slots.length) return null;
  const here = slots.filter((sl) => sl.ref.measure === measure);
  if (!here.length) return null;
  const after = slots.find((sl) => sl.ref.measure > measure);
  const total = (edRenders && edRenders[section] && edRenders[section].totalLength);
  const last = here[here.length - 1];
  let end;
  if (after) end = after.start;
  else if (typeof total === 'number') end = total;
  else end = last.start + (last.duration || 0);
  return { start: here[0].start, end };
}

/** 定时器句柄：下一次跳转要把上一次的闪光提前收掉。 */
let edJumpFlashTimer = 0;

/**
 * 跳到第 n 小节（谱面上印的编号，被反复截开的小节只算一个）。
 *
 * 所有分段一起滚：它们共用同一条时间轴，只滚一个会把上下两行谱错开，比不滚还难看。
 * 没有这一小节的分段（各声部长短不一）直接跳过。返回真正落到的小节号，越界被夹住。
 */
function edGotoMeasure(n) {
  if (!edDoc || !edDoc.sections || !edDoc.sections.length) return null;
  const count = Math.max(...edDoc.sections.map((sec) => sec.measures.length));
  if (!count) return null;
  const bars = edBars(0);
  const measure = measureOfBar(Number.isFinite(n) ? Math.floor(n) : 1, count, bars);
  const container = $('ed-gr-container');
  clearTimeout(edJumpFlashTimer);
  container.querySelectorAll('.jp-jump-flash').forEach((el) => el.remove());
  let hit = false;
  let reveal = null;
  [...container.children].forEach((staff, section) => {
    const span = edMeasureSpan(section, measure);
    if (!span) return;
    const a = edCaretGeometry(staff, span.start);
    if (!a || !a.layer) return;
    // 闪光盖住这一小节自己的块。不再拿下一小节的起点当右边界：换行以后它可能
    // 在下一行（V2d）。
    let x1 = a.x + 1;
    for (const b of edStaffBlocks(staff)) {
      if (b.start < span.start - 1e-9 || b.start >= span.end - 1e-9) continue;
      try {
        const bb = edBoxIn(b.el, a.layer);
        x1 = Math.max(x1, bb.x + bb.width);
      } catch (_e) { /* 未布局 */ }
    }
    hit = true;
    // 目标小节本来就在画面里时，不给点反馈就分不清到底跳没跳。
    const rect = document.createElementNS(SVGNS, 'rect');
    rect.setAttribute('class', 'jp-jump-flash');
    rect.setAttribute('x', `${a.x - 2}`);
    rect.setAttribute('y', `${a.y}`);
    rect.setAttribute('width', `${Math.max(4, x1 - a.x + 4)}`);
    rect.setAttribute('height', `${a.height}`);
    rect.setAttribute('rx', '3');
    // 垫到最底下，别盖住音符数字（与选中框同一套手法）。
    a.layer.insertBefore(rect, a.layer.firstChild);
    if (section === 0 || !reveal) reveal = rect;   // 滚到第一个声部的这一小节
  });
  if (!hit) return null;
  edReveal(reveal, { lead: 0.25 });
  edJumpFlashTimer = setTimeout(() => {
    container.querySelectorAll('.jp-jump-flash').forEach((el) => el.remove());
  }, 1200);
  return barNumber(measure, bars);
}

$('ed-gr-goto').addEventListener('change', () => {
  const input = $('ed-gr-goto');
  const landed = edGotoMeasure(parseInt(input.value, 10));
  if (landed === null) return;
  input.value = String(landed);   // 越界输入被夹住，把夹后的值写回去
  edSay(t('w.ed.goto_done', { n: landed }));
});

// 阶段3.6 实时更新：输入 → 防抖 → 重新解析并重绘。
// 防抖而不是逐键立即重绘，是因为解析在 Python 侧（阶段2 的解析器是唯一事实源，
// 不在前端重写一份），每次都要走一趟 pywebview 桥 IPC；逐键触发只会堆积一串
// 必然被下一次覆盖掉的往返。ED_GRAPHICAL_DEBOUNCE_MS 取 200ms：低于常人连续
// 打字的间隔（停手就更新），又足以把一个词的连续击键合并成一次渲染。
const ED_GRAPHICAL_DEBOUNCE_MS = 200;
let edGraphicalTimer = null;
let edGraphicalStale = false;   // 不在图形 tab 时发生过编辑 → 切回来要重拉
let edGraphicalSeq = 0;         // 作废迟到的响应（后发先至时不覆盖新结果）
let edGraphicalRendered = false; // 是否已有一份成功渲染的内容挂在容器里
let edRenderers = [];           // 每个分段一个 JianpuSVGRender 实例（阶段4.2 高亮要用）
let edSectionNotes = [];        // 每个分段的 render 音符数组（阶段5.2 命中测试要用）
let edSectionIdIndex = [];      // 每个分段：data-id → 该分段音符下标
let edSelection = null;         // { section, anchor, focus }（下标闭区间，anchor 可大可小）
let edDoc = null;               // 常驻模型（阶段5.3a 起由桥送来，事实源）
let edHistory = null;           // 该模型上的撤销/重做栈（阶段5.1）

/** The repeat marks that go into the file's header: not in the text, so sent along with it. Null: as the file has them. */
const edHeaderMarks = () => (edDoc ? headerRepeats(edDoc) : null);

// 阶段5.3b 的副作用：模型成为事实源之后，首次图形编辑会把整份文本按模型重新
// 生成，于是解析器没收进模型的东西（整行 % 注释、原有的换行版面）就没了。
// Python 侧拿真实序列化器实测这份文件会丢什么并回填 lossy；这里只负责在**第一次
// 真正动手改之前**问一次。为什么不在打开时就提示：只是切到图形页看一眼并不会
// 触发写回，那样问纯属打扰。
let edLossy = null;             // { comments?: number, layout?: true } | null
let edLossyAcked = false;       // 本文件已经问过并被确认，不再重复打断

function edScheduleGraphicalRender() {
  if (!edLoaded) return;
  if (!edEditorVisible()) {
    edGraphicalStale = true;  // 当前看不见，不浪费一次桥调用；露面时再补
    return;
  }
  clearTimeout(edGraphicalTimer);
  edGraphicalTimer = setTimeout(() => edRenderGraphical({ quiet: true }), ED_GRAPHICAL_DEBOUNCE_MS);
}

// quiet=true 用于实时重绘：不闪"加载中"占位符、不因为中途的临时语法错误就把已经
// 画好的谱面清空——打字打到一半（比如刚敲下 "q" 还没敲数字）文本必然短暂非法，
// 这时把整张谱擦掉换成红字是最难受的交互。保留上一版可见内容，让阶段1 的实时校验
// 层（波浪线 + toast）去负责告诉用户哪里有错，各司其职。
async function edRenderGraphical({ quiet = false } = {}) {
  if (!edLoaded) return;
  const ph = $('ed-gr-ph');
  const seq = ++edGraphicalSeq;
  edGraphicalStale = false;
  if (!quiet || !edGraphicalRendered) {
    ph.parentElement.classList.remove('hidden');
    ph.textContent = t('w.ed.graphical_placeholder');
  }
  const text = $('ed-text').value;
  const r = await api().editor_graphical_data(text, edHeaderMarks());
  if (seq !== edGraphicalSeq) return;  // 已有更新的一次渲染在路上，丢弃本次结果
  edParseProblem = r.ok ? '' : (r.message || r.error || '');
  if (!r.ok) {
    if (quiet && edGraphicalRendered) return;  // 实时重绘遇到临时错误：保留旧画面
    edGraphicalRendered = false;
    ph.parentElement.classList.remove('hidden');
    ph.textContent = r.error === 'parse_error'
      ? t('w.ed.graphical_parse_error', { line: r.line, message: r.message || '' })
      : t('w.ed.graphical_failed', { e: r.error || '' });
    return;
  }
  try {
    if (seq !== edGraphicalSeq) return;
    await edDrawRenders(r.renders);
    edDrawnText = text;
    // 阶段5.3a：常驻模型。文本侧发生改动 → 整份模型换新（文本是这一次编辑的
    // 源头）；图形侧编辑则反过来由模型生成文本。任一时刻只有一个方向在动，
    // 这样就不存在"两份表示互相同步"那种永远修不完的 bug（B4 第1条）。
    edDoc = r.doc || null;
    edHistory = edDoc ? new EditHistory(edDoc, edSelectionMark) : null;
    edSyncHeaderForm();
    edLossy = r.lossy || null;      // 本文件写回时会丢什么（Python 侧实测得出）
    // 文本重解析后音符下标可能已不指向原来那个音符，选中态作废。
    edSelection = null;
    if (edInputMode) { edNormalizeCursor(); edRenderCursor(); }   // 光标所在的小节可能已在文本里删掉
    edRenderSelection();
    edGraphicalRendered = true;
    ph.parentElement.classList.add('hidden');
  } catch (e) {
    edGraphicalRendered = false;
    ph.parentElement.classList.remove('hidden');
    ph.textContent = t('w.ed.graphical_failed', { e: String(e) });
  }
}

// ── 播放控件（阶段4.1）───────────────────────────────────────────────────────
function edFmtTime(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function edSyncTransport() {
  // 播放条在谱面工具条里常驻（8.0c），音频没准备好时置灰，不隐藏——隐藏会让工具条跳动。
  const ready = !!jianpuPlayer.duration;
  $('ed-gr-play').disabled = !ready;
  $('ed-gr-stop').disabled = !ready;
  const playing = jianpuPlayer.isPlaying;
  const btn = $('ed-gr-play');
  btn.innerHTML = playing
    ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  btn.title = t(playing ? 'w.ed.pause' : 'w.ed.play');
  $('ed-gr-time').textContent = `${edFmtTime(jianpuPlayer.positionSec)} / ${edFmtTime(jianpuPlayer.duration)}`;
}

// ── 播放高亮 + 自动滚动（阶段4.2）─────────────────────────────────────────────
// 每帧读一次 AudioContext 时钟算出"此刻哪个音符在响"，再交给对应分段的
// renderer 高亮。**位置来自发声用的同一个时钟**，不是另起一套定时器自己数拍子——
// 这正是"误差 < 1 帧"能成立的原因：高亮误差的上界就是一帧的间隔本身，掉帧只会
// 让高亮少更新几次，不会让它跟声音越漂越远。
// `redraw(note, true)` 的第二个参数是 fork 自带的横向自动滚动——只在谱面没法换行、
// 是一长行时起作用；换行后由 edUpdateHighlight 自己纵向跟随（阶段 V2e）。
let edHighlighted = [];   // 每个分段上一帧高亮的音符（用来判断"变了没"，避免每帧重画）

function edUpdateHighlight() {
  if (!edRenderers.length) return;
  const active = activeNotesAt(jianpuPlayer.notes, jianpuPlayer.positionSec);
  let follow = null;
  for (let i = 0; i < edRenderers.length; i++) {
    const note = active.get(i);
    if (note === edHighlighted[i]) continue;   // 这一分段没换音符，不必重画
    edHighlighted[i] = note;
    if (note) edRenderers[i].redraw(note, true);
    else edRenderers[i].clearHighlight();
    if (note && !follow) follow = { section: i, note };
  }
  // 阶段 V2e：换行后 fork 自己的横向跟随不起作用了，谱面要纵向跟着走。跟最上面那个声部
  // （几个声部各自换行、上下隔得远时没法同时跟，V2h 合成谱表组后自然一起走）；放到离视野
  // 上沿四分之一处，翻到新的一行时后面几行也看得见。
  if (follow) {
    const staff = $('ed-gr-container').children[follow.section];
    const id = window.jr.noteElementId(follow.note.start, follow.note.pitch);
    edReveal(staff && staff.querySelector(`g[data-id="${CSS.escape(id)}"]`), { lead: 0.25 });
  }
}

// ── 状态栏（阶段 8.5）────────────────────────────────────────────────────────
// 底栏中间一行：选中的是第几小节第几拍、什么音、多长。操作的回执（「已复制 3 个音符」）
// 也说在这里几秒钟，不再弹提示条盖住谱面。

let edSaidTimer = 0;

/** How a section's measures make up its printed bars, for jianpu-status.js. */
function edBars(section) {
  const render = (edRenders || [])[section] || {};
  return { joined: (render.repeats || {}).joined, pickup: !!render.anacrusis, offsets: render.barOffsets };
}

/** Says something in the status bar for a while; the next selection takes its place. */
function edSay(text) {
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
  const refs = edInputMode ? [edCursor].filter(Boolean) : edSelectedRefs();
  const section = refs.length && edDoc ? edDoc.sections[refs[0].section] : null;
  if (!section) return '';
  const bars = edBars(refs[0].section);
  // 声部中途换拍号会另开一个分段，它仍是同一个声部
  const partAt = (upTo) => edDoc.sections.filter((s, i) => i <= upTo && (i === 0 || s.opens_part !== false)).length;
  const said = partAt(edDoc.sections.length - 1) > 1 ? [t('w.ed.st.part', { n: partAt(refs[0].section) })] : [];
  said.push(edPlaceText(positionOf(section, refs[0], bars)));
  if (edInputMode) return [t('w.ed.input_mode'), ...said].join(' · ');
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
function edSyncFollowers() {
  edFollowLyric();
  edSyncPalette();
  edSyncStatus();
}

// ── 鼠标选择（阶段5.2）────────────────────────────────────────────────────────
// 选中态**不能**复用 fork 的高亮机制：那套是直接改 `<text>`/`<path>` 的 fill
// （见 vendor 里的 highlightElement），播放高亮一染色就会把选中色盖掉，反之亦然。
// 所以选中用另一条视觉通道——在音符分组里插一个垫在最底下的圆角矩形。fork 的
// highlight/reset 只挑 text/path 处理，碰不到 rect，两者因此可以同时存在：
// 一个音符可以既"被选中"（蓝底）又"正在响"（红字）。
const SVGNS = 'http://www.w3.org/2000/svg';

/** 选区归一化成闭区间 [from, to]（anchor 在后、focus 在前时也要正确）。 */
function edSelectionRange() {
  if (!edSelection) return null;
  const { section, anchor, focus } = edSelection;
  return { section, from: Math.min(anchor, focus), to: Math.max(anchor, focus) };
}

/** The selection by model address, for the history to hand back: { anchor, focus }, or null. */
function edSelectionMark() {
  if (!edSelection || edInputMode) return null;   // 录入时那个选区是进模式前留下的，与改动无关
  const at = (index) => {
    const note = (edSectionNotes[edSelection.section] || [])[index];
    return note && note.ref ? noteRef(edSelection.section, note.ref.measure, note.ref.index) : null;
  };
  const anchor = at(edSelection.anchor);
  const focus = at(edSelection.focus);
  return anchor && focus ? { anchor, focus } : null;
}

/** *reveal*: scroll the focus note into view; not while a drag is choosing the notes. */
function edRenderSelection({ reveal = true } = {}) {
  edSyncFollowers();
  const container = $('ed-gr-container');
  container.querySelectorAll('.jp-sel-rect').forEach((el) => el.remove());
  const range = edSelectionRange();
  if (!range) return;
  const staff = container.children[range.section];
  if (!staff) return;
  const notes = edSectionNotes[range.section] || [];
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
    if (i === edSelection.focus) focusG = g;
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

/** True when the selection or the cursor has moved since playback last started: playing again starts there. */
let edPlayElsewhere = false;

/** Before playing: goes to the selection (or the cursor's measure), as in MuseScore; a paused position is resumed. */
function edSeekToSelection() {
  if (!edPlayElsewhere && jianpuPlayer.positionSec > 0) return;
  edPlayElsewhere = false;
  let section = 0;
  let start = 0;
  if (edInputMode && edCursor) {
    const span = edMeasureSpan(edCursor.section, edCursor.measure);
    if (!span) return;
    ({ section } = edCursor);
    ({ start } = span);
  } else if (edSelection) {
    ({ section } = edSelection);
    ({ start } = edSectionNotes[section][Math.min(edSelection.anchor, edSelection.focus)]);
  } else return;
  const timed = jianpuPlayer.notes.find((n) => n.section === section && n.note.start >= start - 1e-6);
  if (timed) jianpuPlayer.seek(timed.t);
}

function edSetSelection(section, index, extend) {
  if (extend && edSelection && edSelection.section === section) {
    edSelection = { section, anchor: edSelection.anchor, focus: index };
  } else {
    // Shift 点到了另一个声部：跨谱表选区在音乐上没有意义（那是两条独立声部），
    // 直接把锚点挪过去、当成在新声部里重新起选。
    edSelection = { section, anchor: index, focus: index };
  }
  edRenderSelection();
  edPlayElsewhere = true;
}

function edClearSelection() {
  if (!edSelection) return;
  edSelection = null;
  edRenderSelection();
}

/** True when a drawn group shows a digit (a note or a reprint of one), not a dash or a rest. */
function edIsDrawnDigit(g) {
  return [...g.querySelectorAll('text')].some((el) => !el.hasAttribute('data-dynamic') && /^[1-7]$/.test(el.textContent));
}

/** The part and the note (an index into edSectionNotes) a drawn element belongs to; null when it is no note. */
function edNoteAt(el) {
  const staff = el.closest('.graphical-staff');
  const section = staff ? [...$('ed-gr-container').children].indexOf(staff) : -1;
  if (section < 0) return null;
  // 歌词画在整行的歌词层里、不在音符分组里（V2i，否则选中框和光标都会被歌词撑大），
  // 点一个字按它记下的起点找回音符。
  const syllable = el.closest('text[data-lyric-at]');
  if (syllable) {
    const at = parseFloat(syllable.getAttribute('data-lyric-at'));
    const sung = (edSectionNotes[section] || []).findIndex((n) => Math.abs(n.start - at) < 1e-6);
    return sung >= 0 ? { section, index: sung } : null;
  }
  const g = el.closest('g[data-id]');
  if (!g) return null;
  const id = g.getAttribute('data-id');
  let index = edSectionIdIndex[section] ? edSectionIdIndex[section].get(id) : undefined;
  // 跨小节延续的音在小节线后被重印成数字（jianpu-ly 的印法，V1h）——它不是独立的音符，
  // 点它就选中它延续的那个音（V1i）。只认画成数字的分组：横线不在此列。
  if (index === undefined && edIsDrawnDigit(g)) {
    const cut = id.lastIndexOf('-');
    const held = heldNoteIndex(edSectionNotes[section], parseFloat(id.slice(0, cut)), Number(id.slice(cut + 1)));
    if (held >= 0) index = held;
  }
  // 命中的可能是休止符块之类没有对应 render 音符的分组——那些不可选。
  return index === undefined ? null : { section, index };
}

$('ed-gr-container').addEventListener('click', (e) => {
  // 点表头、调号、拍号是去改它们（下面另有监听器开浮层），不是点空白处——选区留着。
  if (e.target.closest('[data-header], [data-signature]')) return;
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
  if (JSON.stringify(next) === JSON.stringify(edSelection)) return;
  edSelection = next;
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

function edEndLasso() {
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
  if (e.button !== 0 || e.pointerType !== 'mouse' || e.shiftKey || edInputMode || onBar || edDrawnIsBehind()) return;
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
    edPlayElsewhere = true;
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
    const hit = edInputMode ? null : edNoteAt(e.target);
    if (!hit) return;
    edSetSelection(hit.section, hit.index, false);
    edOpenLyrics(Number(e.target.closest('[data-lyric]')?.dataset.lyric) || 1);
    return;
  }
  const at = edSlotRefAt(e.target);
  if (at) edSetInputMode(true, at);
});

// ── 歌词录入（阶段 8.7）─────────────────────────────────────────────────────
// 输入框跟着选中的那个音走：空格、连字符把字放到这个音上，选区移到下一个音，框也就到了那里。
// 于是撤销、状态栏、滚进视野都不用另写——历史每一步记着动手前的选区，撤销一步就回到那个音。

const ED_MAX_VERSE = 9;      // jianpu-ly 的段号只认一位数
let edLyric = null;          // { verse, ref, touched }：框开着时；touched＝用户改过框里的字

/** The notes that take a syllable -- a slur's later ones do not -- each with its place among the drawn notes. */
const edLyricNotes = () => {
  const { section } = edSelection;
  const slurred = slurredNotes(edDoc.sections[section]);
  return (edSectionNotes[section] || []).map((n, index) => {
    const ref = noteRef(section, n.ref.measure, n.ref.index);
    return { ref, note: edModelNote(ref), index };
  }).filter(({ note }) => !slurred.has(note));
};
/** Which of *notes* (see edLyricNotes) sings at the *focus*-th drawn note: that one, or the one its slur began on. */
const edLyricAt = (notes, focus) => notes.findLastIndex((n) => n.index <= focus);

async function edOpenLyrics(verse = 1) {
  while (edPushesOut) await edPushing;   // 上一次编辑画完会重设选区，那时框里可能已经打了字
  if (!edSelection || !edDoc || !await edConfirmFirstEdit() || !edSelection) return;
  edLyric = { verse, ref: null, touched: false };
  $('ed-lyric').classList.remove('hidden');
  const notes = edLyricNotes();
  edSetSelection(edSelection.section, notes[edLyricAt(notes, Math.min(edSelection.anchor, edSelection.focus))].index, false);
  $('ed-lyric-text').focus();
}

/** Puts the box under the selected note, with its syllable when it is another note than before. */
function edFollowLyric() {
  if (!edLyric) return;
  const ref = edFocusedRef();
  const note = edModelNote(ref);
  if (!note) { edCloseLyrics(); return; }
  // 撤销可能把选区还到圆滑线里面的音上：框要回到唱字的那个音
  const notes = edLyricNotes();
  const { index } = notes[edLyricAt(notes, edSelection.focus)];
  if (index !== edSelection.focus) { edSetSelection(edSelection.section, index, false); return; }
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
  if (!edLyric || !edSelection) return;
  const staff = $('ed-gr-container').children[edSelection.section];
  const drawn = (edSectionNotes[edSelection.section] || [])[edSelection.focus];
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
  const notes = all.slice(edLyricAt(all, edSelection.focus));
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
  const changed = cmds.length > 0 && edHistory.doGroup(cmds);
  edLyric.touched = false;
  const extra = syllables.length - notes.length;
  const said = extra > 0 ? t('w.ed.lyric.too_long', { n: extra }) : (text !== raw ? t('w.ed.lyric.unprintable') : '');
  return { count: Math.min(notes.length, Math.max(1, syllables.length)), changed, said };
}

/** Puts the box's text down and goes *delta* notes on (counted past what was put down) or to verse *verse*. */
function edLyricStep(delta, { hyphen, verse = edLyric.verse } = {}) {
  const { count, changed, said } = edPutLyrics(hyphen);
  const { section, focus } = edSelection;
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
  const { changed, said } = keep && edSelection && edDoc ? edPutLyrics() : {};
  edLyric = null;
  $('ed-lyric').classList.add('hidden');
  if (changed) edPushModel(edFocusedRef, edSelection.focus);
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

// ── 键盘编辑（阶段5.3b）──────────────────────────────────────────────────────
// 一次按键 → 一条语义命令 → 命令栈（阶段5.1）改常驻模型 → 模型过桥序列化
// （阶段5.3a）→ 回来的文本灌进 textarea、回来的 renders 直接重画。
// 注意方向：**模型是事实源**，文本和图形都是它的投影。所以这里不去拼文本、
// 也不重新解析，只把模型算出来的结果铺到两个视图上。

/** 选中焦点音符在模型里的地址（渲染投影是有损的，靠 Python 带回的 ref 反查）。 */
function edFocusedRef() {
  if (!edSelection) return null;
  const notes = edSectionNotes[edSelection.section] || [];
  const note = notes[edSelection.focus];
  if (!note || !note.ref) return null;
  return noteRef(edSelection.section, note.ref.measure, note.ref.index);
}

/** 编辑后把选区落回同一个音符；音符已被删掉时退而选原位置上的那个。 */
function edReselect(ref, fallbackIndex, lastRef) {
  if (!ref) { edSyncFollowers(); return; }   // 选区多半刚被清掉（删除、粘贴之后）
  const notes = edSectionNotes[ref.section] || [];
  const locate = (r) => notes.findIndex(
    (n) => n.ref && n.ref.measure === r.measure && n.ref.index === r.index);
  let index = locate(ref);
  if (index < 0) index = Math.min(fallbackIndex, notes.length - 1);
  if (index < 0) { edSelection = null; edRenderSelection(); return; }
  // 批量变换之后整段应当仍然选中——否则用户想连着按两次（比如升八度再升一次）
  // 第二次就只作用在一个音符上了。lastRef 缺省时退化成原来的单音符行为。
  let focus = index;
  if (lastRef) {
    const last = locate(lastRef);
    if (last >= 0) focus = last;
  }
  edSelection = { section: ref.section, anchor: index, focus };
  edRenderSelection();
  edPlayElsewhere = true;
}

/** 把当前模型送去序列化，并用返回结果刷新两个视图。 */
function edPushModel(...args) {
  edPushesOut += 1;
  edEndLasso();   // 框选认的是旧画面上的音
  const push = edSendModel(...args).finally(() => { edPushesOut -= 1; });
  edPushing = Promise.allSettled([edPushing, push]);
  return push;
}

let edPushing = Promise.resolve();   // 还在路上的图形编辑
let edPushesOut = 0;
let edPushSeq = 0;     // 发出的次序；桥的每次调用各在一个线程里，回来的次序不保证
let edPushShown = 0;

/** True while the drawn score is behind the model or the text: what is seen there may be something else by now. */
const edDrawnIsBehind = () => edPushesOut > 0 || edDrawnText !== $('ed-text').value;

let edParseProblem = '';   // 文本最近一次解析失败的原因

/** Refuses a graphical edit, saying why, while the text holds something the model does not: the edit would write over it. */
function edTextIsAhead() {
  if (edPushesOut || edDrawnText === $('ed-text').value) return false;
  toast(t('w.ed.text_ahead', { why: edParseProblem }), { severity: 'warning' });
  return true;
}

/** The text to save or print: waits for a graphical edit still on its way into the text box. */
async function edSettledText() {
  await edPushing;
  return $('ed-text').value;
}

async function edSendModel(keepRef, fallbackIndex, lastRef) {
  const gen = edLoadGen;
  const seq = ++edPushSeq;
  edSetDirty(true);   // 模型已经改了：结果回来之前点“返回”也要问
  const r = await api().editor_apply_doc(edDoc);
  if (gen !== edLoadGen || seq < edPushShown) return;   // 等待期间打开了别的文件，或更新的一次已经先回来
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
  edDrawnText = r.text;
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
async function edConfirmFirstEdit() {
  if (edTextIsAhead()) return false;
  if (!edLossy || edLossyAcked) return true;
  const parts = [];
  if (edLossy.comments) parts.push(t('w.ed.lossy_comments', { n: edLossy.comments }));
  if (edLossy.layout) parts.push(t('w.ed.lossy_layout'));
  if (edLossy.syllables) parts.push(t('w.ed.lossy_syllables', { n: edLossy.syllables }));
  if (!confirm(t('w.ed.lossy_confirm', { what: parts.join(t('w.ed.lossy_join')) }))) return false;
  edLossyAcked = true;
  return true;
}

/** 选区里每个音符的模型地址，按谱面顺序（阶段5.6a 批量变换的作用域）。 */
function edSelectedRefs() {
  const range = edSelectionRange();
  if (!range) return [];
  const notes = edSectionNotes[range.section] || [];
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
async function edRunSelectionCommands(cmds, refs) {
  if (!edDoc || !edHistory) return;
  if (!await edConfirmFirstEdit()) return;
  const ordered = orderBatch(cmds);
  if (!ordered.length) return;
  const structural = ordered.some((c) => c.type === 'delete_note');
  const fallbackIndex = edSelection ? Math.min(edSelection.anchor, edSelection.focus) : 0;
  if (!edHistory.doGroup(ordered)) return;
  if (structural) {
    // 选中的音符已经不存在了，没有"原位置"可留——显式清空，别让 edSelection
    // 带着旧下标继续指向别的音符（5.5a 删小节时踩过同一个坑）。
    edSelection = null;
    await edPushModel(null, 0);
    return;
  }
  await edPushModel(refs[0], fallbackIndex, refs[refs.length - 1]);
}

async function edUndoRedo(redo) {
  while (edPushesOut) await edPushing;   // 连按时一步一步来：上一步画完，选区的地址才对得上
  if (!edDoc || !edHistory || edTextIsAhead()) return;
  const keepRef = edFocusedRef();
  const kept = edModelNote(keepRef);
  const fallbackIndex = edSelection ? edSelection.focus : 0;
  if (!(redo ? edHistory.redo() : edHistory.undo())) return;
  // 选区回到那一步之前的样子（#15）。那时什么也没选，就留着现在选的音——只要它还在谱里
  const mark = edInputMode ? null : edHistory.restored;
  if (mark) { await edPushModel(mark.anchor, fallbackIndex, mark.focus); return; }
  const still = kept && allRefs(edDoc).find((ref) => getNote(edDoc, ref) === kept);
  if (!still) edSelection = null;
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
function edEditSelection(action, key) {
  const refs = edSelectedRefs();
  const cmds = action === 'delete-note' ? deleteCommands(edDoc, refs) : refs.map((ref) => edNoteCommand(action, ref, key));
  if (!cmds.some(Boolean)) return false;
  return edRunSelectionCommands(cmds, refs);
}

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

let edInputMode = false;
let edCursor = null;            // 模型地址 {section, measure, index}；index 可等于小节长度（末尾追加位）
let edSectionSlots = [];        // 每个分段的槽位数组（Python 送来，含休止符/横线）
// 录入时的"当前音符属性"，沿用 MuseScore 的黏滞语义：设一次，之后每个新音符都
// 用它，直到再改。比"每个音符敲完再修"少一半按键，也让 1234 连打的结果可预期。
let edInputAttrs = { duration: 1.0, duration_dots: 0, octave: 0, accidental: '' };

/** 取某个分段的槽位数组。 */
function edSlotsOf(section) {
  return edSectionSlots[section] || [];
}

/** 光标所在槽位的起始时刻（四分音符为单位）；末尾追加位取谱段总长。 */
function edCursorStart() {
  if (!edCursor) return null;
  const slots = edSlotsOf(edCursor.section);
  const hit = slots.find(
    (s) => s.ref.measure === edCursor.measure && s.ref.index === edCursor.index);
  if (hit) return hit.start;
  // 追加位：落在最后一个槽位的末尾。
  const before = slots.filter(
    (s) => s.ref.measure < edCursor.measure
      || (s.ref.measure === edCursor.measure && s.ref.index < edCursor.index));
  if (!before.length) return slots.length ? slots[0].start : 0;
  const last = before[before.length - 1];
  return last.start + (last.duration || 0);
}

/**
 * 把一个时刻换算成谱面上的 x 坐标。
 *
 * 靠 fork 给每个块留的 `data-block-start` 反查：找到起点不晚于该时刻的最后一
 * 个块，再按时刻在块内的比例插值。为什么要插值而不是直接用块的左边缘——
 * JianpuRender 会把一段连续的空隙**合并成一个休止块**，空白小节的四个槽位很
 * 可能只对应一个块；不插值的话四个光标位置会叠在同一个 x 上，看起来像没动。
 * 块长从下一个块的起点推出来，全程只依赖 DOM，不去猜 fork 内部怎么切块。
 */
/**
 * An element's bounding box in another element's coordinates (both in one SVG).
 * `getBBox()` alone is in the element's own coordinates, and since the score is
 * laid out in lines (stage V2b–V2c′) every line, measure and block carries a
 * transform of its own: a box taken in one group is not a position in another.
 */
function edBoxIn(el, layer) {
  const box = el.getBBox();
  const m = layer.getCTM().inverse().multiply(el.getCTM());
  const a = new DOMPoint(box.x, box.y).matrixTransform(m);
  const b = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(m);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** A staff's blocks (`data-block-start` groups), sorted by start. */
function edStaffBlocks(staff) {
  return [...staff.querySelectorAll('[data-block-start]')]
    .map((el) => ({ el, start: parseFloat(el.getAttribute('data-block-start')) }))
    .filter((b) => Number.isFinite(b.start))
    .sort((a, b) => a.start - b.start);
}

function edCaretGeometry(staff, atStart) {
  const groups = edStaffBlocks(staff);
  if (!groups.length) return null;

  let i = 0;
  while (i + 1 < groups.length && groups[i + 1].start <= atStart + 1e-9) i++;
  const block = groups[i];
  // 覆盖层图元（光标、跳转闪光）必须插进**块自己所在的那个分组**，而不是 SVG
  // 根节点：fork 把所有块放在 `g[data-id=music]` 里，它外面套着
  // `g[data-id=main-content]`，带着 `translate(0, yBaseline + verticalPadding)`
  // （再加上谱头高度；见 fork 的 jianpu_svg_render.ts updateLayout）。插到根上就少
  // 了这一层平移：实测光标画在屏幕 y=189，而音符在 y=269，整整高了 80px（5.6c-2
  // 量得）。这一条同时也解决了横向裁切——fork 每个谱表里有两个 SVG（固定 200px 宽
  // 的 overlay 与和乐谱等宽的主 SVG），插到 overlay 根上的话 x 一超过 200 就被
  // overflow:hidden 裁掉（5.6c-1 实测）。换行以后（V2d）块的父分组是它所在的小节；
  // 各个块又各自带着对齐平移，所以位置一律经 edBoxIn 换算到这一层的坐标里。
  const layer = block.el.parentElement;
  // 光标的上下边界只看同一行：换行后每行的局部 y 都一样，混进别的行只会让高度
  // 跟着别处的八度点、连线忽高忽低。没换行时没有行分组，就看全部。
  const line = block.el.closest('g[data-line]');
  let minY = Infinity;
  let maxY = -Infinity;
  let box = null;
  for (const b of groups) {
    if (line && !line.contains(b.el)) continue;
    let bb;
    try {
      bb = edBoxIn(b.el, layer);
    } catch (_e) {
      continue;                     // 未布局的元素取 bbox 会抛
    }
    if (b === block) box = bb;
    if (bb.height > 0) {
      minY = Math.min(minY, bb.y);
      maxY = Math.max(maxY, bb.y + bb.height);
    }
  }
  if (!box || !Number.isFinite(minY)) return null;
  const next = groups[i + 1];
  const span = next ? next.start - block.start : 0;
  const ratio = span > 1e-9 ? Math.min(1, Math.max(0, (atStart - block.start) / span)) : 0;
  const pad = 4;
  return {
    layer,
    x: box.x + ratio * box.width,
    y: minY - pad,
    height: (maxY - minY) + pad * 2,
  };
}

function edRenderCursor() {
  if (edInputMode) edSyncStatus();
  const container = $('ed-gr-container');
  container.querySelectorAll('.jp-caret').forEach((el) => el.remove());
  if (!edInputMode || !edCursor) return;
  const staff = container.children[edCursor.section];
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
  chip.classList.toggle('hidden', !edInputMode);
  if (!edInputMode) return;
  const { duration, duration_dots: dots, octave, accidental } = edInputAttrs;
  const beats = dots > 0 ? `${duration / 1.5}.` : `${duration}`;
  const marks = (accidental || '')
    + (octave > 0 ? '↑'.repeat(octave) : '')
    + (octave < 0 ? '↓'.repeat(-octave) : '');
  chip.textContent = `${t('w.ed.input_mode')} ${beats}${marks ? ' ' + marks : ''}`;
}

/** 把光标挪到合法位置：越过小节末尾就进下一小节，全谱末尾停在追加位。 */
function edNormalizeCursor() {
  if (!edCursor || !edDoc) return;
  const section = edDoc.sections[edCursor.section];
  if (!section || !section.measures.length) { edCursor = null; return; }
  let { measure, index } = edCursor;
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
  edCursor = { section: edCursor.section, measure, index };
}

function edMoveCursor(delta) {
  edPlayElsewhere = true;
  if (!edCursor || !edDoc) return;
  const section = edDoc.sections[edCursor.section];
  if (!section) return;
  let { measure, index } = edCursor;
  index += delta;
  while (index < 0 && measure > 0) {
    measure -= 1;
    index += section.measures[measure].length;
  }
  edCursor = { section: edCursor.section, measure, index: Math.max(0, index) };
  edNormalizeCursor();
  edRenderCursor();
}

/** *at*: the slot to start entering from; the selected note when left out. */
function edSetInputMode(on, at = null) {
  edInputMode = !!on;
  if (edInputMode) {
    // 进入录入模式：从当前选中的音符起录；没有选中就从谱头起。
    const ref = at || edFocusedRef();
    edCursor = ref
      ? { section: ref.section, measure: ref.measure, index: ref.index }
      : { section: 0, measure: 0, index: 0 };
    edNormalizeCursor();
  } else {
    edCursor = null;
  }
  edRenderModeChip();
  edRenderCursor();
  edSay(t(edInputMode ? 'w.ed.input_mode_on' : 'w.ed.input_mode_off'));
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
async function edInsertAtCursor(symbol) {
  if (!edDoc || !edHistory || !edCursor) return;
  if (!await edConfirmFirstEdit()) return;
  const at = noteRef(edCursor.section, edCursor.measure, edCursor.index);
  const cmds = enterNoteCommands(edDoc, at, edNoteToInsert(symbol));
  if (!cmds || !edHistory.doGroup(cmds)) return;
  edCursor = { section: at.section, measure: at.measure, index: at.index + 1 };
  edNormalizeCursor();
  await edPushModel(null, 0);
}

/** 录入时的时值、八度、附点、升降号都是黏滞属性：设一次，之后每个新音符都用它，不改已录入的音符。 */
function edSetInputAttrs(change) {
  Object.assign(edInputAttrs, change);
  edRenderModeChip();
}
const edInputOctave = (delta) => edSetInputAttrs({ octave: Math.max(-3, Math.min(3, edInputAttrs.octave + delta)) });
const edInputStep = (dir) => edSetInputAttrs(steppedDuration(edInputAttrs, dir) || {});
function edInputDot() {
  const dotted = edInputAttrs.duration_dots > 0;
  edSetInputAttrs({ duration_dots: dotted ? 0 : 1, duration: dotted ? edInputAttrs.duration / 1.5 : edInputAttrs.duration * 1.5 });
}

// ── 小节插入/删除（阶段5.5a）─────────────────────────────────────────────────
// 计划文档明确写了键位：`Enter` 插入小节。删除没有明确写，照抄 MuseScore 的
// "Ctrl+Delete 删除选中小节"——与已经建立的"照抄 MuseScore 肌肉记忆"基调一致，
// 且不会跟已占用的 Delete（删音符）/Backspace（录入模式回退）冲突。
// 两个操作在选择模式和录入模式下语义相同：都是对"光标/选中音符所在的那个小节"
// 动手，所以先统一算出"当前在哪个小节"，两条路径共用。

/** 当前操作对象所在的小节地址；选择模式看选中音符，录入模式看光标。 */
function edCurrentMeasureRef() {
  if (edInputMode) return edCursor ? { section: edCursor.section, measure: edCursor.measure } : null;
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
async function edInsertMeasure(at = edCurrentMeasureRef()) {
  if (!edDoc || !edHistory) return;
  if (!at) return;
  if (!await edConfirmFirstEdit()) return;
  const section = edDoc.sections[at.section];
  if (!section) return;         // 地址失效（模型刚被换掉）时安静收手，不要抛
  const insertAt = { section: at.section, measure: at.measure + 1 };
  const notes = blankMeasureNotes(barQuarterLength(section.time_sig));
  const kept = edInputMode ? null : edSelectionMoved(at.section, insertAt.measure, 1);   // 选择模式下仍选着原来的音符
  if (!edHistory.do({ type: 'insert_measure', at: insertAt, notes })) return;
  if (edInputMode) edCursor = { section: insertAt.section, measure: insertAt.measure, index: 0 };
  await edPushModel(kept && kept[0], edSelection ? edSelection.focus : 0, kept && kept[1]);
}

/** 删除 *at*（缺省为当前小节）。拒绝删空整个分段的最后一个小节（命令层已经会拒绝，这里
 * 只负责删除成功后把选择/光标落到一个仍然存在的位置上）。 */
async function edDeleteMeasure(at = edCurrentMeasureRef()) {
  if (!edDoc || !edHistory || !at) return;
  const section = edDoc.sections[at.section];
  if (section && section.measures.length === 1) { toast(t('w.ed.only_measure')); return; }
  if (!await edConfirmFirstEdit()) return;
  const kept = edSelectionMoved(at.section, at.measure, -1);
  if (!edHistory.do({ type: 'delete_measure', at: { section: at.section, measure: at.measure } })) {
    toast(t('w.ed.only_in_repeat'));
    return;
  }
  if (edInputMode) {
    edCursor = { section: at.section, measure: at.measure, index: 0 };
    edNormalizeCursor();
    await edPushModel(null, 0);
    return;
  }
  // 右键删的可以是别处的小节：选区不在里面就留着
  if (kept) { await edPushModel(kept[0], 0, kept[1]); return; }
  // 被选中的音符连同它所在的小节一起消失了，没有"原位置"可循——显式清空选择，
  // 而不是让 edSelection 带着删除前的下标继续留在内存里（那会在下一次按键时
  // 悄悄指向一个毫不相干的音符）。
  edSelection = null;
  await edPushModel(null, 0);
}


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
function edSyncHeaderForm() {
  $('ed-gr-toolbar').classList.toggle('hidden', !edDoc);
  $('ed-palette').classList.toggle('hidden', !edDoc || !edPaletteOpen);   // 开关在工具条上，跟着它一起收
  edSyncFollowers();
  if (!edDoc) { edCloseHdrPop(); return; }
  edSyncZoomUI();
  const measures = Math.max(...edDoc.sections.map((sec) => sec.measures.length), 0);
  $('ed-gr-goto').min = String(barNumber(0, edBars(0)));
  $('ed-gr-goto').max = String(Math.max(1, barNumber(measures - 1, edBars(0))));
  for (const { input, field } of ED_HEADER_FIELDS) {
    const el = $(input);
    if (el === document.activeElement) continue;
    const value = edDoc[field];
    el.value = value === null || value === undefined ? '' : String(value);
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
  if (!edDoc || !edHistory) return;
  const el = $(spec.input);
  let value;
  if (spec.numeric) {
    const n = parseInt(el.value, 10);
    // 速度非法（空、0、负数、文字）就退回模型现值，不写进去——与其存一个
    // 序列化不出来的 tempo，不如让输入框弹回去，用户一眼看得见没生效。
    if (!Number.isFinite(n) || n <= 0) { edSyncHeaderForm(); return; }
    value = n;
  } else {
    value = el.value.trim();
  }
  if (!await edConfirmFirstEdit()) { edSyncHeaderForm(); return; }
  if (!edHistory.do({ type: 'set_doc_field', field: spec.field, value })) {
    edSyncHeaderForm();   // 被拒（多半是值没变）——让表单与模型保持一致
    return;
  }
  // 表头改动不牵涉任何音符地址，选区/光标原样留着即可。
  await edPushModel(edFocusedRef(), edSelection ? edSelection.focus : 0);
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
  if (!edDoc) return;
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
      const value = edDoc ? edDoc[field] : null;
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

let edKeyPopOpen = false;

function edPopulateTonics() {
  const sel = $('ed-keypop-tonic');
  if (sel.options.length) return;
  for (const k of KEY_TONICS) {
    const opt = document.createElement('option');
    opt.value = k;
    // 与新建向导一致，界面上用真正的乐理符号，值仍是 ASCII 的 '#'/'b'。
    opt.textContent = k.replace('#', '♯').replace('b', '♭');
    sel.appendChild(opt);
  }
}

function edCloseKeyPop() {
  edKeyPopOpen = false;
  $('ed-keypop').classList.add('hidden');
}

/** 把浮层摆到被点中的调号字样下方，位置相对 #ed-gr-stage。 */
function edOpenKeyPop(target) {
  if (!edDoc) return;
  edPopulateTonics();
  const { degree, tonic } = parseKeyHeader(edDoc.key_header);
  $('ed-keypop-mode').value = degree === '6' ? 'minor' : 'major';
  // 表头里的主音若不在下拉表内（手写文件可能有），先补一项，免得 select 悄悄
  // 落到第一项上、让用户以为调号本来就是那个。
  const sel = $('ed-keypop-tonic');
  if (!KEY_TONICS.includes(tonic)) {
    const opt = document.createElement('option');
    opt.value = tonic;
    opt.textContent = tonic;
    sel.appendChild(opt);
  }
  sel.value = tonic;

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
  pop.style.top = `${box.bottom - stage.top + 6}px`;
}

async function edCommitKey() {
  if (!edDoc || !edHistory) return;
  const degree = $('ed-keypop-mode').value === 'minor' ? '6' : '1';
  const header = formatKeyHeader(degree, $('ed-keypop-tonic').value);
  edCloseKeyPop();
  if (!await edConfirmFirstEdit()) return;
  if (!edHistory.do({ type: 'set_doc_field', field: 'key_header', value: header })) return;
  toast(t('w.ed.key_changed', { k: header }));
  // 调号不牵涉音符地址，选区原样保留。
  await edPushModel(edFocusedRef(), edSelection ? edSelection.focus : 0);
}

$('ed-keypop-mode').addEventListener('change', edCommitKey);
$('ed-keypop-tonic').addEventListener('change', edCommitKey);

// ── 拍号就地编辑（阶段5.6b-3）──────────────────────────────
// 改拍号**不重新分小节**（B5② 仅警告不自动调整）：小节内容一字不动，
// 只换标记，超/欠拍交给校验层标黄。分母用下拉而不是自由输入，把 `4/0`
// 这类值挡在源头——它曾让 blankMeasureNotes 死循环把页面卡死（5.5a 实测）。

let edTimePopOpen = false;

function edPopulateDenominators() {
  const sel = $('ed-timepop-den');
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

function edClosePopovers() {
  edCloseKeyPop();
  edCloseTimePop();
  edCloseHdrPop();
}

function edOpenTimePop(target) {
  if (!edDoc || !edDoc.sections || !edDoc.sections.length) return;
  edPopulateDenominators();
  const { num, den } = parseTimeSig(edDoc.sections[0].time_sig);
  $('ed-timepop-num').value = String(num);
  $('ed-timepop-den').value = String(TIME_SIG_DENOMINATORS.includes(den) ? den : 4);
  edPositionPopover($('ed-timepop'), target);
  edTimePopOpen = true;
}

async function edCommitTimeSig() {
  if (!edDoc || !edHistory || !edDoc.sections.length) return;
  // 弱起后缀（`3/4,8` 里的 `8`）记的是"第一小节是个几分音符的弱起"，与
  // 拍号无关，改拍号时必须原样带着走——本地语料里有 5 个文件带它。
  const { pickup } = parseTimeSig(edDoc.sections[0].time_sig);
  const value = formatTimeSig(
    parseInt($('ed-timepop-num').value, 10), $('ed-timepop-den').value, pickup);
  edCloseTimePop();
  if (!await edConfirmFirstEdit()) return;
  if (!edHistory.do({ type: 'set_time_sig', value })) return;
  toast(t('w.ed.time_changed', { t: value }));
  await edPushModel(edFocusedRef(), edSelection ? edSelection.focus : 0);
}

$('ed-timepop-num').addEventListener('change', edCommitTimeSig);
$('ed-timepop-den').addEventListener('change', edCommitTimeSig);

// ── 记号调色板（阶段8.2）────────────────────────────────────────────────────
// 谱面左边的一栏：选中音符，点一个记号，整个选区一起加上；再点一次去掉。
// 有哪些记号、点了变成什么命令，全在 palette.js 的表里，这里只管画按钮。
// 与原来的力度浮层不同，它开着不挡谱面、点完也不关，可以一处接一处地加。

let edPaletteOpen = false;
const edPaletteItems = new Map();   // 按钮 → 条目

/** The note object of the model at *ref*. */
function edModelNote(ref) {
  const section = ref && edDoc ? edDoc.sections[ref.section] : null;
  const measure = section && section.measures && section.measures[ref.measure];
  return (measure && measure[ref.index]) || null;
}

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
  const at = (ref) => measureInPart(edDoc, ref.section, ref.measure);
  return { doc: edDoc, span: { first: at(refs[0]), last: at(refs[refs.length - 1]) } };
}

/** Which marks the focus note carries, and whether there is a note to put one on. */
function edSyncPalette() {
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

function edSetPalette(open) {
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
  if (item.of === 'measures' && edDoc.sections.some((s) => (s.repeats || []).length)) {
    toast(t('w.ed.repeats_in_text'));
    return;
  }
  const { section } = picked[0].ref;
  const where = edWhere(picked.map((p) => p.ref));
  const part = edDoc.sections[section].measures.flatMap((m, measure) => m.map((note, index) => ({ ref: noteRef(section, measure, index), note })));
  const on = item.isOn(focus, picked[0].note, picked[picked.length - 1].note, where);
  const cmds = item.commands(picked, on, part, where);
  if (!cmds.length && item.refused) toast(t(item.refused));
  await edRunSelectionCommands(cmds, picked.map((p) => p.ref));
}

/** D：把键盘焦点交给调色板（没开就先打开），落在已经亮着的记号上，否则第一个。 */
function edFocusPalette() {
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
  if (!edKeyPopOpen && !edTimePopOpen && !edHdrPopOpen) return;
  // 表头浮层的开关按钮自己会 toggle，别让这里抢在前头把它关掉又打开。
  if (e.target.closest && e.target.closest('#ed-keypop, #ed-timepop, #ed-hdrpop, #ed-gr-hdr')) return;
  edClosePopovers();
});

// ── 复制 / 粘贴（阶段5.5b）────────────────────────────────────────────────────
// 剪贴板刻意**声明在换文件的重置之外**：验收要的就是"片段跨文件粘贴保真"，
// 复制完换个文件再粘贴是主用法，一重置就没了。它存的是纯模型对象，与来源文档
// 没有任何引用关系（extractFragment 做的是深拷贝），所以拿到别的文档里粘也不会
// 牵连原文件。
let edClipboard = null;   // { aligned:true, measures:[[note]] } | { aligned:false, notes:[note] }

/** 复制的落点：选区第一个和最后一个**画出来的**音符各自的模型地址。 */
function edSelectionRefs() {
  const range = edSelectionRange();
  if (!range) return null;
  const notes = edSectionNotes[range.section] || [];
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
      title: '', composer: '', key_header: edDoc.key_header, tempo: 0,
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
function edCopySelection() {
  if (!edDoc) return;
  const refs = edSelectionRefs();
  if (!refs) return;
  const span = selectionSpan(edDoc, refs.section, refs.from, refs.to);
  const fragment = span ? extractFragment(edDoc, refs.section, span) : null;
  if (!fragment) return;
  edClipboard = fragment;
  const count = fragment.aligned
    ? fragment.measures.reduce((sum, m) => sum + m.length, 0)
    : fragment.notes.length;
  edSay(t(fragment.aligned ? 'w.ed.copied_measures' : 'w.ed.copied_notes',
    { n: fragment.aligned ? fragment.measures.length : count }));
  edMirrorToSystemClipboard(fragment, edDoc.sections[refs.section]);
}

/** Ctrl+V：整小节片段整小节插入；零碎片段按音符流录到光标处（决议甲）。*where*：右键点中的那一格。 */
async function edPasteClipboard(where = null) {
  if (!edDoc || !edHistory) return;
  if (!edClipboard) { toast(t('w.ed.clipboard_empty')); return; }
  if (!await edConfirmFirstEdit()) return;
  const at = where || edCurrentMeasureRef();
  if (!at) { toast(t('w.ed.paste_no_target')); return; }
  const section = edDoc.sections[at.section];
  if (!section) return;

  if (edClipboard.aligned) {
    const cmds = pasteMeasuresCommands(at.section, at.measure, edClipboard.measures);
    if (!cmds || !edHistory.doGroup(cmds)) return;
    // 粘进来的小节占住了原来的位置，原内容整体后移；光标跟着落到第一个新小节。
    if (edInputMode) { edCursor = { section: at.section, measure: at.measure, index: 0 }; edNormalizeCursor(); }
    edSelection = null;
    await edPushModel(null, 0);
    return;
  }

  // 零碎片段：落点是光标（录入模式）或选中音符（选择模式）所在的那一格。
  const target = where || (edInputMode
    ? (edCursor && noteRef(edCursor.section, edCursor.measure, edCursor.index))
    : edFocusedRef());
  if (!target) { toast(t('w.ed.paste_no_target')); return; }
  const cmds = pasteNotesCommands(edDoc, target, edClipboard.notes);
  if (!cmds) toast(t('w.ed.paste_in_tuplet'));
  if (!cmds || !edHistory.doGroup(cmds)) return;
  if (edInputMode) {
    edCursor = { section: target.section, measure: target.measure, index: target.index + edClipboard.notes.length };
    edNormalizeCursor();
  }
  await edPushModel(edInputMode ? null : target, edSelection ? edSelection.focus : 0);
}

/** 左右方向键移动选择，不改内容；到头了就不动。 */
function edStepSelection(delta, extend) {
  if (!edSelection) return false;
  const next = edSelection.focus + delta;
  if (next < 0 || next >= (edSectionNotes[edSelection.section] || []).length) return false;
  edSetSelection(edSelection.section, next, extend);
  return true;
}

/** Esc：先关浮层，再退出录入模式；清选区由后面那个 Esc 监听器做。 */
function edEscape() {
  if (edKeyPopOpen || edTimePopOpen) edClosePopovers();
  else if (edInputMode) edSetInputMode(false);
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
  'input-mode': () => edSetInputMode(!edInputMode),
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
function edSlotRefAt(el) {
  const g = el.closest('[data-block-start]');
  const staff = el.closest('.graphical-staff');
  if (!g || !staff) return null;
  const section = [...$('ed-gr-container').children].indexOf(staff);
  const start = parseFloat(g.getAttribute('data-block-start'));
  const slot = edSlotsOf(section).find((s) => Math.abs(s.start - start) < 1e-6);
  return slot ? noteRef(section, slot.ref.measure, slot.ref.index) : null;
}

const edCloseMenu = () => $('ed-menu').classList.add('hidden');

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
      key.textContent = row.show;
      item.append(t(label || row.label), key);
      item.disabled = id === 'paste' && !edClipboard;
      item.addEventListener('click', () => { edCloseMenu(); ED_ACTIONS[id]({ at }); });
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
  if (!edEditorVisible() || !edDoc) return;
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
    const at = edInputMode ? edCursor : edFocusedRef();
    if (!box || !at) return;
    const b = box.getBoundingClientRect();
    edOpenMenu(edInputMode ? 'measure' : 'note', { ...at }, b.left, b.bottom + 4);
    return;
  }
  const hit = edNoteAt(e.target);
  const slot = edSlotRefAt(e.target);
  if (edInputMode) {
    // 录入模式下没有「选中的音符」，动手的地方是光标——先把它移到点中的那一格
    if (!slot) return;
    edCursor = { ...slot };
    edNormalizeCursor();
    edRenderCursor();
  } else if (hit) {
    const range = edSelectionRange();
    // 点在选区里：对整个选区操作；点在外面：先选中点到的音
    if (!range || range.section !== hit.section || hit.index < range.from || hit.index > range.to) edSetSelection(hit.section, hit.index, false);
  } else if (!slot) return;
  const note = hit && edSectionNotes[hit.section][hit.index];
  const at = slot || (note && note.ref && noteRef(hit.section, note.ref.measure, note.ref.index));
  if (at) edOpenMenu(hit && !edInputMode ? 'note' : 'measure', at, e.clientX, e.clientY);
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
  if (inControl && target.closest('input, textarea, select, [contenteditable="true"]')) return;
  // 按钮和链接则只让开 Enter / Space 这两个键——浏览器就是靠它们把键盘操作
  // 转成 click 的，一旦这里 preventDefault 掉，按钮看上去就是"按不动"，而且
  // 完全没有反馈（阶段5.5a 把 Enter 绑成"插入小节"时，播放按钮正是这样被按
  // 死的：实测 Enter 的 defaultPrevented=true、click 数 0，而未被绑定的
  // Space 是 defaultPrevented=false、click 数 1）。其余编辑键照常生效，所以
  // 用鼠标点过播放按钮之后仍然可以直接用数字键继续改谱。
  if ((e.key === 'Enter' || e.key === ' ') && inControl && target.closest('button, a[href]')) return;

  const action = matchShortcut(e, edInputMode ? 'input' : 'select');
  // 返回 false 表示这个键此刻无事可做（多半是没有选中音符），交回给浏览器。
  // Ctrl 组合键不论做没做成都要拦下：WebView2 里 Ctrl+= / Ctrl+- 默认缩放**整个页面**。
  if (action && (ED_ACTIONS[action](e) !== false || e.ctrlKey || e.metaKey)) e.preventDefault();
});

function edClearHighlight() {
  for (const r of edRenderers) r.clearHighlight();
  edHighlighted = [];
}

// 播放期间用 rAF 刷新读数：位置直接读 AudioContext 时钟，不自己数拍子，
// 所以即使这个循环被掉帧拖慢，显示的位置也不会漂。
let edTransportRaf = 0;
function edTransportLoop() {
  edSyncTransport();
  edUpdateHighlight();
  edTransportRaf = jianpuPlayer.isPlaying ? requestAnimationFrame(edTransportLoop) : 0;
}
jianpuPlayer.onstate = () => {
  edSyncTransport();
  if (jianpuPlayer.isPlaying && !edTransportRaf) edTransportRaf = requestAnimationFrame(edTransportLoop);
  if (!jianpuPlayer.isPlaying) edClearHighlight();
};

$('ed-gr-play').addEventListener('click', async () => {
  // play() 是 async（要等合成器脚本加载 + AudioContext.resume），所以这里显式
  // 分支 await，而不是调同步的 toggle()——否则加载/恢复失败会变成无人接管的
  // unhandled rejection，用户只看到按钮没反应。
  try {
    if (jianpuPlayer.isPlaying) jianpuPlayer.pause();
    else { edSeekToSelection(); await jianpuPlayer.play(); }
  } catch (e) {
    toast(t('w.ed.play_failed', { e: String(e) }));
  }
});
$('ed-gr-stop').addEventListener('click', () => jianpuPlayer.stop());

// Esc 取消选择——图形区不是输入框，没有别的"退出当前状态"的自然手势。
// 只在图形 tab 可见时接管，免得抢了别处的 Esc。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!edEditorVisible()) return;
  edClearSelection();
});

export function edApplyLoad(r) {
  edLoaded = true;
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
  edLoadGen += 1;
  edDrawnText = null;
  edGraphicalSeq += 1;          // 作废上一个文件那次还在飞的渲染请求
  edGraphicalRendered = false;
  edGraphicalStale = false;
  edRenderers = [];             // 容器即将清空，实例引用一并作废
  edHighlighted = [];
  edSectionNotes = [];
  edSectionIdIndex = [];
  edSectionSlots = [];
  edSelection = null;
  edInputMode = false;          // 换文件不该带着上一份谱子的录入状态
  edCursor = null;
  edLossy = null;               // 新文件重新判定，确认也要重新问一次
  edLossyAcked = false;
  edClosePopovers();
  edCloseMenu();
  edEndLasso();
  jianpuPlayer.load([]);        // 新文件画出来才有得播；解析失败时不能还放着上一份
  edSyncTransport();
  edDoc = null;                 // 换文件：旧模型与它的撤销历史一并作废
  edHistory = null;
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
  if (gen === edLoadGen && $('ed-text').value === text && same) edSetDirty(false);
}

async function edSave() {
  if (!edLoaded) return false;
  const gen = edLoadGen;
  const text = await edSettledText();
  if (gen !== edLoadGen) return false;
  const marks = edHeaderMarks();
  const breaks = await edPageBreaks(text);
  if (gen !== edLoadGen) return false;   // 等待期间换了文件：这份文本不属于现在这个文件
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
  const gen = edLoadGen;
  const text = await edSettledText();
  if (gen !== edLoadGen) return;
  const marks = edHeaderMarks();
  const breaks = await edPageBreaks(text);
  if (gen !== edLoadGen) return;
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
    const gen = edLoadGen;
    const body = await edSettledText();
    if (gen !== edLoadGen) return;
    const data = await api().editor_graphical_data(body, edHeaderMarks());
    if (!data.ok) {
      toast(data.error === 'parse_error' ? t('w.ed.export_as_drawn_unreadable', { line: data.line })
        : t('w.tp.export_failed', { e: data.message || data.error || '' }), { severity: 'error' });
      return;
    }
    // 换拍号处另开的分段是接着奏的，各排各的纸会一段一页；页面视图这时同样不画纸
    if (!canPage(data.renders)) {
      toast(t('w.ed.export_as_drawn_meter'), { severity: 'error' });
      return;
    }
    const jr = await edLoadJianpuRenderLib();
    draft = edOffscreenHost();
    sheets = document.createElement('div');
    sheets.id = 'score-print';
    sheets.append(...printSheets(jr, drawPages(jr, data.renders, draft)));
    if (gen !== edLoadGen) return;   // 等待期间换了文件：别把这份印到那份的名下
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

/** The toast button that does it -- for the file open now: the toast may outlive that file. */
function edDrawnExportAction() {
  const gen = edLoadGen;
  return { label: t('w.ed.export_as_drawn'), onClick: () => { if (gen === edLoadGen) edExportAsDrawn(); } };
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

$('ed-back').addEventListener('click', () => {
  if (edDirty && !confirm(t('w.ed.unsaved_confirm'))) return;
  jianpuPlayer.stop();   // 别让声音跟着用户飘到别的页面去
  showPage('jianpu');
});

// 编辑器输入行为：脏标记 + 行号同步 + Ctrl+S
const edTa = $('ed-text');
edTa.addEventListener('input', () => {
  edSetDirty(true); edUpdateGutter(); edRunLint(); edScheduleGraphicalRender();
});
edTa.addEventListener('scroll', () => { $('ed-gutter').scrollTop = edTa.scrollTop; edSyncHighlightScroll(); });
for (const ev of ['keyup', 'click']) edTa.addEventListener(ev, edUpdateGutter);
edTa.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    edSave();
  }
});

// 符号参考面板（键复用 gui/strings 的 jianpu_editor.symbol_*）
$('ed-symbols').addEventListener('click', () => {
  const panel = $('ed-symbols-panel');
  // 符号参考在文本底栏里：底栏收着时点它，意思是「给我看参考」，展开并确保显示，
  // 而不是照常切换——那样面板原本开着的话，展开的同时反倒把它关了。
  const wasCollapsed = $('ed-textbar').classList.contains('collapsed');
  edSetTextBar(true);
  if (panel.childElementCount === 0) {
    const SECTIONS = [
      ['jianpu_editor.symbol_section_notes',
        ['notes', 'rest', 'accidental', 'high_octave', 'low_octave'].map((k) => [`jianpu_editor.symbol_${k}_row`, `jianpu_editor.symbol_${k}_desc`])],
      ['jianpu_editor.symbol_section_duration',
        [1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`jianpu_editor.symbol_duration_row_${i}`, `jianpu_editor.symbol_duration_desc_${i}`])],
      ['jianpu_editor.symbol_section_structure',
        [1, 2, 3, 4, 5].map((i) => [`jianpu_editor.symbol_structure_row_${i}`, `jianpu_editor.symbol_structure_desc_${i}`])],
      ['jianpu_editor.symbol_section_polyphony',
        [1, 2, 3].map((i) => [`jianpu_editor.symbol_polyphony_row_${i}`, `jianpu_editor.symbol_polyphony_desc_${i}`])],
    ];
    for (const [secKey, rows] of SECTIONS) {
      const h = document.createElement('h4');
      h.textContent = t(secKey);
      panel.appendChild(h);
      for (const [rowKey, descKey] of rows) {
        const div = document.createElement('div');
        div.className = 'sym';
        const code = document.createElement('code');
        code.textContent = t(rowKey);
        const span = document.createElement('span');
        span.textContent = t(descKey);
        div.append(code, span);
        panel.appendChild(div);
      }
    }
  }
  if (wasCollapsed) panel.classList.remove('hidden');
  else panel.classList.toggle('hidden');
  $('ed-symbols').setAttribute('aria-pressed', String(!panel.classList.contains('hidden')));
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
