# core/notation/jianpu/render_json.py — JianpuDoc → JianpuRender input JSON (阶段3.2).
"""Converts a single JianpuSection into the plain-dict shape JianpuRender's
``JianpuSVGRender`` constructor expects (its ``JianpuInfo`` interface —
``{notes, keySignatures, timeSignatures}``, see the vendored
``webui/static/vendor/jianpu-render/src/jianpu_info.ts``).

Scope is deliberately single-section: multi-voice ``NextPart`` documents get
one renderer instance per section, laid out vertically — that's 阶段3.5's
job, not this conversion function's. Callers pick which section to convert.
"""
from __future__ import annotations

import re
from fractions import Fraction
from typing import TYPE_CHECKING

from .primitives import (
    jianpu_token_shape,
    key_header_tonic_semitone,
    lyric_target_notes,
    lyric_verses,
    volta_label,
)

if TYPE_CHECKING:
    from ...config import JianpuSection

_TIMESIG_RE = re.compile(r'^(\d+)/(\d+)')
_ANACRUSIS_RE = re.compile(r'^\d+/\d+,(\d+)(\.?)$')

# Quarter-notes-per-minute assumed when a file declares no `4=N` tempo line.
# Matches the default the "新建简谱" wizard fills in (webui/editor.py's
# create_blank and its front-end form), so a blank score plays back at the
# same speed it was created at.
DEFAULT_PLAYBACK_TEMPO = 120

# JianpuNote.accidental -> the renderer's numeric code (its ACCIDENTAL_TEXT index).
_ACCIDENTAL_CODE = {'': 0, '#': 1, 'b': 2}


def score_header(doc) -> dict:
    """What the renderer prints above the first staff (stage V2a): title,
    composer and a declared tempo, as the PDF does.

    Keys appear only when the file gives them -- ``tempo`` included: the
    render JSON's ``tempos`` entry falls back to a playback default when the
    file declares none, and a default must not be printed as if written.
    """
    header: dict = {}
    if doc.title:
        header['title'] = doc.title
    if doc.composer:
        header['composer'] = doc.composer
    if doc.tempo and doc.tempo > 0:
        header['tempo'] = doc.tempo
    return header


def _anacrusis_quarters(time_sig: str) -> float:
    """Length of a declared pickup (`4/4,8` -> 0.5), in quarters; 0 if none.

    Read the way jianpu-ly's setAnac() reads it: `,N` is one 1/N note, a
    trailing `.` dots it.
    """
    m = _ANACRUSIS_RE.match(time_sig)
    if not m:
        return 0.0
    length = 4 / int(m.group(1))
    return length * 1.5 if m.group(2) else length


def _parse_time_sig(time_sig: str) -> tuple[int, int]:
    """Parse a 'num/denom[,pickup]' time signature string; fall back to 4/4."""
    m = _TIMESIG_RE.match(time_sig)
    if not m:
        return 4, 4
    return int(m.group(1)), int(m.group(2))


def _section_lyrics(section: 'JianpuSection', slots: list[dict]) -> list[dict]:
    """Every verse's syllables, timed by the notes they sit on (stage V2i).

    ``align: 'left'`` marks the ones the PDF sets from their note's left edge
    rather than centred under it: every syllable of an ``H:`` line (jianpu-ly
    overrides the alignment there), and elsewhere one that is sung on -- the
    note is lengthened by a dash or begins a slur, or the next one is skipped with ``_``
    (LilyPond's ``lyricMelismaAlignment``). ``stanza`` is the number jianpu-ly
    prints before a verse other than the first, on the part's first note,
    whether or not that note has a syllable.
    """
    written = [note for measure in section.measures for note in measure]
    # 按对象身份配对：音符是可变 dataclass，值相同的音到处都是
    position = {id(note): i for i, note in enumerate(written)}
    targets = lyric_target_notes(section.measures)
    out: list[dict] = []
    for verse, hanzi in lyric_verses(section.measures).items():
        for k, note in enumerate(targets):
            entry = note.lyrics.get(verse)
            stanza = f'{verse}.' if k == 0 and verse != 1 else ''
            if entry is None and not stanza:
                continue
            i = position[id(note)]
            text, hyphenated = entry or ('', False)
            if hyphenated and k + 1 == len(targets):
                # Nothing follows it in the line: jianpu-ly leaves the `-` in the text, and it is printed so.
                text, hyphenated = f'{text}-', False
            item: dict = {'start': slots[i]['start'], 'verse': verse, 'text': text}
            if hyphenated:
                item['hyphen'] = True
            sung_on = (slots[i]['dashes'] > 0 or note.slur_start
                       or (i + 1 < len(written) and written[i + 1].symbol == '-')
                       or (k + 1 < len(targets) and verse not in targets[k + 1].lyrics))
            if hanzi or sung_on:
                item['align'] = 'left'
            if stanza:
                item['stanza'] = stanza
            out.append(item)
    return out


