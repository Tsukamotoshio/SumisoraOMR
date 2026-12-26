# core/notation/jianpu/parser.py — jianpu-ly text → JianpuDoc parser (阶段2).
"""Parses the jianpu-ly BODY text (i.e. what webui/editor.py:_split_header
leaves after stripping the leading ``#`` comment block) into a JianpuDoc —
修复计划2与简谱编辑器规划.md's B3 方案 C editor model.

Scope is the 🟢 grammar tier documented in docs/jianpu-ly-syntax.md — the
subset this project's own pipeline actually produces — **plus lyrics**.

Lyrics were originally excluded along with the rest of the 🟡 tier, but the
pipeline emits them by default (``ENABLE_LYRICS_OUTPUT``), so every vocal
score produced a file this parser rejected. Since the graphical editor makes
the model the source of truth and re-serializes after each edit, rejecting
them would have meant either locking those files out of graphical editing or
destroying their lyrics on the first edit. ``JianpuNote.lyrics`` already
existed for exactly this purpose (see B10.4 in the fix-plan doc: lyrics are
anchored per note so that inserting or deleting notes cannot desynchronise
them), and ``primitives.build_lyric_lines`` already wrote them back out, so
only the reading half was missing — see ``_apply_lyric_line``.

**Dynamics** (阶段6.1a) are parsed too, and only LilyPond's own absolute
marks (``primitives.DYNAMIC_MARKS``); so are **hairpins** (``\\<`` ``\\>``
``\\!``). A mark attaches to the note written just before it. When its measure
has no note before it -- first in a measure, or first in the piece -- it
attaches to the *next* note instead, even across a barline: rendered through
the real jianpu-ly and LilyPond, ``| \\p 5`` is pixel-identical to ``| 5 \\p``, and
an empty measure holding only a mark matches that mark written after the
following measure's first note. LilyPond does print "AbsoluteDynamicEvent
缺少附属对象" for these, but the warning does not mean the mark is lost. An
earlier version of this parser concluded exactly that from the warning text
alone and rejected these placements; the renders show otherwise.

Rejected, each confirmed by rendering rather than by reading a warning:

* a mark with no note after it either -- at the end of a section or of the
  piece. That one really is lost (the page matches one without it), and
  LilyPond adds a programming error;
* a second dynamic, a second hairpin start or a second ``\\!`` on one note.
  LilyPond keeps the first of two dynamics or starts and discards the later
  one (the page matches the first alone); a second ``\\!`` changes nothing.
  The per-note model holds one of each either way;
* anything outside the whitelist, including a wrong case (``\\PP``) -- a
  LilyPond error.

**Articulations** (stage 7.3): ``primitives.ARTICULATIONS``, after the note
they are printed over, each once.

A meter, a key or the tempo may change at a barline inside a part (stage 7.4); not
inside a repeat. The tempo is written in the first part, for all of them. A key that
differs from part to part is refused: the model holds one key all parts begin in.

**Tuplets** (stage 7.1), ``3[ q1 q1 q1 ]``, any number jianpu-ly takes. One has to
end in the measure it began in, cannot hold another, and a mark goes after one of
its notes: right after ``3[`` or ``]`` LilyPond puts it elsewhere.

**Slurs** (stage 7.2), ``1 ( 2 3 )``: each parenthesis goes after its note, before
the note's dashes (``1 ( - 2 ) -``). One that is nested, or has no partner in its
part, is refused: LilyPond drops it.

An *unfinished* hairpin is accepted although LilyPond drops it: it is
representable, and it is the normal state of a line someone is still typing.
The real-time linter is what warns about it.

The remaining 🟡-tier syntax (``~`` ties, grace notes, repeat brackets,
...) and the ⚪ explicitly-excluded constructs (``LP: ... :LP``, ``chords=``
and friends) are still **not** parsed — a ``JianpuParseError`` is raised
rather than silently dropping them, per that doc's §3 rule ("解析器必须报错，
不得静默丢弃或吞入音符名"). None of them appears in any real file in the
local corpus.

``JianpuNote.midi`` is computed after parsing (阶段3.1) via
``primitives.jianpu_note_to_midi`` — the reverse of ``note_to_jianpu``'s
key-tonic → semitone math, keyed off the document's own ``key_header``.
Dash-continuation notes (``symbol='-'``) and rests still get ``None``: a
dash's pitch is a function of the note it continues, not of the token
itself, so resolving it is the job of whatever merges consecutive dashes
into one sustained note (the JianpuDoc -> renderer-JSON conversion), not
this parser.
"""
from __future__ import annotations

