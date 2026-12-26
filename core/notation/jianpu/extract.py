# core/notation/jianpu/extract.py — Voice analysis and score extraction for Jianpu.
import logging as _logging
from collections.abc import Sequence
from typing import Optional

from music21 import chord as m21chord, dynamics as m21dynamics, expressions as m21expressions, key as m21key, layout as m21layout, note as m21note, spanner as m21spanner, stream, tempo as m21tempo

from ...config import ALLOWED_JIANPU_DURATIONS, JianpuNote
from ...utils import log_message
from .primitives import (
    DYNAMIC_MARKS,
    MAX_SANE_BARS,
    _QL_TO_ANACRUSIS_CODE,
    _format_key_header,
    infer_duration_dots,
    key_header_tonic_semitone,
    normalize_jianpu_duration,
    note_to_jianpu,
    split_duration_chunks,
)
from .measure import (
    _detect_trailing_rest_pickup,
    _parse_bar_units,
    clone_monophonic_element,
    repair_jianpu_measure,
)


def strip_grace_notes(score) -> int:
    """Remove grace notes from *score* in place and return how many were removed.

    Jianpu output has no grace-note notation, and the extractors treat every note
    as sounding: a grace note left in is laid out as an extra note and pushes the
    rest of its measure off the beat. music21's MIDI export mishandles them too (the
    first one sounds for a full beat and shifts everything after it; the rest are
    dropped), so the renderer strips them before writing either.
    """
    removed = 0
    for container in score.recurse(streamsOnly=True, includeSelf=True):
        for el in [e for e in container.notes if e.duration.isGrace]:
            container.remove(el)
            removed += 1
    return removed


def _move_fermatas_to_tie_starts(part) -> None:
    """Move a fermata on a held note's later part to where the note begins, in place.

    Jianpu writes the later parts as dashes, which carry no marks. Only the
    fermata moves: it holds the note's end wherever it is printed, while an
    accent or a wedge there says nothing about the note's beginning.
    """
    starts: dict[int, m21note.NotRest] = {}      # 音高 -> 正在延续的音
    for element in part.flatten().notes:
        if element.tie is None or not element.pitches:
            continue
        pitch = max(p.midi for p in element.pitches)
        if element.tie.type == 'start':
            starts[pitch] = element
            continue
        fermatas = [e for e in element.expressions if isinstance(e, m21expressions.Fermata)]
        if fermatas and pitch in starts:
            element.expressions = [e for e in element.expressions if e not in fermatas]
            starts[pitch].expressions.append(fermatas[0])


def _triplet_members(elements: list, measure_length: float) -> dict[int, tuple[float, bool]]:
    """The notes and rests of one voice's measure that are in triplets: id -> (written length, whether it ends one).

    Only triplets as written on a page: marked where they end in the score,
    filling a plain note value and inside the measure. One whose notes overlap
    has a misread rhythm, and there bracketing some of them would make the rest
    worse: it gives none. Nor does one that also has tuplets left unbracketed:
    those are rounded, and only a measure rounded as a whole comes out full.
    What is not returned is written as if there were no
    tuplets, like tuplets of other numbers.
    """
    tol = 0.01
    ordered = sorted((e for e in elements if e.duration.quarterLength > 0), key=lambda e: float(e.offset))
    end = 0.0
    for element in ordered:
        if float(element.offset) < end - tol:
            return {}
        end = float(element.offset) + float(element.duration.quarterLength)
    members: dict[int, tuple[float, bool]] = {}
    run: list = []
    for element in ordered:
        marks = element.duration.tuplets
        if len(marks) != 1 or (marks[0].numberNotesActual, marks[0].numberNotesNormal) != (3, 2):
            run = []
            continue
        if run and abs(float(run[-1].offset + run[-1].duration.quarterLength - element.offset)) > tol:
            run = []
        run.append(element)
        if marks[0].type in ('stop', 'startStop'):
            written = [float(e.duration.quarterLength * 3 / 2) for e in run]
            if (len(run) > 1 and element.offset + element.duration.quarterLength <= measure_length + tol
                    and all(w in ALLOWED_JIANPU_DURATIONS for w in written)
                    and sum(written) / 3 in ALLOWED_JIANPU_DURATIONS and not infer_duration_dots(sum(written) / 3)):
                for e, length in zip(run, written, strict=True):
                    members[id(e)] = (length, e is run[-1])
            run = []
    rounded = any(e.duration.tuplets and id(e) not in members and e.offset < measure_length - tol for e in ordered)
    return {} if rounded else members


def _canonical_offset(seen: dict[int, float], offset: float) -> float:
    """Collapse float-epsilon variants of one musical onset onto a single dict key.

    by_offset 用 float 直接做字典键时，三连音类 offset（1/3 等无限小数）经不同
    计算路径产生的浮点误差变体会把"同一位置"分裂成两个键，绕过所有 tol 容差。
    这里按 1/64 音符网格（QL×16 取整）判定身份，返回该网格首次出现的**原始**
    offset——量化只用于去重，不用于时值运算：三连音 1/3 若被吸附到 5/16，
    下游 `next_offset - offset` 会把时值改写成附点十六分，musically 错误。
    """
    return seen.setdefault(round(offset * 16), offset)