_REPEAT_TIMES_RE = re.compile(r'^R(\d+)\{$')


def _pass_label(first: int, last: int) -> str:
    """The number LilyPond prints for an ending taken on passes first..last."""
    if last - first >= 2:
        return f'{first}.\u2013{last}.'
    return ''.join(f'{n}.' for n in range(first, last + 1))


def _body_repeats(section: 'JianpuSection', opens_part: bool, ends_part: bool) -> dict:
    """What a section's ``R{ }`` / ``A{ | }`` words print, in the shape of ``JianpuInfo.repeats``.

    Read off LilyPond's output for the same text: a repeat at the very start
    prints no ``|:``; every ending but the last of several closes with ``:|``; one at the
    end of the part is overprinted by the final barline. ``R3{ }`` without
    endings is a percent repeat, whose signs the editor does not draw;
    ``uneven_percent`` tells of one that is not whole bars long.
    """
    starts: set[int] = set()
    ends: set[int] = set()
    joined: set[int] = set()
    voltas: list[dict] = []
    count = len(section.measures)
    words = sorted(section.repeats, key=lambda item: item['at'])   # 稳定排序：同一处保持原来的先后
    open_blocks: list[tuple[str, int, int]] = []   # (种类, 从哪一小节开始, 几遍)
    houses: list[tuple[int, int]] = []
    percents: dict[int, tuple[int, int]] = {}      # 百分号反复：在哪一小节之前结束 -> (从哪开始, 几遍)
    body = ('R{', 0, 2)     # 最近结束的反复本体
    for k, item in enumerate(words):
        at, token = item['at'], item['token']
        times = _REPEAT_TIMES_RE.match(token)
        if token == 'R{' or times:
            open_blocks.append(('R3{' if times else 'R{', at, int(times.group(1)) if times else 2))
        elif token == 'A{':
            open_blocks.append(('A{', at, body[2]))
            houses = []
        elif token == '|' and open_blocks and open_blocks[-1][0] == 'A{':
            kind, first, passes = open_blocks[-1]
            houses.append((first, at - 1))
            ends.add(at - 1)
            open_blocks[-1] = (kind, at, passes)
        elif token == '}' and open_blocks:
            kind, first, passes = open_blocks.pop()
            if kind == 'A{':
                houses.append((first, at - 1))
                if len(houses) == 1:
                    ends.add(at - 1)      # 唯一的房子每遍都走，也要折返
                # 房子比遍数少时，第一房管多出来的几遍（`R3{ } A{ | }` 印 1.2. 与 3.）
                spare = max(0, passes - len(houses))
                for i, (house_first, house_last) in enumerate(houses):
                    if house_last >= house_first:
                        voltas.append({'label': _pass_label(1 if i == 0 else i + 1 + spare, i + 1 + spare),
                                       'first': house_first, 'last': house_last})
                continue
            body = (kind, first, passes)
            has_houses = k + 1 < len(words) and words[k + 1]['token'] == 'A{' and words[k + 1]['at'] == at
            if kind == 'R3{' and not has_houses:
                percents[at] = (first, passes)
                continue
            if first > 0 or not opens_part:
                starts.add(first)
            if not has_houses:      # 有房子时 `:|` 画在房子末尾，不在本体末尾
                ends.add(at - 1)

    num, denom = _parse_time_sig(section.time_sig)
    bar = num * 4 / denom if num and denom else 4.0

    # 每个小节末尾在一整小节里的位置，照 jianpu-ly：弱起从「整小节长 − 弱起长」数起；
    # 括号截断的小节由后面接着补满；百分号反复要算上没写出来的那几遍；每个房子都从反复本体结束的位置重新数。
    closers = {item['at'] for item in words if item['token'] in ('}', '|')}
    house_starts = {item['at'] for item in words if item['token'] == '|'}
    pos = bar - _anacrusis_quarters(section.time_sig)
    body_end = 0.0
    opened: dict[int, float] = {}    # 各小节开头的位置
    uneven = False
    for index, measure in enumerate(section.measures):
        if any(item['at'] == index and item['token'] == 'A{' for item in words):
            body_end = pos
        elif index in house_starts:
            pos = body_end
        opened[index] = pos
        pos = (pos + float(sum(note.quarters for note in measure))) % bar
        if index + 1 in percents:
            first, passes = percents[index + 1]
            length = (pos - opened.get(first, pos)) % bar
            uneven = uneven or min(length, bar - length) > 1e-6
            pos = (pos + (pos - opened.get(first, pos)) * (passes - 1)) % bar
        if index + 1 not in closers:
            pos = 0.0     # 普通小节线：写错时值的小节不能连累后面
        elif 0 < index + 1 < count and min(pos, bar - pos) > 1e-6:
            joined.add(index)
    if ends_part:
        ends.discard(count - 1)
    return {'starts': starts, 'ends': ends, 'joined': joined, 'voltas': voltas, 'uneven_percent': uneven,
            'opened': {index: at % bar for index, at in opened.items()}}