import re

from ...config import JianpuDoc, JianpuNote, JianpuSection, change_kind
from .primitives import (
    ARTICULATIONS,
    DYNAMIC_MARKS,
    HAIRPIN_STARTS,
    fill_midi,
    lyric_target_notes,
    split_hanzi_lyrics,
)

_NOTE_RE = re.compile(r"^([qsd]?)([#b]?)([0-7])('+|,+)?(\.?)$")
_DASH_RE = re.compile(r"^([qsd]?)(-)(\.?)$")
_TIMESIG_RE = re.compile(r"^(\d+)/(\d+)(?:,(\S+))?$")
_KEY_RE = re.compile(r"^([16])=(\S+)$")
_TEMPO_RE = re.compile(r"^4=([1-9]\d*)$")
_WHOLE_LINE_VALUE_RE = re.compile(r'^(title=|composer=)')
# 歌词行：'L:' 非汉字段、'H:' 汉字段（两者的区别与 '_' 语义见 primitives.build_lyric_lines）
_LYRIC_LINE_RE = re.compile(r'^([LH]):\s*(.*)$')
# 第 N 段的前缀 'N. '；第 1 段省略前缀（同 build_lyric_lines 的写法）。一位数时 jianpu-ly 不要求
# 后面有空格，也认全角句点；只认带空格的话 `H: 2.处处` 会被当成第 1 段、把真正的第 1 段盖掉。
_LYRIC_STANZA_RE = re.compile(r'^(?:([1-9])[.\uff0e]\s*|(\d+)\.\s+)(.*)$')

_PREFIX_QL = {'': 1.0, 'q': 0.5, 's': 0.25, 'd': 0.125}


class JianpuParseError(ValueError):
    """A token outside this parser's 🟢-tier grammar coverage."""

    def __init__(self, message: str, line: int, col: int, token: str) -> None:
        super().__init__(f'{message}（第 {line} 行第 {col} 列：{token!r}）')
        self.line = line
        self.col = col
        self.token = token


class _Word:
    __slots__ = ('text', 'line', 'col')

    def __init__(self, text: str, line: int, col: int) -> None:
        self.text = text
        self.line = line
        self.col = col


def _tokenize(text: str) -> list[_Word]:
    """Whitespace/line-aware tokenizer — mirrors jianpu-lint.js's tokenize()
    (same grammar, same comment/whole-line-value handling) so the future
    editor's parser and its real-time linter never drift apart on what
    counts as a "word"."""
    words: list[_Word] = []
    for line_no, raw_line in enumerate(text.split('\n'), start=1):
        line = raw_line[:-1] if raw_line.endswith('\r') else raw_line
        trimmed = line.lstrip()
        if not trimmed:
            continue
        if trimmed.startswith('%'):
            continue
        if _WHOLE_LINE_VALUE_RE.match(trimmed):
            col = len(line) - len(trimmed) + 1
            words.append(_Word(trimmed, line_no, col))
            continue
        first_word = trimmed.split(None, 1)[0]
        if first_word in ('L:', 'H:'):
            # 歌词行整行取值（同 title=/composer= 的处理思路）：音节里可能带空格
            # 以外的任何东西，按空白拆词再拼回去没有意义。真正的对齐在
            # _apply_lyric_line() 里做。
            col = len(line) - len(trimmed) + 1
            words.append(_Word(trimmed, line_no, col))
            continue
        for m in re.finditer(r'\S+', line):
            words.append(_Word(m.group(0), line_no, m.start() + 1))
    return words


# 正文反复语法（6.2b）：`R{ ... }` 一段反复两遍，`R3{ ... }` 反复 3 遍，
# `A{ ... | ... }` 是跟在后面的跳跃房（一房/二房），房与房之间用 `|` 分隔。
# 见 scripts/jianpu-ly.py 的 docstring 与它 1745 行起的实现。
_REPEAT_OPEN_RE = re.compile(r'^R(?:[1-9][0-9]*)?\{$')

# 连音 `3[ q1 q1 q1 ]`（7.1）
_TUPLET_OPEN_RE = re.compile(r'^([2-9]|[1-9][0-9]+)\[$')


