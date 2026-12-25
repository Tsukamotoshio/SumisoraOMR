# core/notation/jianpu/__init__.py — Public API for Jianpu conversion.
# Orchestration functions live here; sub-modules provide the building blocks.
import logging as _logging
from typing import Literal, Optional, overload

from ...utils import log_message
from .primitives import (
    _get_score_key_tonic,
    build_lyric_lines,
    clone_jianpu_note,
    duration_suffix,
    format_jianpu_note_text,
    get_duration_render,
    infer_duration_dots,
    jianpu_note_to_midi,
    jianpu_note_token,
    jianpu_octave_symbol,
    key_header_tonic_semitone,
    normalize_jianpu_duration,
    note_to_jianpu,
    split_duration_chunks,
    MAX_SANE_BARS,
    _DIATONIC_SEMITONES,
    _CHROMATIC_SHARP,
    _CHROMATIC_FLAT,
    _FLAT_KEY_SEMITONES,
    _DURATION_TO_UNITS,
    _ALLOWED_UNITS_DESC,
    _QL_TO_ANACRUSIS_CODE,
    _ANACRUSIS_CODE_TO_UNITS,
)
from .measure import (
    _detect_trailing_rest_pickup,
    _parse_bar_units,
    _parse_anacrusis_units,
    clone_monophonic_element,
    pad_measure_to_bar,
    repair_jianpu_measure,
)
from .extract import (
    _extract_part_repeat_barlines,
    _extract_part_volta_brackets,
    _get_voice_ids_in_part,
    _secondary_voice_overlaps_primary,
    extract_jianpu_measures,
    extract_strict_jianpu_measures,
    strip_grace_notes,
)

from ...config import JianpuDoc, JianpuNote, JianpuSection  # re-export for callers that import them from here
from .parser import JianpuParseError, parse_jianpu_ly_text
from .render_json import bar_offsets, jianpu_section_to_render_json, line_start_bars, score_header, score_repeats
from .doc_json import jianpu_doc_from_dict, jianpu_doc_to_dict, repeat_marks_from_raw


def choose_measures_per_line(measures: list[list[JianpuNote]]) -> int:
    """Choose measures per line based on average note density (dense → 3, otherwise 4)."""
    if not measures:
        return 4
    sample = measures[: min(len(measures), 24)]
    avg_notes = sum(len(measure) for measure in sample) / max(len(sample), 1)
    if avg_notes >= 9:
        return 3
    return 4


def parse_score_to_jianpu(score) -> tuple[list[list[JianpuNote]], list[str], str]:
    """Parse a score into jianpu format; return (measures, header_lines, time_sig)."""
    key_tonic_semitone, key_header = _get_score_key_tonic(score)

    measures, time_signature = extract_jianpu_measures(score, key_tonic_semitone)
    header_lines: list[str] = [f'{key_header} {time_signature}', '']

    measures_per_line = choose_measures_per_line(measures)
    log_message(f'[jianpu] parse_score_to_jianpu: {len(measures)} 个小节（每行 {measures_per_line} 个）', _logging.DEBUG)

    for i in range(0, len(measures), measures_per_line):
        line_measures = measures[i:i + measures_per_line]
        try:
            measure_texts = [' '.join(format_jianpu_note_text(note) for note in measure) for measure in line_measures]
            header_lines.append(' | '.join(measure_texts) + ' |')
        except Exception as exc:
            log_message(f'[jianpu] parse_score_to_jianpu 处理小节组 [{i}:{i+measures_per_line}] 失败: {exc}', _logging.WARNING)
            raise

    return measures, header_lines, time_signature


def _finish_text(lines: 'list[str]') -> str:
    """Join the lines of a jianpu-ly file, ending the last one.

    Every writer of this text ends up on disk, and a text file's last line
    ends like all the others. Without it the graphical editor could not round
    trip a file byte for byte: `.jianpu.txt` read from disk ended in a
    newline, the text rebuilt from the model did not, so an edit and an undo
    left a file one character shorter than it started (found in stage 6.1e-2's
    browser run). One rule for all three builders instead of a fix at the one
    place it happened to show.
    """
    return '\n'.join(lines) + '\n'


