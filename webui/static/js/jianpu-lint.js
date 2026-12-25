// webui/static/js/jianpu-lint.js — pure jianpu-ly body-text linter (Stage 1,
// 修复计划2与简谱编辑器规划.md B5 校验层 / B6 阶段1).
//
// Input is exactly what the editor textarea holds: the .jianpu.txt BODY only
// (webui/editor.py:_split_header already strips the leading `#` comment
// header server-side before it ever reaches the front-end — see that
// function's docstring). Grammar reference: docs/jianpu-ly-syntax.md (P0-2),
// the shared source of truth for this linter, the future editor parser, and
// Architecture.md §5.17.
//
// No DOM access anywhere in this file — kept a pure function (text in,
// diagnostics out) so it is unit-testable under plain Node (see
// jianpu-lint.test.js) and reusable by a future incremental/AST parser
// without dragging along editor-specific rendering concerns.
'use strict';

import { tupletFit } from './jianpu-tuplets.js';

// 64th-note units per duration prefix, undotted — docs §1.5/Appendix A.
const PREFIX_UNITS = { '': 16, q: 8, s: 4, d: 2 };

// 弱起码 → 64 分音符单位（docs §1.4 表；对齐 primitives.py:_QL_TO_ANACRUSIS_CODE）
const ANACRUSIS_UNITS = {
  '16': 4, '16.': 6, '8': 8, '8.': 12, '4': 16, '4.': 24,
  '2': 32, '2.': 48, '1': 64, '1.': 96,
};