def _decode_note_or_dash(word: _Word) -> JianpuNote:
    m = _NOTE_RE.match(word.text)
    if m:
        prefix, accidental, digit, octave_marks, dot = m.groups()
        is_rest = digit == '0'
        return JianpuNote(
            symbol='0' if is_rest else digit,
            accidental='' if is_rest else accidental,
            upper_dots=octave_marks.count("'") if octave_marks else 0,
            lower_dots=octave_marks.count(',') if octave_marks else 0,
            duration=_PREFIX_QL[prefix] * (1.5 if dot else 1.0),
            duration_dots=1 if dot else 0,
            midi=None, is_rest=is_rest,
        )
    m = _DASH_RE.match(word.text)
    if m:
        prefix, _dash, dot = m.groups()
        return JianpuNote(
            symbol='-', accidental='', upper_dots=0, lower_dots=0,
            duration=_PREFIX_QL[prefix] * (1.5 if dot else 1.0),
            duration_dots=1 if dot else 0,
            midi=None, is_rest=False,
        )
    raise JianpuParseError('非法记号，不属于本解析器覆盖的 🟢 文法', word.line, word.col, word.text)


def _check_mark_name(word: _Word) -> None:
    """Raise unless *word* is a dynamic mark or a hairpin (``\\<`` ``\\>`` ``\\!``)."""
    name = word.text[1:]
    if name in ARTICULATIONS or name in DYNAMIC_MARKS or name in HAIRPIN_STARTS or name == '!':
        return
    if name == 'staccato':
        message = '断奏点印在简谱上与高音点一样，应写作 \\staccatissimo'
    elif name.lower() in DYNAMIC_MARKS:
        message = f'力度记号区分大小写，应写作 \\{name.lower()}'
    else:
        message = ('不认识的反斜杠记号：只支持 LilyPond 的力度记号（如 \\p \\mf \\sfz）、'
                   '渐强渐弱（\\< \\> \\!）和 ' + ' '.join(f'\\{mark}' for mark in ARTICULATIONS))
    raise JianpuParseError(message, word.line, word.col, word.text)


def _attach_mark(target: JianpuNote, word: _Word) -> None:
    """Attach an already-checked mark to *target*, refusing a second of its kind.

    See the module docstring for what LilyPond does with a second one; the
    renders showed it keeps the first, hence the wording below.
    """
    name = word.text[1:]
    if name in ARTICULATIONS:
        if name in target.articulations:
            raise JianpuParseError(f'这个音符上已经有 {word.text} 了', word.line, word.col, word.text)
        target.articulations = [mark for mark in ARTICULATIONS if mark in (*target.articulations, name)]
    elif name == '!':
        if target.hairpin_end:
            raise JianpuParseError('这个音符上已经有 \\! 了，重复的没有作用',
                                   word.line, word.col, word.text)
        target.hairpin_end = True
    elif name in HAIRPIN_STARTS:
        if target.hairpin_start:
            raise JianpuParseError(
                f'这个音符上已经开始了 \\{target.hairpin_start}——LilyPond 只保留先写的那个',
                word.line, word.col, word.text)
        target.hairpin_start = name
    else:
        if target.dynamic:
            raise JianpuParseError(
                f'这个音符已经有力度记号 \\{target.dynamic}——LilyPond 只保留先写的那个',
                word.line, word.col, word.text)
        target.dynamic = name


def _read_lyric_line(line: str) -> tuple[int, list[str]]:
    """The verse number and the tokens of an ``L:``/``H:`` line; no tokens for any other."""
    match = _LYRIC_LINE_RE.match(line)
    if not match:
        return 1, []
    rest = match.group(2)
    verse = 1
    stanza = _LYRIC_STANZA_RE.match(rest)
    if stanza:
        verse = int(stanza.group(1) or stanza.group(2))
        rest = stanza.group(3)
    return verse, split_hanzi_lyrics(rest) if match.group(1) == 'H' else rest.split()


def lyric_line_tokens(line: str) -> list[str]:
    """What an ``L:``/``H:`` line gives its notes, one token each."""
    return _read_lyric_line(line)[1]