def _get_voice_ids_in_part(part) -> list[str]:
    """Return sorted voice IDs that contain significant non-rest content.

    A voice is significant — and warrants its own jianpu polyphony track — when:
      1. it has actual notes in at least 2 distinct measures (the original guard
         against single-measure harmony chords triggering multi-voice extraction), AND
      2. it is either the most prolific voice in the part (always kept), OR
         it meets the secondary-voice significance test (see below).

    Secondary-voice significance test (both of the following must be true):
      a. note count >= 10 % of the primary voice's note count, AND
      b. EITHER note count >= 8 (the original guard against 2-measure OMR stray voices)
         OR the voice spans at least 4 distinct measures.

    Rationale for the OR branch: OMR stray voices typically appear in exactly 2
    (occasionally 3) consecutive measures with a handful of notes.  A voice spread
    across 4 or more measures — even with fewer than 8 total notes — is far more
    likely to be a genuine polyphonic voice (e.g. a later-entering canon voice that
    is only sparsely tagged with voice numbers in the MusicXML) than an OMR artefact.
    The 10 % floor prevents near-empty one-off notes from being promoted regardless.
    """
    voice_stats: dict[str, tuple[int, int]] = {}  # vid -> (measure_count, note_count)
    for measure in part.getElementsByClass(stream.Measure):
        for voice in measure.voices:
            n_notes = sum(1 for e in voice.flatten().notes if isinstance(e, m21note.Note))
            if n_notes > 0:
                vid = str(voice.id)
                m_count, prev = voice_stats.get(vid, (0, 0))
                voice_stats[vid] = (m_count + 1, prev + n_notes)

    candidates = [vid for vid, (m_count, _) in voice_stats.items() if m_count >= 2]
    if len(candidates) <= 1:
        return sorted(candidates)

    primary_vid = max(candidates, key=lambda v: voice_stats[v][1])
    primary_notes = voice_stats[primary_vid][1]
    return sorted(
        vid for vid in candidates
        if vid == primary_vid
        or (
            voice_stats[vid][1] >= primary_notes * 0.10
            and (voice_stats[vid][1] >= 8 or voice_stats[vid][0] >= 4)
        )
    )


def _secondary_voice_overlaps_primary(
    part, primary_vid: str, secondary_vid: str, overlap_threshold: float = 0.5
) -> bool:
    """Return True when the secondary voice is likely OMR false-polyphony.

    For each non-rest note in the secondary voice, checks whether its onset falls
    *strictly inside* the duration span of any primary-voice note in the same measure
    (i.e. p_start < onset < p_end).  Notes that start simultaneously with a primary
    note (chords) or exactly at the primary note's end are intentionally excluded.

    If the fraction of such "inside" notes exceeds *overlap_threshold* the secondary
    voice is treated as a duplicate detection artifact rather than genuine counterpoint,
    and the caller should skip it to prevent visual number overlap in the jianpu output.
    """
    total = 0
    inside = 0
    for measure in part.getElementsByClass(stream.Measure):
        v_list = list(measure.voices)
        if not v_list:
            continue
        v1 = next((v for v in v_list if str(v.id) == primary_vid), None)
        v2 = next((v for v in v_list if str(v.id) == secondary_vid), None)
        if v1 is None or v2 is None:
            continue
        # 主声部非休止符元素的时值区间 (onset, onset+dur)
        p_spans: list[tuple[float, float]] = [
            (float(el.offset), float(el.offset) + float(el.duration.quarterLength or 0.25))
            for el in v1.flatten().notesAndRests
            if isinstance(el, (m21note.Note, m21chord.Chord))
        ]
        for el in v2.flatten().notesAndRests:
            if not isinstance(el, (m21note.Note, m21chord.Chord)):
                continue
            total += 1
            onset = float(el.offset)
            # 严格落在主声部音符时值内部（不含同时起音和恰好在结束点的情形）
            if any(p_start < onset < p_end for p_start, p_end in p_spans):
                inside += 1
    return total > 0 and (inside / total) >= overlap_threshold


def _extract_part_repeat_barlines(part) -> dict[int, dict[str, bool]]:
    """Return {measure_index: {'start': bool, 'end': bool}} for measures with repeat barlines.

    'start' — measure's left barline is a start-repeat (⌃|:)
    'end'   — measure's right barline is an end-repeat (:|)
    """
    try:
        from music21 import bar as m21bar
    except ImportError:
        return {}

    result: dict[int, dict[str, bool]] = {}
    measures = list(part.getElementsByClass('Measure'))
    if len(measures) > MAX_SANE_BARS:
        measures = measures[:MAX_SANE_BARS]

    for i, measure in enumerate(measures):
        lb = getattr(measure, 'leftBarline', None)
        rb = getattr(measure, 'rightBarline', None)
        has_start = isinstance(lb, m21bar.Repeat) and getattr(lb, 'direction', None) == 'start'
        has_end   = isinstance(rb, m21bar.Repeat) and getattr(rb, 'direction', None) == 'end'
        if has_start or has_end:
            result[i] = {'start': has_start, 'end': has_end}

    # Validate: drop repeat sections that span too few notes (likely Audiveris false positives).
    # Pair each start-repeat measure with the nearest following end-repeat measure;
    # if the section contains fewer than 4 non-rest notes, discard the entire pair.
    _MIN_NOTES = 4
    starts = sorted(mi for mi, f in result.items() if f.get('start'))
    ends   = sorted(mi for mi, f in result.items() if f.get('end'))
    _used_ends: set[int] = set()
    _drop: set[int] = set()
    for _s in starts:
        _e = next((x for x in ends if x >= _s and x not in _used_ends), None)
        if _e is not None:
            _used_ends.add(_e)
            _note_count = sum(
                1 for _mi in range(_s, min(_e + 1, len(measures)))
                for _el in measures[_mi].flatten().notesAndRests
                if not getattr(_el, 'isRest', True)
            )
            if _note_count < _MIN_NOTES:
                _drop.add(_s)
                _drop.add(_e)
    for _mi in _drop:
        result.pop(_mi, None)

    return result