const NOTE_RE = /^([qsd]?)([#b]?)([0-7])('+|,+)?(\.?)$/;
const DASH_RE = /^([qsd]?)(-)(\.?)$/;
const TIMESIG_RE = /^(\d+)\/(\d+)(?:,(\S+))?$/;
const HEADER_LINE_RE = /^(title=.*|composer=.*|1=\S+|6=\S+|4=\d+)$/;

// LilyPond 的全部 22 个绝对力度记号——打包的 LilyPond 2.24.4 里
// ly/dynamic-scripts-init.ly 定义的 AbsoluteDynamicEvent，一个不多一个不少。
// 必须与 core/notation/jianpu/primitives.py 的 DYNAMIC_MARKS 逐字一致：
// tests/test_jianpu_dynamics.py 会把这里的清单读出来和 Python 那份对比。
//
// 这份清单以前是手写的 10 个（p pp ppp mp mf f ff fff sf sfz），另外 12 个合法记号
// 落进最后的 bad-token 分支被标成红色错误；6.1a 解析器开始接受全部 22 个之后，
// 同一个 \fp 就变成了"文本页标红、图形页正常打开、PDF 正常渲染"。
// 区分大小写：\PP 在 LilyPond 里是错误，这里也不认。
const DYNAMIC_MARKS = new Set([
  'ppppp', 'pppp', 'ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'ffff', 'fffff',
  'fp', 'sf', 'sfp', 'sff', 'sfz', 'fz', 'sp', 'spp', 'rfz', 'n',
]);

// 音符上方的记号（7.3），从数字往上的顺序；与 primitives.py 的 ARTICULATIONS 一致，
// tests/test_jianpu_articulations.py 对比两份。没有 \staccato：它在简谱上与高音点印得一样。
const ARTICULATIONS = ['tenuto', 'staccatissimo', 'accent', 'trill', 'fermata'];

function isDynamicWord(word) {
  return word.length > 1 && word[0] === '\\' && DYNAMIC_MARKS.has(word.slice(1));
}

// 渐强 \<、渐弱 \>、结束 \!——LilyPond 里是跨音符的起止事件，不在力度记号表里。
function isHairpinWord(word) {
  return word === '\\<' || word === '\\>' || word === '\\!';
}

// 🟡 docs §2 — jianpu-ly 支持、管线未产出：整词即可识别的部分，归 info 级。
// 力度记号不在这张表里：它合不合法还取决于写在哪，由主循环里的力度分支单独判断。
const UNPRODUCED_WORD_RE = [
  /^~$/,
  /^(Fine|DC|DS|Segno|ToCoda)$/,
  /^R\*\d+$/,
  /^\d+\/{3,}$/,
  /^letter[A-Za-z0-9]+$/,
  /^instrument=.*$/,
  /^,[0-7#b',]+$/,
  /^(KeepLength|angka|OnePage|NoBarNums|NoIndent|RaggedLast|NextScore|Unicode|PartMidi|WithStaff|SeparateTimesig)$/,
];
// 反复：`R{` 反复两遍、`R3{` 反复 3 遍，`A{ 一房 | 二房 }` 是跳跃房。与 parser.py 的
// _REPEAT_OPEN_RE 一致。括号里就是普通小节，照常逐词检查（阶段 6.2b-2）。
const REPEAT_OPEN_RE = /^R([1-9][0-9]*)?\{$/;
// 连音 `3[ q1 q1 q1 ]`（7.1），与 parser.py 的 _TUPLET_OPEN_RE 一致
const TUPLET_OPEN_RE = /^([2-9]|[1-9][0-9]+)\[$/;
// 需要“开括号词…闭括号词”整段透传的 🟡 语法（前/后倚音）。
const BRACKET_ANY_RE = /[[{]/;                      // 词内含 [ 或 {
const BRACKET_CLOSE_RE = /[\]}]/;                   // 词内含 ] 或 }（自闭合词，如 g[#45]）
const BRACKET_OPEN_SUFFIX_RE = /[[{]$/;             // 词尾是 [ 或 { （如 g[）
const BRACKET_CLOSE_SUFFIX_RE = /[\]}]$/;           // 词尾是 ] 或 }（如 ]g、}）

// ⚪ docs §3 — 明确排除，必须报错（不得静默透传）。
const EXCLUDED_WORD_RE = [/^LP:$/, /^:LP$/, /^chords=.*$/, /^frets=.*$/, /^ChordsRoman$/];

// 三个三分之一拍要正好加成整拍，否则浮点误差会被当成欠拍或越线。
const snap = (units) => (Math.abs(units - Math.round(units)) < 1e-6 ? Math.round(units) : units);

function isHeaderLine(word) {
  return HEADER_LINE_RE.test(word) || TIMESIG_RE.test(word);
}

function isUnproducedWord(word) {
  return UNPRODUCED_WORD_RE.some((re) => re.test(word));
}

function isExcludedWord(word) {
  return EXCLUDED_WORD_RE.some((re) => re.test(word));
}

// title=/composer= 的值允许含空格（如 "title=Scarborough Fair-Flauta"），
// 必须整行当一个 token，不能按空白继续拆分。
const WHOLE_LINE_VALUE_RE = /^(title=|composer=)/;

/** Split *text* into words with absolute offset + 1-based line/col, honouring
 * `%` full-line comments (docs: "jianpu-ly.py 将这些行视为注释并忽略"),
 * `L:`/`H:` lyric lines (rest of line is opaque syllable text, not tokens),
 * and `title=`/`composer=` (value may itself contain spaces — whole line is
 * one token, not whitespace-split). */
function tokenize(text) {
  const words = [];
  const lines = text.split('\n');
  let offset = 0;
  for (let li = 0; li < lines.length; li++) {
    // 保留原始行长度（含末尾 \r，若有）用于 offset 累加，避免 CRLF 文件里
    // 后续所有行的绝对偏移量漂移；仅在做词法匹配时用去掉 \r 的副本。
    const rawLine = lines[li];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineNo = li + 1;
    const trimmedStart = line.match(/^\s*/)[0].length;
    const trimmed = line.slice(trimmedStart);
    const firstWordMatch = trimmed.match(/^\S+/);
    const firstWord = firstWordMatch ? firstWordMatch[0] : '';
    if (firstWord.startsWith('%')) {
      // 整行注释 — 跳过（不产生 word）。
      offset += rawLine.length + 1;
      continue;
    }
    if (WHOLE_LINE_VALUE_RE.test(trimmed) && trimmed) {
      words.push({
        text: trimmed, offset: offset + trimmedStart, line: lineNo,
        col: trimmedStart + 1, endCol: trimmedStart + 1 + trimmed.length,
      });
      offset += rawLine.length + 1;
      continue;
    }
    const isLyricLine = firstWord === 'L:' || firstWord === 'H:';
    const re = /\S+/g;
    let m;
    let seenFirst = false;
    while ((m = re.exec(line))) {
      const w = m[0];
      const col = m.index + 1;
      if (isLyricLine && seenFirst) {
        // L:/H: 行首词之后整行视为歌词音节文本，不逐词校验。
        break;
      }
      words.push({ text: w, offset: offset + m.index, line: lineNo, col, endCol: col + w.length });
      seenFirst = true;
    }
    if (isLyricLine && words.length) {
      // 记录一个跨越整行剩余部分的 info 段（供调用方按需展示，主循环里处理）。
      words[words.length - 1].lyricLineRestEnd = offset + line.length;
    }
    offset += line.length + 1;
  }
  return words;
}

/**
 * Lint jianpu-ly body text. Returns `{ diagnostics }`; each diagnostic is
 * `{ severity: 'error'|'warning'|'info', code, start, end, line, col,
 *   messageKey, params }` — `messageKey`/`params` are resolved to human text
 * by the caller via webui/i18n.py's `t()`, keeping this module i18n-agnostic.
 */
function lintJianpuText(text) {
  const diagnostics = [];
  if (!text) return { diagnostics };

  const words = tokenize(text);
  let timesigUnits = 64;          // 默认 4/4（docs Appendix A：4/4 = 64 单位）
  let pendingAnacrusisUnits = null; // 仅对紧随其后的下一小节生效
  let measureUnits = 0;
  let measureHasNote = false;
  let measureStartWord = null;
  let bracketDepth = 0;
  let bracketStartWord = null;
  let slur = null;                  // 还没收尾的圆滑线的 `(`
  let tuplet = null;                // 正写着的连音 { word, scale }
  // jianpu-ly 怎么数小节（L1）：它按拍号累加时值，**不看文本里的 `|`**（`|` 只原样交给
  // LilyPond 当小节检查，位置不对 LilyPond 也只是警告）。累加时某个音越过了它数出的小节线，
  // jianpu-ly 直接报 "barcheck fail: note crosses barline" 并退出——整个文件导不出 PDF。
  // 超拍/欠拍但恰好没有音越线的小节它照样放行（PDF 的小节线会落在它数出的位置）。
  // 弱起：从「整小节长 − 弱起长」开始数（jianpu-ly 的 setAnac）。null = 数不清了
  // （遇到倚音这类括号段——它们在这里被整段跳过），这一分段余下的不再判断，免得误报。
  let barPos = 0;
  // 反复括号（6.2b-2），照 jianpu-ly 的 repeatStack：barPos 是开括号时的小节内位置，extra 是
  // 括号里的内容除第一遍外还要再走几遍（`R{` 不计，`R3{` 是 2）。
  // from 是跳跃房唱完要跳回去的位置（反复本体的开头），只有 `A{` 有。
  let blocks = [];            // { house, barPos, extra, from, word }
  let closedRepeat = null;    // 本分段最近收尾的反复本体——`A{` 前面没有它，jianpu-ly 会崩溃
  let atBlockEdge = false;    // 本小节从反复括号边上开始（而不是从 `|` 或开头）……
  let blockPos = null;        // ……以及那时的小节内位置；null = 数不清了
  let startBarPos = 0;        // 本分段开头的小节内位置（弱起时不为 0），结尾要回到它
  let shortAtBrace = null;    // 刚被括号截断、欠拍的那一段的警告，先扣着（见 flushMeasure）

  // 力度与渐强渐弱，规则与 core/notation/jianpu/parser.py 相同，每一条都是把写法
  // 拿真实 jianpu-ly + LilyPond 渲染、逐像素对比得出的，不是看警告文字推断的：
  // 记号挂在前一个音符上；小节里前面没有音符时（小节开头、全曲开头）它挂到**下一个**
  // 音符上，跨小节线也一样——渲染与写在那个音符后面完全相同。LilyPond 对这种写法
  // 会报"缺少附属对象"，但并没有丢任何东西（早先一版正是被这条警告误导，把它当成
  // 丢弃来报错）。真正丢掉的只有：分段/全曲末尾后面再没有音符的记号、同一个音上
  // 后写的那个同类记号、以及没收尾的渐强渐弱（连同它起点那个音上的力度记号）。
  let noteMarks = null;       // 最近一个音符已挂的记号 { dynamic, start, end, index }
  let noteCount = 0;          // 已出现的音符个数（含休止、延音线），用来给渐强起点排先后
  let waitingMarks = [];      // 前面没有音符、正等着下一个音符的记号
  let openHairpin = null;     // 尚未收尾的渐强/渐弱 { word, index }

  function pushAt(w, severity, code, messageKey, params) {
    diagnostics.push({
      severity, code,
      start: w.offset, end: w.offset + w.text.length, line: w.line, col: w.col,
      messageKey, params: params || {},
    });
  }

  // 把记号挂到 marks 代表的那个音符上。归 warning 而不是 error：B5 不阻断原则只让
  // **非法 token** 在导出时硬拦截，这里的记号本身合法、导出也照常成功，性质和
  // "小节拍数不符"一样。
  function attachMark(w, marks) {
    const word = w.text;
    if (word === '\\!') {
      // 重复的 \! 实测不改变任何渲染，所以措辞只说"没有作用"，不说"会丢"。
      if (marks.end) { pushAt(w, 'warning', 'hairpin-end-twice', 'w.ed.lint.hairpin_end_twice_at', { token: word }); return; }
      marks.end = true;
      // \! 只收尾更早的音符上开始的渐强：同一个音上既开始又 \!，实测照样"缺少结尾"。
      if (openHairpin && openHairpin.index < marks.index) openHairpin = null;
    } else if (word === '\\<' || word === '\\>') {
      // 两个开头：渲染与只写第一个完全相同，后写的那个被丢掉。
      if (marks.start) { pushAt(w, 'warning', 'hairpin-twice', 'w.ed.lint.hairpin_twice_at', { token: word }); return; }
      marks.start = true;
      openHairpin = { word: w, index: marks.index };   // 更早开始的那个就此收尾（换方向合法）
    } else {
      // 两个力度：渲染与只写第一个完全相同，后写的那个被丢掉。
      if (marks.dynamic) { pushAt(w, 'warning', 'dynamic-twice', 'w.ed.lint.dynamic_twice_at', { token: word }); return; }
      marks.dynamic = true;
      // 后面音符上的力度记号同样能给渐强收尾（实测跨小节线也行）。
      if (openHairpin && openHairpin.index < marks.index) openHairpin = null;
    }
    pushAt(w, 'info', 'unproduced-syntax', 'w.ed.lint.unproduced');
  }

  // 一个分段（或全文）结束：还在等音符的记号已经没有音符可挂——这是真的会丢的
  // 情况（实测渲染与不写它相同，LilyPond 还报程序错误）；没收尾的渐强也到此为止。
  function endOfPart() {
    endTuplet();
    for (const w of waitingMarks) {
      pushAt(w, 'warning', 'mark-no-note', 'w.ed.lint.mark_no_note_at', { token: w.text });
    }
    waitingMarks = [];
    if (openHairpin) {
      pushAt(openHairpin.word, 'warning', 'hairpin-unterminated', 'w.ed.lint.hairpin_unterminated_at',
        { token: openHairpin.word.text });
      openHairpin = null;
    }
  }

  const beats = (units) => String(Math.round(units / 16 * 1000) / 1000);

  // atBrace：这一小节是被反复括号截断的，不是被 `|` 结束的。反复可以在小节中间开始或结束
  // （`R{ 1 1 1 } A{ 2 | 3 }`：两个房子各自把同一小节补满），所以括号后接着数剩下的拍数，
  // 被括号截断又欠拍的一段先不报，记在 shortAtBrace 里：后面接着有音时，下一段的拍数会
  // 对不上；不会再补的地方（`|`、换拍号、房子唱完跳回去、分段结束）由 reportShort 按位置判断。
  // 位置数不清的（前面有倚音括号段等）那一段不知道该有几拍，不查。
  function flushMeasure(endWord, atBrace = false) {
    const unknownStart = atBlockEdge && blockPos === null;
    const startPos = atBlockEdge && blockPos !== null ? blockPos : 0;
    atBlockEdge = false;
    blockPos = null;
    if (measureStartWord === null) return;
    if (measureHasNote) {
      shortAtBrace = null;
      const expected = pendingAnacrusisUnits !== null ? pendingAnacrusisUnits : timesigUnits - startPos;
      if (measureUnits !== expected && !unknownStart) {
        const diagnostic = {
          severity: 'warning',
          code: 'measure-mismatch',
          start: measureStartWord.offset,
          end: endWord.offset + endWord.text.length,
          line: measureStartWord.line,
          col: measureStartWord.col,
          messageKey: 'w.ed.lint.measure_mismatch',
          params: { got: beats(measureUnits), expected: beats(expected) },
        };
        if (atBrace && measureUnits < expected) shortAtBrace = diagnostic;
        else diagnostics.push(diagnostic);
      }
    }
    pendingAnacrusisUnits = null;
    measureUnits = 0;
    measureHasNote = false;
    measureStartWord = null;
  }

  function repeatError(w) {
    pushAt(w, 'error', 'repeat-unpaired', 'w.ed.lint.repeat_unpaired_at', { token: w.text });
  }

  // 连音没有收尾就到了分段结尾、表头，或又开了一个：jianpu-ly 或 LilyPond 会失败。
  // 跨过 `|` 不算：两者都照常收（parser.py 不收，因为模型按小节存）。
  function endTuplet() {
    if (tuplet) pushAt(tuplet.word, 'error', 'tuplet-unpaired', 'w.ed.lint.tuplet_unpaired_at', { token: tuplet.word.text });
    tuplet = null;
  }

  // 没配对的圆滑线括号 LilyPond 悄悄丢掉；导出照常，所以是警告。
  function slurWarning(w) {
    pushAt(w, 'warning', 'slur-unpaired', 'w.ed.lint.slur_unpaired_at', { token: w.text });
  }

  // 音乐从这里跳回（或结束）时小节内位置应当是 target；不是，就是刚才那一段欠了拍。
  function reportShort(target) {
    if (shortAtBrace && barPos !== null && target !== null && barPos !== target) diagnostics.push(shortAtBrace);
    shortAtBrace = null;
  }

  // 分段结束。反复段一直开到末尾：jianpu-ly 报 "Unterminated repeat" 并退出；最后一小节
  // 没补满（弱起的拍数算在内）：它报 "Incomplete bar" 并退出。
  function closeRepeats() {
    if (!blocks.length) reportShort(startBarPos);
    shortAtBrace = null;
    if (slur) slurWarning(slur);
    slur = null;
    for (const block of blocks) repeatError(block.word);
    blocks = [];
    closedRepeat = null;
    atBlockEdge = false;
    blockPos = null;
  }

  /** `R{`、`A{`、`}`，以及 `A{ }` 里分隔两个房子的 `|`。返回 false 表示不是反复记号。 */
  function repeatWord(w) {
    const word = w.text;
    const top = blocks[blocks.length - 1];
    const open = REPEAT_OPEN_RE.exec(word);
    if (word === '|') {
      if (!top || !top.house) return false;
      flushMeasure(w, true);
      reportShort(top.from);
      barPos = top.barPos;         // 每个房子都从反复本体结束的地方接着数
    } else if (open || word === 'A{') {
      if (!open && !closedRepeat) { repeatError(w); barPos = null; } else {
        pushAt(w, 'info', 'unproduced-syntax', 'w.ed.lint.unproduced');
      }
      flushMeasure(w, true);
      const extra = open && open[1] ? Number(open[1]) - 1 : 0;
      // `R3{` 的位置已按遍数累加，不是跳回去时的位置，房子的拍数就不拿它比了
      const from = !open && closedRepeat && !closedRepeat.extra ? closedRepeat.barPos : null;
      blocks.push({ house: !open, barPos, extra, from, word: w });
    } else if (word === '}') {
      flushMeasure(w, true);
      if (!top) { repeatError(w); barPos = null; } else {
        blocks.pop();
        pushAt(w, 'info', 'unproduced-syntax', 'w.ed.lint.unproduced');
        if (!top.house) {
          closedRepeat = top;
          if (barPos !== null && top.barPos !== null) {
            const length = (barPos - top.barPos + timesigUnits) % timesigUnits;
            barPos = (barPos + length * top.extra) % timesigUnits;
          } else barPos = null;
        }
      }
    } else return false;
    atBlockEdge = true;
    blockPos = barPos;
    measureStartWord = null;       // 下一小节从括号后的第一个内容词算起
    return true;
  }

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const word = w.text;

    if (bracketDepth > 0) {
      barPos = null;
      if (BRACKET_CLOSE_SUFFIX_RE.test(word)) {
        bracketDepth--;
        if (bracketDepth === 0 && bracketStartWord) {
          diagnostics.push({
            severity: 'info',
            code: 'unproduced-syntax',
            start: bracketStartWord.offset,
            end: w.offset + w.text.length,
            line: bracketStartWord.line,
            col: bracketStartWord.col,
            messageKey: 'w.ed.lint.unproduced',
            params: {},
          });
          bracketStartWord = null;
        }
      }
      continue;
    }

    if (repeatWord(w)) continue;
    if (word === '|') {
      flushMeasure(w);
      reportShort(0);       // `}` 后面紧跟着 `|`：小节到此为止，欠的拍补不上了
      measureStartWord = words[i + 1] || null;
      continue;
    }
    if (word === 'NextPart') {
      flushMeasure(w);
      endOfPart();
      closeRepeats();
      timesigUnits = 64;
      pendingAnacrusisUnits = null;
      barPos = 0;
      startBarPos = 0;
      measureStartWord = words[i + 1] || null;
      continue;
    }
    if (word === 'L:' || word === 'H:') {
      diagnostics.push({
        severity: 'info', code: 'unproduced-syntax',
        start: w.offset, end: w.lyricLineRestEnd || (w.offset + w.text.length),
        line: w.line, col: w.col,
        messageKey: 'w.ed.lint.unproduced', params: {},
      });
      continue;
    }
    if (isHeaderLine(word)) {
      const tm = TIMESIG_RE.exec(word);
      if (tm) {
        endOfPart();   // 拍号行开启新分段，同 parser.py（开头或紧跟 NextPart 时是空操作）
        reportShort(0);
        atBlockEdge = false;     // 新拍号从小节开头数起，与前面括号截在哪里无关
        blockPos = null;
        timesigUnits = 64 * Number(tm[1]) / Number(tm[2]);
        pendingAnacrusisUnits = tm[3] ? (ANACRUSIS_UNITS[tm[3]] ?? null) : null;
        barPos = pendingAnacrusisUnits !== null ? timesigUnits - pendingAnacrusisUnits : 0;
        startBarPos = barPos;
      }
      continue;
    }
    // 到这里才是真正的“小节内容”词（音符/延音/未知 token/🟡🔴 语法），measureStartWord
    // 只应锚定在这类词上——放在更前面会把表头/NextPart/歌词行也算进小节范围
    // （曾是真实 bug：4/4 表头行被连带标成 measure-warn 背景）。
    if (measureStartWord === null) measureStartWord = w;
    if (isExcludedWord(word)) {
      barPos = null;   // 时值未知：这一分段余下的越线不再判断（同括号段）
      diagnostics.push({
        severity: 'error', code: 'excluded-token',
        start: w.offset, end: w.offset + w.text.length, line: w.line, col: w.col,
        messageKey: 'w.ed.lint.excluded', params: { token: word },
      });
      continue;
    }
    if (BRACKET_ANY_RE.test(word) && BRACKET_CLOSE_RE.test(word)) {
      // 自闭合括号词（如前倚音 g[#45]）—— 单词内已开合，无需跨词透传。
      diagnostics.push({
        severity: 'info', code: 'unproduced-syntax',
        start: w.offset, end: w.offset + w.text.length, line: w.line, col: w.col,
        messageKey: 'w.ed.lint.unproduced', params: {},
      });
      continue;
    }
    const tupletM = TUPLET_OPEN_RE.exec(word);
    if (tupletM) {
      endTuplet();
      tuplet = { word: w, scale: tupletFit(Number(tupletM[1])) / Number(tupletM[1]) };
      continue;
    }
    if (word === ']') {
      if (!tuplet) pushAt(w, 'error', 'tuplet-unpaired', 'w.ed.lint.tuplet_unpaired_at', { token: word });
      tuplet = null;
      continue;
    }
    if (word === '(') {
      if (slur) slurWarning(w); else slur = w;
      continue;
    }
    if (word === ')') {
      if (!slur) slurWarning(w);
      slur = null;
      continue;
    }
    if (BRACKET_OPEN_SUFFIX_RE.test(word)) {
      bracketDepth = 1;
      bracketStartWord = w;
      barPos = null;
      continue;
    }
    if (isDynamicWord(word) || isHairpinWord(word)) {
      if (measureHasNote) attachMark(w, noteMarks);
      else waitingMarks.push(w);        // 前面没有音符：挂到下一个音符上
      continue;
    }
    if (word[0] === '\\' && ARTICULATIONS.includes(word.slice(1))) continue;
    if (isUnproducedWord(word)) {
      diagnostics.push({
        severity: 'info', code: 'unproduced-syntax',
        start: w.offset, end: w.offset + w.text.length, line: w.line, col: w.col,
        messageKey: 'w.ed.lint.unproduced', params: {},
      });
      continue;
    }

    const noteM = NOTE_RE.exec(word);
    const dashM = !noteM ? DASH_RE.exec(word) : null;
    if (noteM || dashM) {
      const prefix = (noteM || dashM)[1];
      const dotted = (noteM ? noteM[5] : dashM[3]) === '.';
      const base = PREFIX_UNITS[prefix] ?? 16;
      const units = (dotted ? base * 1.5 : base) * (tuplet ? tuplet.scale : 1);
      measureUnits = snap(measureUnits + units);
      if (barPos !== null) {
        const end = snap(barPos + units);
        if (end > timesigUnits) {
          pushAt(w, 'error', 'crosses-barline', 'w.ed.lint.crosses_barline_at', { token: word });
        }
        // 报过之后仍按 jianpu-ly 的网格接着数（它自己会在第一处就停下），
        // 好把后面每一处越线也指出来。
        barPos = end % timesigUnits;
      }
      measureHasNote = true;
      noteCount += 1;
      noteMarks = { dynamic: false, start: false, end: false, index: noteCount };
      for (const waiting of waitingMarks) attachMark(waiting, noteMarks);
      waitingMarks = [];
      continue;
    }

    // 不认识的 token 时值未知，后面的位置全都数不准；jianpu-ly 也会就在这里停下。
    barPos = null;
    diagnostics.push({
      severity: 'error', code: 'bad-token',
      start: w.offset, end: w.offset + w.text.length, line: w.line, col: w.col,
      messageKey: 'w.ed.lint.bad_token', params: { token: word },
    });
  }
  if (words.length) flushMeasure(words[words.length - 1]);
  endOfPart();
  closeRepeats();

  return { diagnostics };
}

// DYNAMIC_MARKS is exported for the edit layer, which has to refuse a mark
// LilyPond does not know before it reaches the model. One list, three places
// that must agree (here, primitives.py, and whatever the user types), with
// tests/test_jianpu_dynamics.py holding the first two to each other.
export { lintJianpuText, tokenize, isHeaderLine, DYNAMIC_MARKS, ARTICULATIONS };
