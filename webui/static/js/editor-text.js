// webui/static/js/editor-text.js — 文本底栏：语法高亮、实时校验、行号、符号参考。
'use strict';

import { $, t, toast } from './core.js';
import { lintJianpuText, isHeaderLine } from './jianpu-lint.js';
import { edSave } from './editor.js';
import { edSetTextBar } from './editor-panels.js';
import { edScheduleGraphicalRender } from './editor-score.js';

export let edDirty = false;

// ── 语法高亮 + 实时校验（阶段1，见修复计划2与简谱编辑器规划.md B5/B6） ──────────
// .ed-text 本身文字透明，可见的彩色文字来自 .ed-highlight 的镜像内容（见 app.css
// 的说明注释）；两者绝对定位重叠，靠 edSyncHighlightScroll() 同步滚动位置。
const CLASS_FOR_SEVERITY = { error: 'tok-err', warning: 'measure-warn', info: 'tok-info' };
export let edDiagnostics = [];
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

export function edJumpTo(start, end) {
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
export const ERROR_TOASTS = {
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

export function edRunLint() {
  const { html, diagnostics } = edBuildHighlightHtml($('ed-text').value);
  $('ed-highlight').innerHTML = html;
  edSyncHighlightScroll();
  edDiagnostics = diagnostics;
  clearTimeout(edToastTimer);
  edToastTimer = setTimeout(() => edShowLintToasts(diagnostics), 300);
}

export function edSetDirty(v) {
  edDirty = v;
  $('ed-dirty').classList.toggle('hidden', !v);
}

export function edUpdateGutter() {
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