def bar_offsets(section: 'JianpuSection') -> dict[str, float]:
    """How far into its bar each measure begins, in quarters, for those that do not begin one.

    A pickup counts back from its barline; a measure after a repeat that cut
    the bar carries on where it was cut, and every ending where the repeat's
    body stopped. Keyed by measure as JSON keys are, strings.
    """
    return {str(index): at for index, at in _body_repeats(section, True, False)['opened'].items() if at > 1e-6}


def score_repeats(
    sections: 'list[JianpuSection]',
    repeat_barlines: 'dict[int, dict[str, bool]] | None' = None,
    volta_brackets: 'list[dict] | None' = None,
) -> list[dict]:
    """The repeat barlines and volta brackets of each section, for ``JianpuInfo.repeats``.

    Two sources print them (stage 6.2c keeps both): *repeat_barlines* and
    *volta_brackets*, which OMR recognised and the file's header carries, by
    measure of the first part; and the repeat words of the text itself. Their
    barlines run through every part, as LilyPond's do; the brackets go over
    the top part only. A section's entry is empty when it has none.
    """
    # 每个分段属于第几个声部、在声部里从第几小节开始（声部内换拍号会另开一段）
    offsets: list[int] = []
    parts: list[int] = []
    for i, section in enumerate(sections):
        opens = section.opens_part or i == 0
        offsets.append(0 if opens else offsets[-1] + len(sections[i - 1].measures))
        parts.append(0 if i == 0 else parts[-1] + int(opens))

    starts: set[int] = set()
    ends: set[int] = set()
    joined: set[int] = set()
    voltas: list[dict] = []
    for index, flags in (repeat_barlines or {}).items():
        if not isinstance(flags, dict):
            continue      # 元数据行可能被手改过
        if flags.get('start'):
            starts.add(index)
        if flags.get('end'):
            ends.add(index)
    for bracket in volta_brackets or []:
        try:
            first, last = int(bracket['first']), int(bracket['last'])
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
        label = volta_label(bracket.get('number', ''))
        if label and 0 <= first <= last:
            voltas.append({'label': label, 'first': first, 'last': last})
    for i, (section, offset, part) in enumerate(zip(sections, offsets, parts, strict=True)):
        if not section.repeats:
            continue
        marks = _body_repeats(section, offset == 0, i + 1 == len(parts) or parts[i + 1] != part)
        starts.update(i + offset for i in marks['starts'])
        ends.update(i + offset for i in marks['ends'])
        joined.update(i + offset for i in marks['joined'])
        if part == 0:
            voltas += [{**v, 'first': v['first'] + offset, 'last': v['last'] + offset} for v in marks['voltas']]

    out: list[dict] = []
    for section, offset, part in zip(sections, offsets, parts, strict=True):
        count = len(section.measures)
        entry: dict = {}
        for key, found in (('starts', starts), ('ends', ends), ('joined', joined)):
            here = sorted(i - offset for i in found if offset <= i < offset + count)
            if here:
                entry[key] = here
        here_voltas = [{**v, 'first': v['first'] - offset, 'last': v['last'] - offset} for v in voltas
                       if v['first'] < offset + count and v['last'] >= offset] if part == 0 else []
        if here_voltas:
            entry['voltas'] = here_voltas
        out.append(entry)
    return out


