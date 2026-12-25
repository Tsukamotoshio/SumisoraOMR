// webui/static/js/editor-score.js — 谱面：绘制、缩放、页面视图、滚动定位与跳转小节。
'use strict';

import { $, api, t } from './core.js';
import { jianpuPlayer } from './jianpu-play.js';
import { barNumber, measureOfBar } from './jianpu-status.js';
import { headerRepeats } from './jianpu-repeats.js';
import {
  SCORE_FONTS, NOTE_HEIGHT, PAGE_STAFF_LENGTH, FIRST_INDENT, loadScoreFonts, canPage, drawPages,
} from './scorepage.js';
import { EditHistory } from './jianpu-edit.js';
import { ed } from './editor-state.js';
import { edLoaded } from './editor.js';
import { edEditorVisible } from './editor-panels.js';
import { edSyncTransport } from './editor-playback.js';
import { edBars, edSay } from './editor-status.js';
import { SVGNS, edSelectionMark, edRenderSelection, edEndLasso } from './editor-select.js';
import { edSlotsOf, edRenderCursor, edNormalizeCursor } from './editor-input.js';
import { edSyncHeaderForm } from './editor-header.js';
import { edCloseMenu } from './editor-keys.js';

// ── 图形化渲染（阶段3.2 只读渲染 + 阶段3.5 多声部 + 阶段3.6 实时更新）────────
// fork 自 flufy3d/JianpuRender（webui/static/vendor/jianpu-render/，见修复计划2
// 与简谱编辑器规划.md B9.3.1/B6 阶段3.2），构建产物 window.jr 走全局脚本注入，
// 与 tinysynth（midi.js）同一套懒加载手法。
let _jianpuRenderLibPromise = null;
export async function edLoadJianpuRenderLib() {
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
export let edRenders = null;   // 最近一次画上去的投影（缩放拿它重画，不再过一趟桥）

/**
 * 把一组 renders 画到容器里。两条路都走它：文本改动后的重新解析（阶段3.6），
 * 以及图形编辑后由模型直接算出的新投影（阶段5.3b）。两者共用同一段绘制代码，
 * 才不会出现"从文本来的画法"和"从模型来的画法"两套逐渐走样的实现。
 */
export async function edDrawRenders(renders, { reload = true } = {}) {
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
  ed.renderers = renders.map((render, i) => {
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
  edAligned = together && jr.JianpuSVGRender.alignSystem(ed.renderers);
  if (edAligned) container.classList.add('ed-system');
  edFitPage();
  [container.scrollTop, stage.scrollTop] = scrollTops;
  edRestoreScrollAnchor(anchor);   // 重排以后像素位置对不上同一段音乐，再按块对一次
  ed.highlighted = [];   // 实例全换了，上一轮记的"已高亮音符"作废
  // 阶段5.2：建 data-id → 该分段音符下标 的索引，供点击命中测试反查。
  // id 一律用 fork 自己的 noteElementId() 现算，不在这边另写一份同样的公式——
  // 那样两处一旦漂移（比如哪天量化精度改了），命中测试会静默失灵。
  ed.sectionNotes = renders.map((render) => render.notes || []);
  // 阶段5.4：槽位（含休止符与延音横线）是录入光标的落点，音符投影里没有它们。
  ed.sectionSlots = renders.map((render) => render.slots || []);
  ed.sectionIdIndex = ed.sectionNotes.map((notes) => {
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
  const width = Math.max(...ed.renderers.map((r) => r.layoutWidth));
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
export async function edPageBreaks(text) {
  const none = { lines: null, pages: null };
  let host = null;
  try {
    let renders = ed.drawnText === text ? edRenders : null;
    if (!renders) {
      const r = await api().editor_graphical_data(text, edHeaderMarks());
      if (!r.ok) return none;
      renders = r.renders;
    }
    if (!canPage(renders)) return none;
    if (renders === edRenders && edPageView && edEditorVisible()) return edCommonBreaks(ed.renderers, edAligned);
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
export function edOffscreenHost() {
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
  if (width && ed.graphicalStale && edEditorVisible()) { edRenderGraphical(); return; }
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
export function edSyncZoomUI() {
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
export async function edApplyZoom(zoom) {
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
export function edZoomStep(dir) {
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
export function edReveal(el, { lead = 'nearest' } = {}) {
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
export function edMeasureSpan(section, measure) {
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
  if (!ed.doc || !ed.doc.sections || !ed.doc.sections.length) return null;
  const count = Math.max(...ed.doc.sections.map((sec) => sec.measures.length));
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
export let edGraphicalTimer = null;

/** The repeat marks that go into the file's header: not in the text, so sent along with it. Null: as the file has them. */
export const edHeaderMarks = () => (ed.doc ? headerRepeats(ed.doc) : null);

export function edScheduleGraphicalRender() {
  if (!edLoaded) return;
  if (!edEditorVisible()) {
    ed.graphicalStale = true;  // 当前看不见，不浪费一次桥调用；露面时再补
    return;
  }
  clearTimeout(edGraphicalTimer);
  edGraphicalTimer = setTimeout(() => edRenderGraphical({ quiet: true }), ED_GRAPHICAL_DEBOUNCE_MS);
}

// quiet=true 用于实时重绘：不闪"加载中"占位符、不因为中途的临时语法错误就把已经
// 画好的谱面清空——打字打到一半（比如刚敲下 "q" 还没敲数字）文本必然短暂非法，
// 这时把整张谱擦掉换成红字是最难受的交互。保留上一版可见内容，让阶段1 的实时校验
// 层（波浪线 + toast）去负责告诉用户哪里有错，各司其职。
export async function edRenderGraphical({ quiet = false } = {}) {
  if (!edLoaded) return;
  const ph = $('ed-gr-ph');
  const seq = ++ed.graphicalSeq;
  ed.graphicalStale = false;
  if (!quiet || !ed.graphicalRendered) {
    ph.parentElement.classList.remove('hidden');
    ph.textContent = t('w.ed.graphical_placeholder');
  }
  const text = $('ed-text').value;
  const r = await api().editor_graphical_data(text, edHeaderMarks());
  if (seq !== ed.graphicalSeq) return;  // 已有更新的一次渲染在路上，丢弃本次结果
  edParseProblem = r.ok ? '' : (r.message || r.error || '');
  if (!r.ok) {
    if (quiet && ed.graphicalRendered) return;  // 实时重绘遇到临时错误：保留旧画面
    ed.graphicalRendered = false;
    ph.parentElement.classList.remove('hidden');
    ph.textContent = r.error === 'parse_error'
      ? t('w.ed.graphical_parse_error', { line: r.line, message: r.message || '' })
      : t('w.ed.graphical_failed', { e: r.error || '' });
    return;
  }
  try {
    if (seq !== ed.graphicalSeq) return;
    await edDrawRenders(r.renders);
    ed.drawnText = text;
    // 阶段5.3a：常驻模型。文本侧发生改动 → 整份模型换新（文本是这一次编辑的
    // 源头）；图形侧编辑则反过来由模型生成文本。任一时刻只有一个方向在动，
    // 这样就不存在"两份表示互相同步"那种永远修不完的 bug（B4 第1条）。
    ed.doc = r.doc || null;
    ed.history = ed.doc ? new EditHistory(ed.doc, edSelectionMark) : null;
    edSyncHeaderForm();
    ed.lossy = r.lossy || null;      // 本文件写回时会丢什么（Python 侧实测得出）
    // 文本重解析后音符下标可能已不指向原来那个音符，选中态作废。
    ed.selection = null;
    if (ed.inputMode) { edNormalizeCursor(); edRenderCursor(); }   // 光标所在的小节可能已在文本里删掉
    edRenderSelection();
    ed.graphicalRendered = true;
    ph.parentElement.classList.add('hidden');
  } catch (e) {
    ed.graphicalRendered = false;
    ph.parentElement.classList.remove('hidden');
    ph.textContent = t('w.ed.graphical_failed', { e: String(e) });
  }
}

export let edParseProblem = '';   // 文本最近一次解析失败的原因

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

export function edCaretGeometry(staff, atStart) {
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