def _extract_part_volta_brackets(part) -> list[dict]:
    """Return the volta (1./2. ending) brackets of *part*, as measure ranges.

    ``[{'number': '1', 'first': 41, 'last': 44}, ...]`` — measure indices are
    0-based, matching ``_extract_part_repeat_barlines``.

    MusicXML writes a volta as a ``<ending type="start">`` / ``type="stop">``
    pair; music21 turns each pair into one ``RepeatBracket`` spanner. Until
    now nothing read them, so every 1./2. bracket in an OMR result was dropped
    on the floor with no warning — the repeat *barlines* came through (they
    live on ``leftBarline``/``rightBarline``, which the sibling function does
    read) but the brackets telling you which bar to take on each pass did not.

    A list of ranges, not a measure-keyed dict: a bracket is a span, two of
    them cannot be keyed by one measure, and a list also sidesteps the JSON
    string-key round-trip that ``repeat_barlines`` has to undo by hand.
    """
    try:
        from music21 import spanner as m21spanner
    except ImportError:
        return []  # pragma: no cover - music21 is always present in the app runtime

    measures = list(part.getElementsByClass('Measure'))
    if len(measures) > MAX_SANE_BARS:
        measures = measures[:MAX_SANE_BARS]
    index_of = {id(m): i for i, m in enumerate(measures)}

    out: list[dict] = []
    for bracket in part.getElementsByClass(m21spanner.RepeatBracket):
        # **getFirst()/getLast(), not getSpannedElements()**: a RepeatBracket
        # holds only its endpoints, so a 4-measure bracket arrives as 2
        # elements. Iterating the spanned list as "the measures covered" would
        # silently drop the middle of every bracket longer than two bars
        # (measured: Do_You_Hear_the_People_Sing's first bracket spans 41-44
        # and holds exactly 2 elements).
        first_m, last_m = bracket.getFirst(), bracket.getLast()
        first = index_of.get(id(first_m))
        last = index_of.get(id(last_m))
        if first is None or last is None:
            continue                      # outside the sane-bars cap, or detached
        if last < first:
            first, last = last, first
        number = str(getattr(bracket, 'number', '') or '').strip()
        if not number:
            continue                      # an unnumbered bracket has nothing to print
        out.append({'number': number, 'first': first, 'last': last})

    out.sort(key=lambda b: (b['first'], b['number']))
    return out


def _extract_part_dynamics(part) -> dict[int, list[tuple[float, str]]]:
    """Return the dynamic marks of *part*: measure index -> [(offset, mark), ...].

    Measure *index* (0-based, positional), not the printed measure number: a
    pickup bar is numbered 0 and OMR output sometimes skips numbers, while the
    jianpu measure list is built by walking the same sequence positionally.
    Offsets are quarter lengths from the start of their measure, sorted.

    Only the 22 marks LilyPond defines are kept. jianpu-ly passes any
    backslash word straight through to LilyPond, so letting an unrecognised
    one out would turn into a LilyPond error, and the editor's parser would
    refuse to open the file -- the same whitelist rule as stage 6.1a.
    """
    found: dict[int, list[tuple[float, str]]] = {}
    try:
        measure_streams = list(part.getElementsByClass(stream.Measure))
    except Exception:
        return found
    for idx, measure in enumerate(measure_streams):
        marks: list[tuple[float, str]] = []
        for element in measure.recurse().getElementsByClass(m21dynamics.Dynamic):
            value = str(getattr(element, 'value', '') or '').strip()
            if value not in DYNAMIC_MARKS:
                log_message(
                    f'[jianpu] 第 {idx + 1} 小节的力度记号 "{value}" 不在 LilyPond 的记号表里，已跳过',
                    _logging.DEBUG,
                )
                continue
            try:
                offset = float(element.getOffsetInHierarchy(measure))
            except Exception:
                offset = float(getattr(element, 'offset', 0.0) or 0.0)
            marks.append((offset, value))
        if marks:
            marks.sort(key=lambda pair: pair[0])
            found[idx] = marks
    return found


def _attach_dynamics_to_measures(measures: list[list[JianpuNote]],
                                 dynamics_by_measure: dict[int, list[tuple[float, str]]]) -> None:
    """Put each mark on the note that sounds it, editing *measures* in place.

    Run on the finished measure list, so the offsets are the ones the text will
    actually have (repair_jianpu_measure may have trimmed or padded).

    A mark landing between two notes goes on the **later** one, and one left
    over past the last note of its measure moves to the first note of the next
    measure. That is what LilyPond itself does with a dynamic that has no note
    before it -- pixel-verified, see tests/test_jianpu_dynamics.py's header --
    so the text says what the page will show. A note that already carries a
    mark keeps it: LilyPond discards the second one, and the editor's parser
    rejects a file that writes two on one note.
    """
    if not dynamics_by_measure:
        return
    tol = 0.01
    carried: list[str] = []          # marks pushed past the end of their measure
    for idx, notes in enumerate(measures):
        pending = [(0.0, value) for value in carried]
        carried = []
        pending.extend(dynamics_by_measure.get(idx, ()))
        if not pending:
            continue
        starts: list[float] = []
        running = 0.0
        for note in notes:
            starts.append(running)
            running += float(note.quarters)
        for offset, value in pending:
            target = next((i for i, start in enumerate(starts) if start >= offset - tol), None)
            if target is None:
                carried.append(value)
                continue
            if notes[target].dynamic:
                log_message(
                    f'[jianpu] 第 {idx + 1} 小节同一个音符上有两个力度记号，'
                    f'保留先出现的 "{notes[target].dynamic}"，丢弃 "{value}"',
                    _logging.DEBUG,
                )
                continue
            notes[target].dynamic = value
    for value in carried:
        log_message(
            f'[jianpu] 末尾的力度记号 "{value}" 后面已没有音符可附着，已丢弃',
            _logging.DEBUG,
        )