def _apply_lyric_line(section: JianpuSection, line: str) -> None:
    """Attach one ``L:``/``H:`` line's syllables to *section*'s notes.

    Exact inverse of ``primitives.build_lyric_lines`` — read that function's
    docstring for the format's reasoning; this one only has to undo it:

    * tokens are positional over the section's **non-rest** notes, in order
      (rests consume no token; continuation dashes do, since they are not rests);
    * ``_`` means "this note has no syllable in this verse" — skip it, do not
      shift everything after it;
    * a trailing ``-`` means the syllable continues into the next one;
    * a leading ``N.`` marks verse N; verse 1 omits the prefix;
    * an ``H:`` line gives every hanzi a note of its own, spaces or not
      (``primitives.split_hanzi_lyrics``).

    Deliberately tolerant about length: a line with more tokens than notes (or
    fewer) attaches what it can rather than raising. Lyrics are decoration on
    top of the notes — a miscount should never cost the user the whole file,
    which is the same 不阻断 stance the validation layer takes (B5 校验层).
    """
    verse, tokens = _read_lyric_line(line)
    # Same rule as the writer, from one place: a dash is a tie continuation and
    # takes no syllable of its own (see primitives.lyric_target_notes).
    targets = lyric_target_notes(section.measures)
    # 两行歌词段号相同（多半是都没写段号）时 jianpu-ly 各印一行；模型按段号存，照原号放会把前一行盖掉。
    while any(verse in note.lyrics for note in targets):
        verse += 1
    # strict=False is the point: a lyric line that does not line up with the
    # note count attaches what it can (see the tolerance note above).
    for note, token in zip(targets, tokens, strict=False):
        if token == '_':
            continue
        hyphenated = token.endswith('-')
        text = token[:-1] if hyphenated else token
        if text:
            note.lyrics[verse] = (text, hyphenated)