def line_start_bars(sections: 'list[JianpuSection]', line_starts: list[int]) -> 'list[int] | None':
    """Line starts as jianpu-ly numbers bars (``%{ bar N: %}``), for inject_line_breaks_to_ly().

    *line_starts* are 0-based measures of the text. A measure that a repeat
    cuts off in mid-bar is not a bar of its own (``joined``). None when a line
    starts in the middle of a bar or past the end of the first part, or when a
    percent repeat shorter than a bar puts jianpu-ly's count out of step.
    """
    joined: set[int] = set()
    count = 0
    for i, section in enumerate(sections):
        if i and section.opens_part:
            break
        marks = _body_repeats(section, count == 0, False)
        if marks['uneven_percent']:
            return None
        joined.update(m + count for m in marks['joined'])
        count += len(section.measures)
    if any(start >= count or start - 1 in joined for start in line_starts):
        return None
    return [start + 1 - sum(1 for j in joined if j < start) for start in line_starts]


def jianpu_section_to_render_json(
    section: 'JianpuSection', key_header: str, tempo: int = 0
) -> dict:
    """Build a JianpuRender ``JianpuInfo`` dict from one JianpuSection.

    Only real (non-rest, non-dash) notes become ``notes`` entries —
    JianpuRender auto-fills the gaps between notes as rests (see its
    ``jianpu_model.ts:infoToBlocks()``'s "Fill Rests" step), so rests need no
    explicit representation here. A dash-continuation note (``symbol='-'``)
    extends whatever it follows instead of becoming a note of its own —
    that's what a sustain means in jianpu-ly, not a new attack, and it's why
    ``JianpuNote.midi`` is left ``None`` for dashes (see
    primitives.jianpu_note_to_midi's docstring). After a note it lengthens
    that note's entry; after a rest it lengthens the rest, which has no entry
    here, so it only advances the clock. ``0 - -`` is how the pipeline writes
    a long rest, so the second case is common.

    *tempo* is the document-level quarter-notes-per-minute (``JianpuDoc.tempo``);
    0 or absent means the file declared none. It is emitted as a ``tempos``
    entry — unused by the visual render, but it is what turns the otherwise
    unitless quarter-note ``start``/``length`` values into wall-clock seconds
    for playback (阶段4.1). ``DEFAULT_PLAYBACK_TEMPO`` stands in when the file
    has none, matching what jianpu-ly itself assumes for a header-less score.
    """
    notes: list[dict] = []
    slots: list[dict] = []
    tuplets: list[dict] = []
    slurs: list[dict] = []
    at = Fraction(0)     # 按分数累加：三连音的三分之一加起来仍是整拍
    # The entry the next `-` lengthens: the note it follows, or None after a
    # rest or a note that is not drawn. Tracking it explicitly rather than
    # reaching for notes[-1] is the whole point -- notes[-1] is still the last
    # note *before* the rest, so `1 - | 0 - -` used to stretch the 1 over the
    # rest and playback held it right through (552 tokens in 27 local scores).
    sustained: dict | None = None
    for measure_index, measure in enumerate(section.measures):
        for note_index, note in enumerate(measure):
            # One entry per model note, including the rests and continuation
            # dashes that never become drawn notes. An editing cursor has to be
            # able to sit on those: a freshly created blank score is nothing
            # but rests and dashes, so a cursor built on drawn notes alone
            # would have nowhere to go on the very score the user most needs
            # to type into. `start` is what ties a slot back to something on
            # screen — it is the same quarter-note clock the renderer lays its
            # blocks out on.
            # How the slot is written (stage V1c): what a renderer needs to draw
            # the token itself -- `q1.` as one underline and a dot -- rather
            # than re-deriving a notation from the duration on its own.
            lines, dots, dashes = jianpu_token_shape(note)
            start, length = float(at), float(note.quarters)
            at += note.quarters
            if note.tuplet:
                if not (note_index and tuplets and tuplets[-1]['open']):
                    tuplets.append({'start': start, 'number': note.tuplet, 'open': True})
                tuplets[-1].update(end=float(at), open=not note.tuplet_end)
            slots.append({
                'start': start,
                'ref': {'measure': measure_index, 'index': note_index},
                'duration': length,
                'is_rest': note.is_rest,
                'is_dash': note.symbol == '-',
                'lines': lines,
                'dots': dots,
                'dashes': dashes,
            })
            if note.is_rest:
                sustained = None
                continue
            if note.symbol == '-':
                if sustained is not None:
                    sustained['length'] += length
                continue
            sustained = None
            if note.slur_end and slurs:
                slurs[-1]['end'] = start
            if note.slur_start:
                slurs.append({'start': start, 'end': start})
            if note.midi is not None:
                entry = {
                    'start': start, 'length': length,
                    'pitch': note.midi, 'intensity': 80,
                    # Where this drawn note came from in the model. The
                    # projection is lossy — rests vanish, dashes fold into the
                    # note before them — so a drawn note's position in this
                    # list says nothing about its position in the document.
                    # An editor clicking a note has to get back to the model
                    # somehow, and carrying the answer here keeps the rules
                    # for what gets skipped or merged in exactly one place;
                    # re-deriving them on the front-end would be a second copy
                    # to keep in step. JianpuRender ignores fields it does not
                    # know about, so this rides along harmlessly.
                    'ref': {'measure': measure_index, 'index': note_index},
                    # How the note is written, so the drawing shows what the
                    # text says (and what jianpu-ly prints). Left to itself
                    # the renderer re-derives all three from `pitch` with its
                    # own octave convention and spelling, and disagreed with
                    # the text on 5887 of 6980 notes in editor-workspace/ --
                    # an extra octave dot in every key but C, #5 drawn as b6.
                    'jianpuNumber': int(note.symbol),
                    'octaveDot': note.upper_dots - note.lower_dots,
                    'accidental': _ACCIDENTAL_CODE[note.accidental],
                }
                # Only when there is one: the renderer treats absent and empty
                # alike, and leaving the key out keeps the payload of a score
                # without dynamics (the overwhelming majority) unchanged.
                if note.dynamic:
                    entry['dynamic'] = note.dynamic
                # Both halves of a hairpin ride on the notes that carry them;
                # pairing them up is the renderer's job, exactly as it is
                # LilyPond's. An unpaired half is normal rather than an error
                # — it is what a half-typed crescendo looks like.
                if note.hairpin_start:
                    entry['hairpinStart'] = note.hairpin_start
                if note.hairpin_end:
                    entry['hairpinEnd'] = True
                if note.articulations:
                    entry['articulations'] = note.articulations
                notes.append(entry)
                sustained = entry

    numerator, denominator = _parse_time_sig(section.time_sig)
    out: dict = {
        'notes': notes,
        'slots': slots,
        # The score's real length in quarters, which is not what the notes add
        # up to: rests and everything after the last note are missing from
        # `notes` by design. The renderer infers length from the notes alone
        # and so draws nothing past the final one — an all-rest blank score
        # comes out as an empty staff, with no rests for a cursor to stand on.
        # Our fork of JianpuRender reads this to fill the tail (see its
        # jianpu_info.ts `totalLength`).
        'totalLength': float(at),
        # `key` is the relative-major pitch class, which is what the renderer
        # would map MIDI back to a digit with (only a fallback now: every
        # note carries its written form above) — but it is strictly less than the
        # header says. A minor key reduces to its relative major (`6=A` and
        # `1=C` both become 0), and a pitch class has no spelling (`1=Bb`
        # becomes 10, which reads back as A#). Rebuilding the caption from the
        # number therefore captions 23 of this project's 74 local scores wrongly.
        # `label` carries the header verbatim so the drawn caption is simply
        # what the file says; the fork falls back to rebuilding when it is absent.
        'keySignatures': [{
            'start': 0,
            'key': key_header_tonic_semitone(key_header),
            'label': key_header,
        }],
        'timeSignatures': [{'start': 0, 'numerator': numerator, 'denominator': denominator}],
        'tempos': [{'start': 0, 'qpm': tempo if tempo > 0 else DEFAULT_PLAYBACK_TEMPO}],
    }
    # A declared pickup: jianpu-ly counts the beats of the first measure back
    # from where a full bar would end, so beams there group as they do in the
    # PDF. Absent when there is none, so other payloads stay as they were.
    anacrusis = _anacrusis_quarters(section.time_sig)
    if anacrusis:
        out['anacrusis'] = anacrusis
    if tuplets:
        out['tuplets'] = [{key: t[key] for key in ('start', 'end', 'number')} for t in tuplets]
    if slurs:
        out['slurs'] = slurs
    lyrics = _section_lyrics(section, slots)
    if lyrics:
        out['lyrics'] = lyrics
    return out