def build_jianpu_ly_text_from_measures(
    measures: 'list[list[JianpuNote]]',
    time_sig: str,
    key_header: str,
    title: str,
    composer: str = '',
    tempo: int = 0,
) -> str:
    """Build jianpu-ly plain-text from pre-computed JianpuNote measures (bypassing score parsing).

    Equivalent to ``build_jianpu_ly_text`` but accepts already-parsed note data
    instead of a music21 Score object.  Used by the dual-engine fusion path.

    *key_header* is the already-formatted jianpu-ly key line (e.g. ``'1=F'``
    or ``'6=D'`` for minor — see ``_get_score_key_tonic``), not a bare tonic name.
    """
    header = ['% jianpu-ly.py', f'title={title}']
    if composer:
        header.append(f'composer={composer}')
    header.append(key_header)
    header.append(time_sig)
    if tempo > 0:
        header.append(f'4={tempo}')
    header.append('')
    bar_units = _parse_bar_units(time_sig)
    pickup_units = _parse_anacrusis_units(time_sig)
    for i in range(0, len(measures), 4):
        line_measures = measures[i:i + 4]
        measure_texts = [
            ' '.join(jianpu_note_token(note) for note in pad_measure_to_bar(
                m, (pickup_units if (i + mi) == 0 and pickup_units is not None else bar_units)
            ))
            for mi, m in enumerate(line_measures)
        ]
        header.append(' | '.join(measure_texts) + ' |')
    header.extend(build_lyric_lines(measures))
    return _finish_text(header)


def build_jianpu_ly_text_from_doc(doc: 'JianpuDoc') -> str:
    """Serialize a JianpuDoc (阶段2 editor model) back to jianpu-ly body text.

    Counterpart to ``parser.parse_jianpu_ly_text`` — together they're the
    parse/serialize pair the 48-file round-trip test exercises. Deliberately
    does **not** call ``pad_measure_to_bar`` the way
    ``build_jianpu_ly_text_from_measures`` does: padding is that function's
    own repair step for freshly-extracted OMR measures, but here it would
    silently "fix" an already-malformed measure on every re-save, changing
    the file out from under a round trip that's supposed to reproduce it
    byte-for-byte (after normalisation — see the parser's tests). A measure
    that doesn't match its bar length is instead left exactly as parsed;
    the real-time linter (jianpu-lint.js) is what surfaces that to the user.
    """
    header = ['% jianpu-ly.py', f'title={doc.title}']
    if doc.composer:
        header.append(f'composer={doc.composer}')
    header.append(doc.key_header)
    if doc.sections:
        header.append(doc.sections[0].time_sig)
    if doc.tempo > 0:
        header.append(f'4={doc.tempo}')
    header.append('')
    header.extend(_doc_body_lines(doc))
    return _finish_text(header)


def _section_measure_lines(section: 'JianpuSection') -> list[str]:
    """The note lines of one section, four measures to a line.

    A measure is normally followed by ``|``. Two of the repeat words (6.2b)
    stand in for that barline, and the other two do not — jianpu-ly writes
    ``1 1 1 1 | R{ 2 2 2 2 | 3 3 3 3 } A{ 4 4 4 4 | 5 5 5 5 }``:

    * ``}`` ends the measure inside the block, so no ``|`` before it;
    * the ``|`` separating two alternatives is itself that barline;
    * ``R{`` and ``A{`` open a block *after* a measure that ended normally,
      so the ``|`` before them stays — except right after a ``}``, which
      already did the job.

    Which is why the barline after a measure is decided by looking at the
    *next* boundary rather than the current one.
    """
    by_boundary: dict[int, list[str]] = {}
    for item in section.repeats:
        by_boundary.setdefault(int(item['at']), []).append(str(item['token']))

    lines: list[str] = []
    pending: list[str] = []          # words waiting for the start of the next line
    for index, measure in enumerate(section.measures):
        if index and index % 4 == 0:
            lines.append(' '.join(pending))
            pending = []
        pending.extend(by_boundary.get(index, []))
        pending.append(' '.join(jianpu_note_token(note) for note in measure))
        following = by_boundary.get(index + 1, [])
        if not following or following[0] not in ('}', '|'):
            pending.append('|')
    pending.extend(by_boundary.get(len(section.measures), []))
    if pending:
        lines.append(' '.join(pending))
    return lines


def _doc_body_lines(doc: 'JianpuDoc') -> list[str]:
    """The note (and lyric) lines of *doc*, with no header block in front."""
    lines: list[str] = []
    for section_idx, section in enumerate(doc.sections):
        if section_idx > 0:
            lines.append('NextPart')
            lines.append(section.time_sig)
        lines.extend(_section_measure_lines(section))
        # 歌词行跟在本分段所有小节之后（与 build_jianpu_ly_text 的位置一致）。
        # 歌词锚在音符上（JianpuNote.lyrics），所以图形编辑增删音符时不会错位——
        # 这正是 B10.4 当初把它设计成按音符存、而不是存成一条独立文本流的理由。
        lines.extend(build_lyric_lines(section.measures))
    return lines