def parse_jianpu_ly_text(body: str) -> JianpuDoc:
    """Parse jianpu-ly body text into a JianpuDoc.

    Raises JianpuParseError on the first token outside the 🟢 grammar tier
    (see module docstring for exactly what that excludes).
    """
    words = _tokenize(body)
    title = ''
    composer = ''
    key_header = '1=C'
    tempo = 0
    sections: list[JianpuSection] = []
    current_section: JianpuSection | None = None
    current_measure: list[JianpuNote] = []
    tuplet_number = tuplet_at = 0      # 正写着的连音：几连音，从本小节第几个音开始
    pending_lyrics: list[tuple[JianpuSection, str]] = []
    # 前面没有音符可挂的记号（小节开头/全曲开头），等下一个音符出现时挂上去——
    # 实测与写在那个音符后面逐像素一致，跨小节线也一样。
    pending_marks: list[_Word] = []

    def close_measure_on_bar() -> None:
        """`|` always ends a measure — even an empty one (`| |`) is a real,
        intentionally-empty measure, not nothing, so this always appends."""
        nonlocal current_measure
        if current_section is not None:
            current_section.measures.append(current_measure)
        current_measure = []

    def has_music() -> bool:
        return bool(current_measure or any(section.measures for section in sections))

    last_change: list[_Word] = []

    def record_change(word: _Word) -> None:
        """A meter, key or tempo that takes over inside the current part."""
        if current_section is None or current_measure:
            raise JianpuParseError('换拍号、换调、换速只能写在小节线后面', word.line, word.col, word.text)
        reject_unclosed_repeats(word)
        if ',' in word.text:
            raise JianpuParseError('中途换的拍号不能带弱起', word.line, word.col, word.text)
        current_section.changes.append({'at': len(current_section.measures), 'token': word.text})
        last_change[:] = [word]

    def reject_trailing_change() -> None:
        """A meter, key or tempo at the end of a part has no measure to belong to."""
        if current_section and any(c['at'] == len(current_section.measures) for c in current_section.changes):
            word = last_change[0]
            raise JianpuParseError('换拍号、换调、换速后面没有小节', word.line, word.col, word.text)

    def reject_unclosed_repeats(at: _Word | None) -> None:
        """A repeat left open at a section boundary or at the end of the file.

        jianpu-ly would carry it across `NextPart` into the next voice, which
        is never what was meant; and the serializer has no boundary left to
        write the missing `}` at. Refusing is the only honest answer."""
        if not open_blocks:
            return
        line = at.line if at else 0
        col = at.col if at else 0
        raise JianpuParseError('反复括号没有闭合，缺少 }', line, col, '}')

    def reject_orphaned_marks() -> None:
        """A mark still waiting at the end of a section or of the input has no
        note left to attach to -- the one placement that really is lost."""
        if pending_marks:
            first = pending_marks[0]
            raise JianpuParseError(
                '记号后面没有音符可以附着——写在分段或全曲的最末尾时 LilyPond 会把它丢掉',
                first.line, first.col, first.text)

    def flush_pending_defensively() -> None:
        """Called at a section boundary (NextPart) or EOF, where a
        well-formed file has *nothing* left to flush (the last `|` already
        closed the measure) — only append if a malformed file left real
        content dangling without a closing `|`."""
        nonlocal current_measure
        if current_measure:
            close_measure_on_bar()

    open_slur: _Word | None = None
    slur_from: JianpuNote | None = None

    def reject_unclosed_slur() -> None:
        if open_slur is not None:
            raise JianpuParseError('圆滑线没有在本声部结束，缺少 )',
                                   open_slur.line, open_slur.col, open_slur.text)

    open_tuplet: _Word | None = None

    def follows_tuplet_bracket() -> bool:
        """紧跟在 3[ 或 ] 后面的记号，LilyPond 的落点与写在音符后面不同。"""
        return (len(current_measure) == tuplet_at if open_tuplet
                else bool(current_measure and current_measure[-1].tuplet))

    def reject_unclosed_tuplet() -> None:
        """A tuplet has to end in the measure it began in: the model keeps it on that measure's notes."""
        if open_tuplet is not None:
            raise JianpuParseError('连音没有在本小节内结束，缺少 ]', open_tuplet.line, open_tuplet.col, open_tuplet.text)

    # 反复括号栈：元素是 'R'（反复本体）或 'A'（跳跃房）。jianpu-ly 不支持嵌套，
    # 栈最深就是一层，但用栈写出来比用两个布尔量更容易读懂闭合规则。
    open_blocks: list[str] = []

    def record_repeat(token: str, closes_measure: bool = False) -> None:
        """Pin a structural word to the boundary it sits at.

        `}` doubles as a barline: jianpu-ly writes `R{ 1 1 1 1 }` with no `|`
        before the brace, so the measure inside the block ends there. The
        opening words do not — a block that starts in the middle of a measure
        has no boundary to be pinned to, and the model could not write it back.
        """
        if current_section is None:
            raise JianpuParseError('反复记号出现在拍号声明之前', word.line, word.col, word.text)
        if current_measure:
            if not closes_measure:
                raise JianpuParseError('反复记号只能写在小节边界上，不能写在小节中间',
                                       word.line, word.col, word.text)
            close_measure_on_bar()
        current_section.repeats.append({'at': len(current_section.measures), 'token': token})

    for word in words:
        text = word.text
        if m := _TUPLET_OPEN_RE.match(text):
            reject_unclosed_tuplet()      # 不能套连音：jianpu-ly 也不收
            open_tuplet, tuplet_at = word, len(current_measure)
            tuplet_number = int(m.group(1))
            continue
        if text == ']':
            if open_tuplet is None or len(current_measure) == tuplet_at:
                raise JianpuParseError('多出来的 ]，前面没有连音可以结束', word.line, word.col, word.text)
            current_measure[-1].tuplet_end = True
            open_tuplet = None
            continue
        if text in ('|', '}', 'A{', 'NextPart') or _REPEAT_OPEN_RE.match(text) or any(
                r.match(text) for r in (_KEY_RE, _TEMPO_RE, _TIMESIG_RE)):
            reject_unclosed_tuplet()
        if text == '|':
            # `A{ }` 里的 `|` 分隔的是两个跳跃房，不是普通小节线——jianpu-ly 读到
            # 它会把小节位置**倒回**房子开头（见其 1767 行起），而不是往后推进。
            # 模型这边两件事都要记：它照样结束一个小节（一房二房在谱面上就是相邻
            # 的两小节，这样"跳到第 N 小节"的编号才与看到的一致），同时记下这个
            # 边界是房子分隔符，序列化时才写得回 `A{ ... | ... }` 而不是多一条
            # 小节线。
            if open_blocks and open_blocks[-1] == 'A':
                close_measure_on_bar()
                if current_section is not None:
                    current_section.repeats.append(
                        {'at': len(current_section.measures), 'token': '|'})
                continue
            close_measure_on_bar()
            continue
        if _REPEAT_OPEN_RE.match(text):
            record_repeat(text)
            open_blocks.append('R')
            continue
        if text == 'A{':
            # jianpu-ly 的 `A{` 直接改写它上一个 `}` 写进去的那一行，所以房子
            # 必须紧跟在反复本体的 `}` 后面，中间不能夹小节。
            last = current_section.repeats[-1] if (current_section and current_section.repeats) else None
            if (current_section is None or not last or last['token'] != '}'
                    or last['at'] != len(current_section.measures)
                    or any(c['at'] == last['at'] for c in current_section.changes)):
                raise JianpuParseError('A{ 必须紧跟在反复段落的 } 后面',
                                       word.line, word.col, word.text)
            record_repeat(text)
            open_blocks.append('A')
            continue
        if text == '}':
            if not open_blocks:
                raise JianpuParseError('多出来的 }，前面没有 R{ 或 A{ 与它配对',
                                       word.line, word.col, word.text)
            record_repeat(text, closes_measure=True)
            open_blocks.pop()
            continue
        if text == 'NextPart':
            reject_unclosed_repeats(word)
            reject_unclosed_slur()
            reject_orphaned_marks()
            flush_pending_defensively()
            reject_trailing_change()
            current_section = None
            continue
        if text.startswith('title='):
            title = text[len('title='):]
            continue
        if text.startswith('composer='):
            composer = text[len('composer='):]
            continue
        m = _KEY_RE.match(text)
        if m:
            if current_section is not None and current_section.measures or current_measure:
                record_change(word)
            elif text != key_header and has_music():
                raise JianpuParseError('图形编辑还不支持各声部用不同的调开头，请在文本里修改',
                                       word.line, word.col, word.text)
            else:
                key_header = text
            continue
        m = _TEMPO_RE.match(text)
        if m:
            if not has_music():
                tempo = int(m.group(1))
            elif len(sections) == 1 and current_section is not None:
                record_change(word)
            elif int(m.group(1)) != tempo or any(change_kind(c['token']) == 'tempo' for c in sections[0].changes):
                raise JianpuParseError('速度对所有声部有效，只写在第一个声部里', word.line, word.col, word.text)
            continue
        m = _TIMESIG_RE.match(text)
        if m:
            # 开头与每个 NextPart 之后的拍号行开启一个声部，之后的是中途换拍号
            if current_section is None:
                current_section = JianpuSection(time_sig=text)
                sections.append(current_section)
            elif current_measure or current_section.measures:
                record_change(word)
            else:
                current_section.time_sig = text
            continue
        if _LYRIC_LINE_RE.match(text):
            # 歌词行出现在**本分段所有小节之后**（build_lyric_lines 是在每段
            # 小节写完后才 extend 上去的），所以这里先攒着，等整篇读完、所有
            # 小节都归位了再统一对齐——免得撞上"最后一小节还没收尾"的时序。
            if current_section is not None:
                pending_lyrics.append((current_section, text))
            continue
        if current_section is None:
            # 拍号缺失（不应发生在真实文件里,但要给出可定位的错误而不是 None 解引用）
            raise JianpuParseError('小节内容出现在拍号声明之前', word.line, word.col, text)
        if text in ('(', ')'):
            on = current_measure[-1] if current_measure else None
            if on is None or on.is_rest or on.symbol == '-' or follows_tuplet_bracket():
                raise JianpuParseError('圆滑线的括号要紧跟在音符后面（在延音横线之前）', word.line, word.col, text)
            if text == '(':
                if open_slur is not None:
                    raise JianpuParseError('上一条圆滑线还没有结束，不能再开始一条', word.line, word.col, text)
                on.slur_start, open_slur, slur_from = True, word, on
            else:
                if open_slur is None or slur_from is on:
                    raise JianpuParseError('多出来的 )，前面的音符上没有圆滑线可以结束', word.line, word.col, text)
                on.slur_end, open_slur = True, None
            continue
        if text.startswith('\\'):
            _check_mark_name(word)
            if follows_tuplet_bracket():
                raise JianpuParseError('记号要写在连音里的音符后面', word.line, word.col, word.text)
            if word.text[1:] in ARTICULATIONS and (
                    not current_measure or current_measure[-1].is_rest or current_measure[-1].symbol == '-'):
                raise JianpuParseError('这个记号要紧跟在音符后面（在延音横线之前）', word.line, word.col, word.text)
            if current_measure:
                _attach_mark(current_measure[-1], word)
            else:
                pending_marks.append(word)
            continue
        note = _decode_note_or_dash(word)
        if open_tuplet:
            note.tuplet = tuplet_number
        current_measure.append(note)
        for mark in pending_marks:
            _attach_mark(note, mark)
        pending_marks.clear()

    reject_unclosed_tuplet()
    reject_unclosed_slur()
    reject_unclosed_repeats(words[-1] if words else None)
    reject_orphaned_marks()
    flush_pending_defensively()
    reject_trailing_change()

    for section, lyric_line in pending_lyrics:
        _apply_lyric_line(section, lyric_line)

    doc = JianpuDoc(
        title=title, composer=composer, key_header=key_header, tempo=tempo,
        sections=sections,
    )
    fill_midi(doc)
    return doc