def _attach_slurs(measures: list[list[JianpuNote]], part, voice_id: Optional[str] = None) -> None:
    """Put *part*'s slurs on the notes of *measures*, both ends or neither.

    An end is found by the note sounding there and its pitch, and the slur goes
    to the voice it begins in (*voice_id*; None: any). An end on a held note goes
    to where the note began. Left out: a slur around or across a shorter one, and
    one with a syllable after its first note, which jianpu-ly has no way to write.
    """
    # stripTies 会把音符另放进它自己的小节，所以从小节往下找，不从音符往上问
    where: dict[int, tuple[int, float]] = {}      # 音符 -> (小节, 小节内位置)
    own: set[int] = set()      # 本声部的音符
    for i, measure in enumerate(part.getElementsByClass(stream.Measure)):
        for voice in list(measure.voices) or [measure]:
            for element in voice.recurse().notes:
                where[id(element)] = i, float(element.getOffsetInHierarchy(measure))
                if voice is measure or voice_id in (None, str(voice.id)):
                    own.add(id(element))
    written = [note for measure in measures for note in measure]
    spans: list[list[tuple[float, float, int]]] = []      # 每小节各音的 (起点, 终点, written 里的下标)
    k = 0
    for measure in measures:
        end = 0.0
        spans.append([])
        for note in measure:
            start, end = end, end + float(note.quarters)
            spans[-1].append((start, end, k))
            k += 1

    def find(element) -> int | None:
        index, offset = where.get(id(element), (len(measures), 0.0))
        if index >= len(measures):
            return None
        i = next((k for start, end, k in spans[index] if start <= offset + 0.01 < end), None)
        while i and written[i].symbol == '-':
            i -= 1
        return i if i is not None and written[i].midi in {p.midi for p in element.pitches} else None

    pairs: list[tuple[int, int]] = []
    for slur in part.recurse().getElementsByClass(m21spanner.Slur):
        if id(slur.getFirst()) not in own:
            continue
        first, last = find(slur.getFirst()), find(slur.getLast())
        if first is not None and last is not None and first < last:
            pairs.append((first, last))
    # 短的优先：语料里套在外面的长线多半是 OMR 把两条线的头尾配错了
    kept: list[tuple[int, int]] = []
    for first, last in sorted(pairs, key=lambda pair: pair[1] - pair[0]):
        if (any(first < b and a < last for a, b in kept)
                or any(note.lyrics for note in written[first + 1:last + 1])):
            continue
        written[first].slur_start = written[last].slur_end = True
        kept.append((first, last))


def _rescue_dynamics_from_lyrics(measures: list[list[JianpuNote]]) -> None:
    """Turn a lyric syllable that is really a dynamic back into a mark.

    OMR reads the dynamic printed under a staff as a lyric now and then. On the
    local corpus that is 3 files of 40 -- Bakamitai's ``mf``, Sunset_Waltz's
    ``PP``, Somnus's ``mf`` -- and in two of them it is the *only* lyric in the
    file, so the whole ``L:`` line exists to print the mark as a word under one
    note. Without this the mark is both in the wrong place and in the wrong
    role, and no amount of reading ``<dynamics>`` finds it: it never was one.

    Only a standalone syllable qualifies. One hyphenated to the next, or one
    continuing the previous, is part of a word (``mf-`` in "mf-ter" would be
    absurd, but the guard costs nothing and the corpus cannot prove a negative).
    Case is ignored because the text comes from OCR -- 'PP' for 'pp' -- and the
    mark is stored in LilyPond's own spelling. A note that already carries a
    mark is left alone: there the lyric is evidence of something else, and
    guessing which of the two to keep is worse than printing what was read.
    """
    canonical = {mark.lower(): mark for mark in DYNAMIC_MARKS}
    notes = [note for measure in measures for note in measure]
    for idx, note in enumerate(notes):
        if note.dynamic or not note.lyrics:
            continue
        for verse, (text, hyphenated) in list(note.lyrics.items()):
            if hyphenated:
                continue
            mark = canonical.get(text.strip().lower())
            if mark is None:
                continue
            # 前一个带本段歌词的音符若把音节连过来，这里就是一个词的后半截。
            previous = next(
                (notes[j].lyrics[verse] for j in range(idx - 1, -1, -1) if verse in notes[j].lyrics),
                None,
            )
            if previous is not None and previous[1]:
                continue
            note.dynamic = mark
            del note.lyrics[verse]
            log_message(f'[jianpu] 歌词里的 "{text}" 认作力度记号 \\{mark}', _logging.DEBUG)
            break


def score_tempos(score) -> tuple[int, list[dict]]:
    """The tempo *score* opens with, in quarters a minute (0: none printed), and those that take
    over later, as ``JianpuSection.changes``. A mark inside a measure counts from its start;
    of several, the last. What follows the opening one in the first measure counts from the second.

    When more than a quarter of the measures change it, it is a performance's timing (an
    imported MIDI file), not notation: then only the opening tempo is kept.
    """
    at: dict[int, int] = {}
    count = 0
    for part in score.parts or [score]:
        measures = list(part.getElementsByClass(stream.Measure))
        count = max(count, len(measures))
        for index, measure in enumerate(measures):
            found = [round(mark.getQuarterBPM()) for mark in measure.recurse().getElementsByClass(m21tempo.MetronomeMark)
                     if mark.number and not mark.numberImplicit]
            found = [qpm for qpm in found if qpm > 0]
            if found and index not in at:
                at[index] = found[-1] if index else found[0]
                if not index and len(found) > 1:
                    at[1] = found[-1]
    opening = in_force = at.pop(0, 0)
    changes: list[dict] = []
    for index, qpm in sorted(at.items()):
        if qpm != in_force:
            in_force = qpm
            changes.append({'at': index, 'token': f'4={qpm}'})
    return opening, changes if len(changes) * 4 <= count else []