def build_jianpu_fragment_text(doc: 'JianpuDoc') -> str:
    """Serialize a *copied fragment* to bare jianpu-ly note text (阶段5.5b).

    The same writer as ``build_jianpu_ly_text_from_doc``, minus the header
    block: a clipboard fragment is not a document, and a title/key/time
    signature riding along with it would be nonsense once pasted elsewhere.

    The front-end keeps the authoritative clipboard as model objects and never
    parses this text back; it exists so a copied fragment can be mirrored onto
    the system clipboard and pasted into the text pane or another program.
    Producing it here rather than in JS keeps the note-token rules — dash
    expansion in ``jianpu_note_token`` above all — in exactly one copy.
    """
    return '\n'.join(_doc_body_lines(doc))


@overload
def build_jianpu_ly_text(score, title: str, use_strict_timing: bool = False,
                          composer: str = '', tempo: int = 0,
                          _return_groups: Literal[False] = False) -> str: ...
@overload
def build_jianpu_ly_text(score, title: str, use_strict_timing: bool = False,
                          composer: str = '', tempo: int = 0,
                          *, _return_groups: Literal[True],
                          ) -> tuple[str, list[list[int]], dict[int, dict[str, bool]], list[dict]]: ...
def build_jianpu_ly_text(score, title: str, use_strict_timing: bool = False,
                          composer: str = '', tempo: int = 0,
                          _return_groups: bool = False):
    """Build jianpu-ly plain-text for all parts in the score.

    For single-part scores the output is identical to the previous behaviour,
    except that when the single part contains multiple non-rest voices they are
    each extracted as a separate ``NextPart`` section (capped at 4 voices).

    For multi-part scores each part becomes a separate jianpu section; parts
    that contain multiple non-rest voices are further split so each voice gets
    its own section.

    Parameters
    ----------
    _return_groups
        When *True* the function returns ``(text, voice_groups)`` instead of
        just *text*.  ``voice_groups`` is a ``list[list[int]]`` where each
        inner list contains the 0-based section indices that belong to the same
        Part and should therefore be rendered on the *same* jianpu staff as
        simultaneous polyphonic voices.  Sections with a group of length 1 are
        monophonic and need no merging.
    """
    key_tonic_semitone, key_header_line = _get_score_key_tonic(score)

    if tempo <= 0:
        try:
            from music21 import tempo as m21tempo
            tempos = list(score.flatten().getElementsByClass(m21tempo.MetronomeMark))
            if tempos:
                tempo = int(round(tempos[0].number))
        except Exception:
            pass

    # ── Collect one measures-list per output section ──────────────────────────
    _parts = list(score.parts) if score.parts else []
    _sections: list[list[list[JianpuNote]]] = []
    _voice_groups: list[list[int]] = []   # parallel to _sections groups
    _time_sig: str = '4/4'
    _ts_set = False

    if len(_parts) <= 1:
        part = _parts[0] if _parts else None
        # Detect multiple voices in the single part (skip in strict mode which flattens)
        _v_ids = _get_voice_ids_in_part(part) if (not use_strict_timing and part is not None) else []

        if len(_v_ids) <= 1:
            # Single voice (or strict mode) — existing behaviour
            fn = extract_strict_jianpu_measures if use_strict_timing else extract_jianpu_measures
            measures, _time_sig = fn(score, key_tonic_semitone)
            _sections = [measures]
            _voice_groups = [[0]]
        else:
            # Multiple voices within a single part — extract each voice separately
            log_message(
                f'[jianpu] 单声部多声道: {len(_v_ids)} 个声道 ({", ".join(str(v) for v in _v_ids[:4])})',
                _logging.DEBUG,
            )
            _primary_vid = _v_ids[0]
            _group_idxs: list[int] = []
            for i, vid in enumerate(_v_ids[:4]):
                # 跳过伪复声部：次声部音符 onset 严格落在主声部音符时值内 → OMR 误判
                if i > 0 and part is not None and _secondary_voice_overlaps_primary(part, _primary_vid, vid):
                    log_message(
                        f'[jianpu] 跳过伪复声部 voice={vid}（音符与主声部重叠，判定为 OMR 误判）',
                        _logging.DEBUG,
                    )
                    continue
                measures, ts = extract_jianpu_measures(
                    score, key_tonic_semitone, _part=part, _voice_id=vid,
                    _multi_voice_mode=True, _is_primary_voice=(i == 0))
                if not _ts_set:
                    _time_sig, _ts_set = ts, True
                if measures:
                    _group_idxs.append(len(_sections))
                    _sections.append(measures)
            _voice_groups = [_group_idxs] if _group_idxs else [[0]]
    else:
        # Multi-part path: one section per part / voice combination
        for part in _parts:
            if use_strict_timing:
                # Strict mode flattens all voices; emit one section per part
                measures, ts = extract_strict_jianpu_measures(score, key_tonic_semitone, _part=part)
                if not _ts_set:
                    _time_sig, _ts_set = ts, True
                if measures:
                    _voice_groups.append([len(_sections)])
                    _sections.append(measures)
            else:
                voice_ids = _get_voice_ids_in_part(part)
                if len(voice_ids) <= 1:
                    # No multi-voice structure — one section for the whole part
                    measures, ts = extract_jianpu_measures(score, key_tonic_semitone, _part=part)
                    if not _ts_set:
                        _time_sig, _ts_set = ts, True
                    if measures:
                        _voice_groups.append([len(_sections)])
                        _sections.append(measures)
                else:
                    # Multiple voices: one section per voice (max 4).
                    # In a multi-part score each Part already maps to a separate staff;
                    # when a Part contains multiple voice IDs (e.g. due to OMR chord
                    # encoding), each voice is an independent melodic line and should
                    # get its own staff row — NOT be merged into a shared polyphonic
                    # staff (that path is reserved for the single-part case above).
                    _primary_vid_mp = voice_ids[0]
                    for i, vid in enumerate(voice_ids[:4]):
                        # 跳过伪复声部：次声部音符 onset 严格落在主声部音符时值内 → OMR 误判
                        if i > 0 and _secondary_voice_overlaps_primary(part, _primary_vid_mp, vid):
                            log_message(
                                f'[jianpu] 跳过伪复声部 voice={vid}（音符与主声部重叠，判定为 OMR 误判）',
                                _logging.DEBUG,
                            )
                            continue
                        measures, ts = extract_jianpu_measures(
                            score, key_tonic_semitone, _part=part, _voice_id=vid,
                            _multi_voice_mode=True, _is_primary_voice=(i == 0))
                        if not _ts_set:
                            _time_sig, _ts_set = ts, True
                        if measures:
                            _voice_groups.append([len(_sections)])
                            _sections.append(measures)

    # ── Assemble jianpu-ly text ───────────────────────────────────────────────
    header = ['% jianpu-ly.py', f'title={title}']
    if composer:
        header.append(f'composer={composer}')
    header.append(key_header_line)
    header.append(_time_sig)
    if tempo > 0:
        header.append(f'4={tempo}')
    header.append('')

    bar_units   = _parse_bar_units(_time_sig)
    pickup_units = _parse_anacrusis_units(_time_sig)
    measures_per_line = 4

    log_message(
        f'[jianpu] build_jianpu_ly_text: {len(_sections)} 个声部段落，共 '
        f'{sum(len(s) for s in _sections)} 个小节', _logging.DEBUG,
    )

    for section_idx, measures in enumerate(_sections):
        if section_idx > 0:
            header.append('NextPart')
            header.append(_time_sig)  # jianpu-ly resets barLength per part; repeat time sig
        # Pad once, up front, and write both the note lines and the lyrics from
        # the result. They used to be derived from different things — notes from
        # the padded measure, lyrics from the raw one — which is fine while
        # padding only appends rests (lyrics skip those anyway), but
        # pad_measure_to_bar also *truncates*: an overflowing measure loses real
        # notes. Those dropped notes went on consuming a lyric token, so every
        # syllable after an overflowing bar landed one note late.
        try:
            padded = [
                pad_measure_to_bar(
                    m, (pickup_units if idx == 0 and pickup_units is not None else bar_units))
                for idx, m in enumerate(measures)
            ]
        except Exception as exc:
            log_message(f'[jianpu] 声部 {section_idx} 小节补齐失败: {exc}', _logging.WARNING)
            raise
        for i in range(0, len(padded), measures_per_line):
            line_measures = padded[i:i + measures_per_line]
            try:
                measure_texts = [
                    ' '.join(jianpu_note_token(note) for note in m)
                    for m in line_measures
                ]
                header.append(' | '.join(measure_texts) + ' |')
            except Exception as exc:
                log_message(
                    f'[jianpu] 处理声部 {section_idx} 小节组 [{i}:{i+measures_per_line}] 失败: {exc}',
                    _logging.WARNING,
                )
                raise
        header.extend(build_lyric_lines(padded))

    text = _finish_text(header)
    if _return_groups:
        _first_part = _parts[0] if _parts else None
        _repeat_barlines: dict[int, dict[str, bool]] = (
            _extract_part_repeat_barlines(_first_part) if _first_part is not None else {}
        )
        _volta_brackets: list[dict] = (
            _extract_part_volta_brackets(_first_part) if _first_part is not None else []
        )
        return text, _voice_groups, _repeat_barlines, _volta_brackets
    return text
