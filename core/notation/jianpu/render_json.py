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
from typing import TYPE_CHECKING

from .primitives import (
    jianpu_token_shape,
    key_header_tonic_semitone,
    lyric_target_notes,
    lyric_verses,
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
    note is lengthened by a dash, or the next one is skipped with ``_``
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
            sung_on = (slots[i]['dashes'] > 0
                       or (i + 1 < len(written) and written[i + 1].symbol == '-')
                       or (k + 1 < len(targets) and verse not in targets[k + 1].lyrics))
            if hanzi or sung_on:
                item['align'] = 'left'
            if stanza:
                item['stanza'] = stanza
            out.append(item)
    return out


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
    start = 0.0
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
            slots.append({
                'start': start,
                'ref': {'measure': measure_index, 'index': note_index},
                'duration': note.duration,
                'is_rest': note.is_rest,
                'is_dash': note.symbol == '-',
                'lines': lines,
                'dots': dots,
                'dashes': dashes,
            })
            if note.is_rest:
                sustained = None
                start += note.duration
                continue
            if note.symbol == '-':
                if sustained is not None:
                    sustained['length'] += note.duration
                start += note.duration
                continue
            sustained = None
            if note.midi is not None:
                entry = {
                    'start': start, 'length': note.duration,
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
                notes.append(entry)
                sustained = entry
            start += note.duration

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
        'totalLength': start,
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
    lyrics = _section_lyrics(section, slots)
    if lyrics:
        out['lyrics'] = lyrics
    return out