def part_changes(part, key_header: str) -> list[dict]:
    """The meters and keys that take over inside *part*, as ``JianpuSection.changes``.

    *key_header* is the key the score opens in; a signature that does not name its
    mode keeps that of the key before.

    Two kinds of misreading are left out, both seen in the scores we have: a meter
    as long as the one before (16/16 for 4/4), and a key that holds for exactly one
    printed line, whose signature was misread on that line alone.
    """
    measures = list(part.getElementsByClass(stream.Measure))
    lines = [0, *(i for i, m in enumerate(measures) if i and any(
        layout.isNew for layout in m.getElementsByClass((m21layout.SystemLayout, m21layout.PageLayout))))]
    one_line = set(zip(lines, lines[1:], strict=False))
    keys = [(i, m.keySignature) for i, m in enumerate(measures) if i and m.keySignature]
    changes: list[dict] = []
    for (index, key), following in zip(keys, [*(i for i, _ in keys[1:]), None], strict=False):
        if (index, following) in one_line:
            continue
        if not isinstance(key, m21key.Key):
            key = key.asKey('minor' if key_header.startswith('6') else 'major')
        header = _format_key_header(key.tonic, key.mode)
        if header != key_header:
            key_header = header
            changes.append({'at': index, 'token': header})
    first = part.recurse().getElementsByClass('TimeSignature').first()
    bar = _parse_bar_units(first.ratioString if first else '4/4')
    for index, measure in enumerate(measures):
        meter = measure.timeSignature
        if index and meter and _parse_bar_units(meter.ratioString) != bar:
            bar = _parse_bar_units(meter.ratioString)
            changes.append({'at': index, 'token': meter.ratioString})
    return sorted(changes, key=lambda change: change['at'])


