// scorepage.js — how a score is laid out on A4 pages, as LilyPond's PDF is.
//
// Shared by the editor (page view, line breaks, export) and by the batch
// conversion's fallback: core/render/drawn_pdf.py puts this file, as it is,
// into the page it has headless Edge print. So: no imports, and nothing that
// touches the editor's own page.

// 阶段 V4a：PDF 用的那几款字体（app.css 的 @font-face）；中文歌词落到后面的字体上
export const SCORE_FONTS = {
  digitFontFamily: '"Jianpu Digits", sans-serif',
  textFontFamily: '"Jianpu Text", "Noto Sans SC", "Microsoft YaHei", sans-serif',
  timeFontFamily: '"Jianpu Time"',
};

export const NOTE_HEIGHT = 24;                            // 100% 时的基准字号
const STAFF_SPACE_MM = 5 * 25.4 / 72.27;                  // LilyPond 的谱线间距（5 pt）
export const PAGE_STAFF_LENGTH = 190 / STAFF_SPACE_MM;    // 190 mm：A4 减去左右各 10 mm
export const FIRST_INDENT = 15 / STAFF_SPACE_MM;          // LilyPond 默认的首行缩进 15 mm（阶段 V4c）

/**
 * Resolves once the score's fonts are in, or have failed to load: the layout measures text, and what is
 * measured in a stand-in font is laid out wrong. To be awaited before every drawing: a change of the
 * style sheets makes the browser drop fonts back to not loaded.
 */
export function loadScoreFonts() {
  return Promise.allSettled(['400 24px "Jianpu Digits"', '400 24px "Jianpu Text"', '700 24px "Jianpu Text"',
    'italic 700 24px "Jianpu Text"', '400 24px "Jianpu Time"']
    .map((font) => document.fonts.load(font).catch((e) => console.warn('score font', font, e))));
}

/** Whether *renders* can be laid out on pages: not when a section goes on where the one before ended (a time signature change). */
export function canPage(renders) {
  return renders.slice(1).every((r) => r.opensPart !== false);
}

/** Draws *renders* (see canPage) on A4 pages into *host*, which must take part in the layout. */
export function drawPages(jr, renders, host) {
  const together = renders.length > 1;
  const parts = renders.map((render) => {
    const staff = document.createElement('div');
    host.appendChild(staff);
    return new jr.JianpuSVGRender(render, {
      ...SCORE_FONTS, firstIndent: FIRST_INDENT, noteHeight: NOTE_HEIGHT, staffLength: PAGE_STAFF_LENGTH, paper: true, layoutLater: together,
    }, staff);
  });
  return { parts, aligned: together && jr.JianpuSVGRender.alignSystem(parts) };
}

/** What drawPages() drew, as one drawing per sheet of paper. Parts that make no system have sheets of their own. */
export function printSheets(jr, { parts, aligned }) {
  return (aligned ? [parts] : parts.map((p) => [p])).flatMap((group) => jr.JianpuSVGRender.printPages(group));
}