def extract_jianpu_measures(score, key_tonic_semitone: int = 0,
                             _part=None, _voice_id: str = '1',
                             _multi_voice_mode: bool = False,
                             _is_primary_voice: bool = True,
                             changes: Sequence[dict] = ()) -> tuple[list[list[JianpuNote]], str]:
    """
    Extract jianpu measure list and time signature from a music21 score.
    Merges polyphony by offset; fills gaps and overflows with rests at bar boundaries.

    Parameters
    ----------
    _part              : If provided, use this Part stream directly instead of score.parts[0].
    _voice_id          : Which voice ID to extract when a measure contains multiple voices.
                         Defaults to '1' (main melody).
    _multi_voice_mode  : When True (multi-voice extraction), a measure that lacks the
                         requested voice emits a whole-measure rest instead of falling
                         back to another voice's content.  This prevents secondary voices
                         from duplicating the primary melody in monophonic measures.
    _is_primary_voice  : When *_multi_voice_mode* is True, the primary voice still gets the
                         flat measure content when the measure has no explicit voice
                         containers.  Secondary voices (``_is_primary_voice=False``) emit
                         rests in such measures.
    changes            : The meters and keys that take over on the way, see part_changes().
    """
    part = _part if _part is not None else (score.parts[0] if score.parts else score.flatten())
    _move_fermatas_to_tie_starts(part)
    time_signature = '4/4'
    nominal_measure_length = 4.0
    time_sig = part.recurse().getElementsByClass('TimeSignature')
    if time_sig:
        time_signature = time_sig[0].ratioString
        nominal_measure_length = float(getattr(time_sig[0].barDuration, 'quarterLength', 4.0) or 4.0)

    measures: list[list[JianpuNote]] = []
    measure_streams = list(part.getElementsByClass(stream.Measure))
    if not measure_streams:
        fallback_notes = [note_to_jianpu(element, key_tonic_semitone) for element in part.flatten().notesAndRests]
        return ([fallback_notes] if fallback_notes else []), time_signature

    if len(measure_streams) > MAX_SANE_BARS:
        log_message(
            f'[jianpu] 注意：MusicXML 包含 {len(measure_streams)} 个小节（超过安全限制 {MAX_SANE_BARS}），'
            f'可能是 OMR 解析异常。将截尾处理前 {MAX_SANE_BARS} 个小节。',
            _logging.WARNING,
        )
        measure_streams = measure_streams[:MAX_SANE_BARS]

    # ── Pickup (anacrusis / 弱起) detection ───────────────────────────────────
    # A pickup measure has paddingLeft > 0 in music21 (ported from MusicXML's implicit="yes").
    # Actual pickup duration = nominal_measure_length - paddingLeft.
    _first_measure_length_override: Optional[float] = None
    _first_m = measure_streams[0]
    _padding_left = float(getattr(_first_m, 'paddingLeft', 0.0) or 0.0)
    if _padding_left > 0.01 and _padding_left < nominal_measure_length - 0.01:
        _actual_pickup = nominal_measure_length - _padding_left
        _closest_ql = min(_QL_TO_ANACRUSIS_CODE, key=lambda q: abs(q - _actual_pickup))
        if abs(_closest_ql - _actual_pickup) < 0.25:
            time_signature = f'{time_signature},{_QL_TO_ANACRUSIS_CODE[_closest_ql]}'
            _first_measure_length_override = _closest_ql
    # Fallback: detect pickup from trailing-rest pattern (implicit="no" but notes+filler-rest)
    if _first_measure_length_override is None:
        _fallback_ql = _detect_trailing_rest_pickup(_first_m, nominal_measure_length)
        if _fallback_ql is not None:
            time_signature = f'{time_signature},{_QL_TO_ANACRUSIS_CODE[_fallback_ql]}'
            _first_measure_length_override = _fallback_ql

    tol = 0.01
    for _m_idx, measure in enumerate(measure_streams):
        for change in changes:
            if change['at'] != _m_idx:
                continue
            if '=' in change['token']:
                key_tonic_semitone = key_header_tonic_semitone(change['token'])
            else:
                nominal_measure_length = _parse_bar_units(change['token']) / 16
        if _m_idx == 0 and _first_measure_length_override is not None:
            measure_length = _first_measure_length_override
        else:
            measure_length = nominal_measure_length or float(getattr(measure.barDuration, 'quarterLength', 4.0) or 4.0)
        by_offset: dict[float, list[object]] = {}
        _offset_seen: dict[int, float] = {}  # 1/64 网格 → 首见原始 offset（P1-4 去重）

        # 合并同小节延音线（cross-measure tie-stop 音符在本小节内无对应 start，
        # stripTies 会保留其时值不变；仅合并同小节内的 start→stop 对）
        try:
            measure_src = measure.stripTies(retainContainers=True)
        except Exception:
            measure_src = measure

        # 简谱为单声部格式；使用 _voice_id 参数选取目标声部。
        # 单声部模式下 _voice_id='1'，多声部渲染时由调用方传入具体 ID。
        _voices = list(measure_src.voices)
        if _voices:
            _matching_voice = next((v for v in _voices if str(v.id) == _voice_id), None)
            if _matching_voice is not None:
                _flat_all = list(_matching_voice.flatten().notesAndRests)
            elif _multi_voice_mode:
                # Multi-voice mode: this voice doesn't exist in this measure → whole-measure rest.
                # Do NOT fall back to another voice's content.
                _flat_all = []
            else:
                # Single-voice mode fallback: pick the voice with the most non-rest notes.
                # music21 sometimes places a rest-only Voice container alongside other voices
                # that hold the actual notes (e.g. when an OMR-tagged sub-voice steals the
                # measure's content from the nominal main voice); falling back to _voices[0]
                # in that case would silently drop all real notes for the measure.
                _best_voice = max(
                    _voices,
                    key=lambda v: sum(
                        1 for e in v.flatten().notes if isinstance(e, m21note.Note)
                    ),
                )
                _flat_all = list(_best_voice.flatten().notesAndRests)
        else:
            if _multi_voice_mode and not _is_primary_voice:
                # No voice containers in this measure + secondary voice.
                # HOMR sometimes encodes 2-voice polyphony with <chord/> tags instead of
                # separate <voice> containers.  When chord objects exist, the lower pitch
                # belongs to the secondary voice; recover those notes rather than emitting
                # a whole-measure rest.  Single notes (no chord sibling) belong solely to
                # the primary voice and are left alone.
                _chord_lowers: list[m21note.Note] = []
                for _el in measure_src.flatten().notesAndRests:
                    if isinstance(_el, m21chord.Chord) and len(_el.pitches) >= 2:
                        _lower_p = min(_el.pitches, key=lambda p: p.midi)
                        _lower_n = m21note.Note(_lower_p)
                        _lower_n.duration.quarterLength = float(_el.duration.quarterLength or 0.25)
                        _lower_n.offset = float(_el.offset)
                        _chord_lowers.append(_lower_n)
                _flat_all = _chord_lowers  # remains [] when no chords → whole-measure rest
            else:
                _flat_all = list(measure_src.flatten().notesAndRests)

        triplets = _triplet_members(_flat_all, measure_length)
        for element in _flat_all:
            offset = _canonical_offset(_offset_seen, float(element.offset))
            if offset >= measure_length - tol:
                continue
            # 跨小节 tie-stop/continue：上一小节 tie-start 音符在本小节内的延续。
            # 渲染为延音 dash（'-'），而非独立音符或休止符。
            _tie = getattr(element, 'tie', None)
            if _tie is not None and _tie.type in ('stop', 'continue'):
                available = max(measure_length - offset, 0.125)
                written, ends = triplets.get(id(element), (0.0, False))
                cont_dur = written or normalize_jianpu_duration(
                    min(float(element.duration.quarterLength or 1.0), available)
                )
                cont = JianpuNote(
                    symbol='-',
                    accidental='',
                    upper_dots=0,
                    lower_dots=0,
                    duration=cont_dur,
                    duration_dots=infer_duration_dots(cont_dur),
                    midi=None,
                    is_rest=False,
                    tuplet=3 if written else 0,
                    tuplet_end=ends,
                )
                existing = by_offset.get(offset)
                if existing is None:
                    by_offset[offset] = [cont]
                else:
                    existing.append(cont)
                continue
            available = max(measure_length - offset, 0.125)
            if id(element) in triplets:
                written, ends = triplets[id(element)]
                candidate = note_to_jianpu(clone_monophonic_element(element, written), key_tonic_semitone)
                candidate.tuplet, candidate.tuplet_end = 3, ends
            else:
                candidate = clone_monophonic_element(element, min(float(element.duration.quarterLength or 0.25), available))
            existing = by_offset.get(offset)
            if existing is None:
                by_offset[offset] = [candidate]
            else:
                existing.append(candidate)

        if not by_offset:
            rest = m21note.Rest()
            rest.duration.quarterLength = measure_length
            measures.append(repair_jianpu_measure([note_to_jianpu(rest, key_tonic_semitone)], measure_length))
            continue

        offsets = sorted(by_offset.keys())
        current_offset = 0.0
        measure_notes: list[JianpuNote] = []

        for idx, offset in enumerate(offsets):
            if current_offset >= measure_length - tol:
                break
            if offset > current_offset + tol:
                gap = min(offset - current_offset, measure_length - current_offset)
                for piece in split_duration_chunks(gap):
                    rest_piece = m21note.Rest()
                    rest_piece.duration.quarterLength = piece
                    measure_notes.append(note_to_jianpu(rest_piece, key_tonic_semitone))
                    current_offset += piece

            next_offset = offsets[idx + 1] if idx + 1 < len(offsets) else measure_length
            next_offset = min(next_offset, measure_length)
            element_end = offset
            for element in by_offset[offset]:
                if isinstance(element, JianpuNote):
                    measure_notes.append(element)
                    element_end = max(element_end, offset + float(element.quarters))
                else:
                    jn = note_to_jianpu(element, key_tonic_semitone)
                    measure_notes.append(jn)
                    element_end = max(element_end, offset + jn.duration)
            # 填充音符实际结束位置到下一个音符开始位置之间的空白（OMR 漏标休止符的常见情形）
            if element_end < next_offset - tol:
                gap = min(next_offset - element_end, measure_length - element_end)
                for piece in split_duration_chunks(gap):
                    rest_piece = m21note.Rest()
                    rest_piece.duration.quarterLength = piece
                    measure_notes.append(note_to_jianpu(rest_piece, key_tonic_semitone))
            current_offset = next_offset

        if current_offset < measure_length - tol:
            rest = m21note.Rest()
            rest.duration.quarterLength = normalize_jianpu_duration(measure_length - current_offset)
            measure_notes.append(note_to_jianpu(rest, key_tonic_semitone))

        measures.append(repair_jianpu_measure(measure_notes, measure_length))

    # Dynamics belong to the staff, not to one voice: attaching them to every
    # voice of a polyphonic part would print the same mark two to four times.
    if _is_primary_voice:
        _attach_dynamics_to_measures(measures, _extract_part_dynamics(part))
    # The rescue runs for every voice, unlike the line above: a misread mark is
    # a lyric on one particular note, so it belongs to whichever voice owns it.
    _rescue_dynamics_from_lyrics(measures)
    _attach_slurs(measures, part, _voice_id if _multi_voice_mode else None)

    return measures, time_signature


def extract_strict_jianpu_measures(score, key_tonic_semitone: int = 0,
                                    _part=None) -> tuple[list[list[JianpuNote]], str]:
    """
    Extract jianpu measures by re-slicing all notes strictly by bar length,
    ignoring the score's own Measure objects.

    Parameters
    ----------
    _part : If provided, use this Part stream directly instead of score.parts[0].
            All voices are merged (flattened) — use extract_jianpu_measures with
            _voice_id for per-voice extraction.

    Dynamics are *not* carried over here. This path re-slices the notes by bar
    length and ignores the score's own measures, so a source measure index no
    longer identifies an output measure — the same reason the caller drops the
    repeat barlines and volta brackets when it falls back to this function.
    """
    part = _part if _part is not None else (score.parts[0] if score.parts else score.flatten())
    _move_fermatas_to_tie_starts(part)
    # 合并延音线：同小节 start→stop 对合并为单音符；跨小节 tie 的合并音符由
    # append_element_chunks 正确跨 bar 拆分，因此用 retainContainers=True 即可。
    try:
        part = part.stripTies(retainContainers=True)
    except Exception:
        pass
    time_signature = '4/4'
    bar_length = 4.0
    time_sig = part.recurse().getElementsByClass('TimeSignature')
    if time_sig:
        time_signature = time_sig[0].ratioString
        bar_length = float(getattr(time_sig[0].barDuration, 'quarterLength', 4.0) or 4.0)

    max_score_offset = MAX_SANE_BARS * bar_length  # hard ceiling on note offsets

    # ── Pickup (anacrusis / 弱起) detection ───────────────────────────────────
    _first_pickup_ql: Optional[float] = None
    _trailing_rest_pickup = False  # was pickup inferred from trailing-rest pattern?
    _m_list = list(part.getElementsByClass(stream.Measure))
    if _m_list:
        _pl = float(getattr(_m_list[0], 'paddingLeft', 0.0) or 0.0)
        if _pl > 0.01 and _pl < bar_length - 0.01:
            _act = bar_length - _pl
            _closest = min(_QL_TO_ANACRUSIS_CODE, key=lambda q: abs(q - _act))
            if abs(_closest - _act) < 0.25:
                time_signature = f'{time_signature},{_QL_TO_ANACRUSIS_CODE[_closest]}'
                _first_pickup_ql = _closest
    # Fallback: detect pickup from trailing-rest pattern (implicit="no" but notes+filler-rest)
    if _first_pickup_ql is None and _m_list:
        _fallback_ql = _detect_trailing_rest_pickup(_m_list[0], bar_length)
        if _fallback_ql is not None:
            time_signature = f'{time_signature},{_QL_TO_ANACRUSIS_CODE[_fallback_ql]}'
            _first_pickup_ql = _fallback_ql
            _trailing_rest_pickup = True

    by_offset: dict[float, object] = {}
    _offset_seen: dict[int, float] = {}  # 1/64 网格 → 首见原始 offset（P1-4 去重）
    for element in part.flatten().notesAndRests:
        offset = _canonical_offset(_offset_seen, float(element.offset))
        if offset < 0 or offset >= max_score_offset:
            continue
        candidate = clone_monophonic_element(element, float(element.duration.quarterLength or 0.25))
        existing = by_offset.get(offset)
        if existing is None:
            by_offset[offset] = candidate
        elif isinstance(existing, m21note.Rest) and not isinstance(candidate, m21note.Rest):
            by_offset[offset] = candidate
        elif isinstance(existing, m21note.Note) and isinstance(candidate, m21note.Note) and candidate.pitch.midi > existing.pitch.midi:
            by_offset[offset] = candidate

    # For trailing-rest pickups: rebuild by_offset so that the layout matches
    # what append_element_chunks expects (identical to the implicit="yes" case).
    # Remove filler rests in [pickup_ql, bar_length) and shift all notes at
    # offset >= bar_length by -(bar_length - pickup_ql), so bar 1 starts
    # immediately after the pickup with no silent gap.
    if _trailing_rest_pickup and _first_pickup_ql is not None:
        _shift = bar_length - _first_pickup_ql
        _adjusted: dict[float, object] = {}
        for _off, _elem in by_offset.items():
            if _first_pickup_ql <= _off < bar_length:
                continue  # skip filler rests / elements
            elif _off >= bar_length:
                _adjusted[_off - _shift] = _elem  # shift into correct position
            else:
                _adjusted[_off] = _elem  # keep pickup notes as-is
        by_offset = _adjusted

    offsets = sorted(by_offset.keys())
    if not offsets:
        return [], time_signature

    # 警告：如果最大 offset 超过合理上限
    if offsets[-1] >= max_score_offset * 0.5 and offsets[-1] > bar_length * 30:
        log_message(
            f'[jianpu] 注意：MusicXML 中最大音符偏移量为 {offsets[-1]:.1f} 拍'
            f'（约 {offsets[-1] / bar_length:.0f} 小节），可能是 OMR 解析异常。',
            _logging.WARNING,
        )

    measures: list[list[JianpuNote]] = []
    current_measure: list[JianpuNote] = []
    current_pos = 0.0
    tol = 0.01

    def append_element_chunks(element_template, total_duration: float) -> None:
        """Split an element across bar boundaries and append chunks to the current measure."""
        nonlocal current_measure, current_pos, measures
        remaining = total_duration
        begun = False
        while remaining > tol:
            # 安全检查：超过小节上限时提前退出
            if len(measures) >= MAX_SANE_BARS:
                return
            # 弱起小节：第一小节的边界是 _first_pickup_ql，后续小节按 bar_length 推进
            if not measures and _first_pickup_ql:
                capacity = _first_pickup_ql - current_pos
            elif _first_pickup_ql:
                pos_in_bar = (current_pos - _first_pickup_ql) % bar_length
                capacity = bar_length - pos_in_bar if pos_in_bar > tol else bar_length
            else:
                pos_in_bar = current_pos % bar_length
                capacity = bar_length - pos_in_bar if pos_in_bar > tol else bar_length
            piece_total = min(remaining, max(capacity, 0.0))
            if piece_total <= tol:
                # 容量耗尽但仍有剩余（理论上仅弱起边界浮点漂移时出现）。
                # 旧行为靠 split_duration_chunks(0)→[0.125] 的假音符推进位置，
                # 生成整片垃圾直到 MAX_SANE_BARS；split 改返回 [] 后若不显式
                # 退出，remaining 永不减少会原地死循环。丢弃该元素剩余时值。
                log_message(
                    f'[jianpu] append_element_chunks: 小节容量耗尽仍剩 {remaining:.3f} 拍，'
                    '已丢弃该元素剩余时值（疑似弱起边界异常）。',
                    _logging.WARNING,
                )
                return
            for piece in split_duration_chunks(piece_total):
                element_piece = clone_monophonic_element(element_template, piece)
                note = note_to_jianpu(element_piece, key_tonic_semitone)
                if begun:
                    note.articulations = []      # 拆成几段的音，记号只印在第一段上
                begun = True
                current_measure.append(note)
                current_pos += piece
            remaining -= piece_total
            # 判断当前位置是否恰好是小节边界
            if _first_pickup_ql:
                at_bar_end = (
                    (not measures and abs(current_pos - _first_pickup_ql) < tol)
                    or (measures and abs((current_pos - _first_pickup_ql) % bar_length) < tol)
                )
            else:
                at_bar_end = abs(current_pos % bar_length) < tol
            if at_bar_end:
                measures.append(current_measure)
                current_measure = []

    for idx, offset in enumerate(offsets):
        if len(measures) >= MAX_SANE_BARS:
            break
        if offset > current_pos + tol:
            gap = offset - current_pos
            # 跳过异常大的间隙（可能是 OMR 输出中的宫位异常）而不是用休止符充填
            if gap > bar_length * MAX_SANE_BARS:
                current_pos = offset
            else:
                rest = m21note.Rest()
                append_element_chunks(rest, gap)

        next_offset = offsets[idx + 1] if idx + 1 < len(offsets) else offset + float(by_offset[offset].duration.quarterLength or 0.25)  # type: ignore[union-attr]
        # 单个音符时寄不得超过 MAX_SANE_BARS 个小节（防止 OMR 输出中的超长音符）
        duration = max(min(next_offset - offset, bar_length * MAX_SANE_BARS), 0.125)
        append_element_chunks(by_offset[offset], duration)

    if current_measure:
        if _first_pickup_ql:
            if not measures:
                pos_in_bar = current_pos  # still in pickup bar
            else:
                pos_in_bar = (current_pos - _first_pickup_ql) % bar_length
        else:
            pos_in_bar = current_pos % bar_length
        if pos_in_bar > tol:
            rest = m21note.Rest()
            append_element_chunks(rest, bar_length - pos_in_bar)
        elif current_measure:
            measures.append(current_measure)

    repaired_measures = [
        repair_jianpu_measure(m, (_first_pickup_ql if ri == 0 and _first_pickup_ql else bar_length))
        for ri, m in enumerate(measures)
    ]
    return repaired_measures, time_signature
