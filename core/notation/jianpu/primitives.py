# core/notation/jianpu/primitives.py — Note/duration primitives for Jianpu conversion.

import re
from typing import Optional

from music21 import chord as m21chord, note as m21note, pitch as m21pitch

from ...config import (
    ALLOWED_JIANPU_DURATIONS,
    ENABLE_LYRICS_OUTPUT,
    JianpuDoc,
    JianpuNote,
)

# ── Movable-Do (首调唱名法) semitone → jianpu numeral tables ─────────────────
# Diatonic intervals from the reference tonic (0=do, 2=re, 4=mi, …)
_DIATONIC_SEMITONES: dict[int, str] = {0: '1', 2: '2', 4: '3', 5: '4', 7: '5', 9: '6', 11: '7'}
# Chromatic (accidental) intervals — (accidental_prefix, numeral)
_CHROMATIC_SHARP: dict[int, tuple[str, str]] = {
    1: ('#', '1'), 3: ('#', '2'), 6: ('#', '4'), 8: ('#', '5'), 10: ('#', '6'),
}
_CHROMATIC_FLAT: dict[int, tuple[str, str]] = {
    1: ('b', '2'), 3: ('b', '3'), 6: ('b', '5'), 8: ('b', '6'), 10: ('b', '7'),
}
# Keys whose accidentals lean towards flats (pitch-class of the tonic, 0-based)
# F=5, Bb=10, Eb=3, Ab=8, Db=1, Gb=6, Cb=11
_FLAT_KEY_SEMITONES: frozenset = frozenset({1, 3, 5, 6, 8, 10, 11})

# Reverse of _DIATONIC_SEMITONES (jianpu numeral -> natural semitone offset
# from tonic) — used by jianpu_note_to_midi() to invert note_to_jianpu().
# Sharp/flat aren't looked up from _CHROMATIC_SHARP/_CHROMATIC_FLAT: those
# tables only list the *canonical* spelling note_to_jianpu() itself would
# choose for each chromatic pitch class (e.g. it always emits '#4', never
# '#3', which is enharmonically the same pitch as natural '4'). A token
# parsed from real text isn't limited to those canonical spellings — '#3'
# ("sharp mi") and '#7' ("sharp ti") are syntactically valid jianpu-ly notes
# that simply aren't reachable outputs of this project's own encoder — so
# the reverse direction instead computes sharp/flat arithmetically
# (±1 semitone from the natural degree), which is correct for every
# accidental/digit combination, not just the ones note_to_jianpu() emits.
_DIATONIC_TO_SEMITONE: dict[str, int] = {v: k for k, v in _DIATONIC_SEMITONES.items()}


def _relative_major_tonic(tonic):
    """Convert a minor-key tonic Pitch to its relative-major tonic (up a minor third).

    note_to_jianpu() always renders against a major-scale degree table, so
    minor keys must hand it the relative-major tonic (e.g. A-minor -> C) —
    see its docstring contract.  Using the 'm3' interval (not a raw chromatic
    transpose(3)) keeps the correct diatonic spelling, e.g. F#-minor -> A
    rather than Bb.
    """
    return tonic.transpose('m3')


def _format_key_header(tonic, mode: str) -> str:
    """Format a jianpu-ly key-signature header line for the given tonic/mode.

    jianpu-ly's native syntax marks the tonic directly: major uses '1=X'
    (do = tonic), minor uses '6=X' (la = tonic) — see scripts/jianpu-ly.py's
    own docs ("Key signature (minor): 6=F#").  Both forms transpose the body
    by the same interval when X is the *actual* tonic, so this header always
    reports the real tonic, never the relative-major substitute used for the
    body's degree numbers.
    """
    name = tonic.name.replace('-', 'b')
    return f"{'6' if mode == 'minor' else '1'}={name}"


def key_header_tonic_semitone(key_header: str) -> int:
    """Invert _format_key_header(): a jianpu-ly key header -> relative-major pitch-class.

    Accepts the '1=X' (major) / '6=X' (minor) headers this module produces.
    Minor headers are reduced to their relative major exactly like
    _tonic_result() does, so the result is directly usable as the
    key_tonic_semitone argument to note_to_jianpu() / jianpu_note_to_midi().
    """
    degree, _, name = key_header.partition('=')
    name = name.strip()
    # _format_key_header() writes flats as 'b' (tonic.name.replace('-', 'b'));
    # music21 Pitch names spell flat with '-', so undo that substitution.
    m21_name = name[0] + name[1:].replace('b', '-') if len(name) > 1 else name
    tonic = m21pitch.Pitch(m21_name)
    if degree.strip() == '6':
        tonic = _relative_major_tonic(tonic)
    return tonic.pitchClass


def _first_part(score):
    """Return the first part's stream, or the flattened score when there are no parts."""
    return score.parts[0] if score.parts else score.flatten()


def _tonic_result(tonic, mode: str) -> tuple[int, str]:
    """Build (relative-major pitchClass, jianpu key header) from a tonic + mode.

    note_to_jianpu's degree table is major-scale only, so a minor key is reduced
    to its relative major for the pitchClass; the header still names the real tonic.
    """
    header = _format_key_header(tonic, mode)
    ref_tonic = _relative_major_tonic(tonic) if mode == 'minor' else tonic
    return ref_tonic.pitchClass, header


def _get_score_key_tonic(score) -> tuple[int, str]:
    """Extract the tonic (main note) from the score's key signature.

    首调唱名法的关键：从调号中提取主音，而非从第一个实际音符。
    Returns (relative-major pitch_class 0-11, jianpu-ly key header e.g.
    '1=F' or '6=D').  The pitch_class always refers to the relative-major
    tonic — note_to_jianpu()'s degree table is major-scale only, so minor
    keys must be converted via ``_relative_major_tonic`` before computing
    body digits.  The header string is independent of that and always names
    the piece's *actual* tonic (see ``_format_key_header``).

    Detection priority:
    1. ``Key`` element — explicit tonic + mode (most authoritative).
    2. ``KeySignature`` element (fifths only, no mode) + ``score.analyze('key')``
       to disambiguate major/minor — mirrors the transposer's
       ``_parse_musicxml_key_signature`` + ``detect_key_from_musicxml`` logic
       but adds mode resolution.  Handles OMR engines (e.g. Homr) that write
       ``<fifths>`` without ``<mode>``.
    3. ``score.analyze('key')`` tonic alone — for scores with no key-signature
       element at all.
    4. First actual note — last resort (no mode info; treated as major).
    """
    from music21 import key as m21key  # local import to avoid circular at module level
    try:
        # Priority 1: explicit Key element (has both fifths and mode)
        key_sigs = _first_part(score).flatten().getElementsByClass(m21key.Key)
        if key_sigs:
            key = key_sigs[0]
            return _tonic_result(key.tonic, key.mode)
    except Exception:
        pass

    try:
        # Priority 2: KeySignature (fifths only) + statistical mode detection
        # music21 parses MusicXML <key><fifths>N</fifths></key> (no <mode>) as
        # KeySignature, not Key.  We combine the explicit accidental count with
        # Krumhansl-Schmuckler analysis to determine major vs minor, then call
        # asKey(mode) to obtain the correct tonic.
        ksigs = _first_part(score).flatten().getElementsByClass(m21key.KeySignature)
        if ksigs:
            ks = ksigs[0]
            analyzed = score.analyze('key')
            mode = analyzed.mode if analyzed else 'major'
            return _tonic_result(ks.asKey(mode).tonic, mode)
    except Exception:
        pass

    # Priority 3: pure statistical analysis (no key-signature element at all)
    try:
        analyzed = score.analyze('key')
        return _tonic_result(analyzed.tonic, analyzed.mode)
    except Exception:
        pass

    # Priority 4: first actual note — last resort (no mode info; treated as major)
    try:
        for element in _first_part(score).flatten().notesAndRests:
            if isinstance(element, m21note.Note) and element.pitch is not None:
                name = element.pitch.name.replace('-', 'b')
                return element.pitch.pitchClass, f'1={name}'
            if isinstance(element, m21chord.Chord) and element.pitches:
                top = max(element.pitches, key=lambda p: p.midi)
                name = top.name.replace('-', 'b')
                return top.pitchClass, f'1={name}'
    except Exception:
        pass

    return 0, '1=C'


def duration_suffix(q_len: float, dots: int) -> str:
    """Convert a quarter-length duration to a jianpu-ly text notation suffix (dashes, underscores, dots)."""
    tol = 0.01
    if q_len >= 1.0 - tol:
        base_quarters = round(q_len)
        dash_count = max(base_quarters - 1, 0)
        suffix = '-' * dash_count
        if dots > 0:
            suffix += '.' * dots
        return suffix

    if abs(q_len - 0.75) < tol:
        suffix = '_.'
    elif abs(q_len - 0.5) < tol:
        suffix = '_'
    elif abs(q_len - 0.375) < tol:
        suffix = '__.'
    elif abs(q_len - 0.25) < tol:
        suffix = '__'
    elif abs(q_len - 0.1875) < tol:
        suffix = '___.'
    elif abs(q_len - 0.125) < tol:
        suffix = '___'
    else:
        suffix = '_'

    if dots > 0 and '.' not in suffix:
        suffix += '.' * dots
    return suffix


def get_duration_render(duration: float, dots: int) -> tuple[int, int, int]:
    """Convert a duration to a (dashes, underlines, right_dots) tuple for direct PDF drawing."""
    tol = 0.01
    if duration >= 1.0 - tol:
        dashes = max(round(duration) - 1, 0)
        return dashes, 0, dots

    if abs(duration - 0.75) < tol:
        return 0, 1, 1
    if abs(duration - 0.5) < tol:
        return 0, 1, 0
    if abs(duration - 0.375) < tol:
        return 0, 2, 1
    if abs(duration - 0.25) < tol:
        return 0, 2, 0
    if abs(duration - 0.1875) < tol:
        return 0, 3, 1
    if abs(duration - 0.125) < tol:
        return 0, 3, 0
    return 0, 1, dots


_CJK_RANGE = range(0x3400, 0xa700)
_OPEN_QUOTES = '\u2018\u201c\u300a'


def lyric_target_notes(measures: 'list[list[JianpuNote]]') -> 'list[JianpuNote]':
    """The notes that consume one token of a lyric stream, in order.

    Both halves of the lyric round trip go through here — the writer
    (``build_lyric_lines``) and the editor's reader
    (``parser._apply_lyric_line``) — because the two must agree exactly or a
    file stops surviving an open-and-save.

    Three kinds of note are skipped, all by LilyPond's rules, not ours:

    * **Rests.** jianpu-ly puts short rests in a temporary voice precisely so
      lyrics miss them (its ``use_rest_hack``); ``\\lyricsto`` gives a rest no
      syllable either way.
    * **Continuation dashes** (``symbol='-'``). jianpu-ly renders a dash as a
      transparent tie — its own comment at ``jianpu-ly.py`` reads "For
      attaching lyrics to long notes" — and under ``\\lyricsto`` a tied group
      takes exactly one syllable, on its first note. Counting the dash as well
      hands the stream one token too many, pushing every later syllable onto
      the wrong note.
    * **Notes a slur is running over**, the one it ends on included: a slurred
      group is one syllable, on its first note.

    The rule for dashes was verified by rendering, not by reading the source: a
    score of ``1 - 2 3 | 4 5 6 7`` with eight syllables engraves seven of them,
    one per notehead, with the eighth unused — so the tied pair really does
    consume a single token. Dashes reach the model both from the OMR path
    (cross-barline ties, see ``extract.py``) and from the editor's parser
    (every ``-`` token in a file is its own note object).
    """
    out: list[JianpuNote] = []
    slurred = False
    for measure in measures:
        for note in measure:
            if note.is_rest or note.symbol == '-':
                continue
            if not slurred:
                out.append(note)
            slurred = note.slur_start or (slurred and not note.slur_end)
    return out


def lyric_verses(measures: 'list[list[JianpuNote]]') -> dict[int, bool]:
    """The verses present in *measures*, in order, and whether each is written
    as an ``H:`` line: it has hanzi in it, a syllable on every note up to its
    last one (see ``build_lyric_lines`` for why a gap rules ``H:`` out), and no
    ``_`` in a syllable, which ``H:`` would swallow."""
    notes = lyric_target_notes(measures)
    out: dict[int, bool] = {}
    for verse in sorted({verse for note in notes for verse in note.lyrics}):
        last = max(i for i, note in enumerate(notes) if verse in note.lyrics)
        sung = [note.lyrics[verse][0] for note in notes[:last + 1] if verse in note.lyrics]
        text = ''.join(sung)
        out[verse] = (len(sung) == last + 1 and '_' not in text
                      and any(ord(c) in _CJK_RANGE for c in text))
    return out


def split_hanzi_lyrics(text: str) -> list[str]:
    """One token per note of an ``H:`` line, split as jianpu-ly's
    ``do_hanzi_spacing`` splits it: at spaces, before every hanzi that follows
    another, and before an opening quote that follows one; ``_`` joins the
    hanzi after it to the one before and is not printed."""
    out: list[str] = []
    need_space = False
    for c in text:
        is_hanzi = ord(c) in _CJK_RANGE
        if need_space and (is_hanzi or c in _OPEN_QUOTES):
            out.append(' ')
            need_space = False
        if is_hanzi:
            need_space = True
        if c == '_':
            need_space = False
        else:
            out.append(c)
    return ''.join(out).split()


def _join_hanzi(text: str) -> str:
    """*text*, one note's worth, so that an ``H:`` line keeps it on that note:
    ``split_hanzi_lyrics`` undone. Wherever it might split -- before any hanzi
    or opening quote but the first character, or one right after an opening
    quote -- goes a ``_``: whether it would depends on the tokens before this
    one, and a ``_`` too many does nothing."""
    return ''.join(
        f'_{c}' if i and text[i - 1] not in _OPEN_QUOTES and (ord(c) in _CJK_RANGE or c in _OPEN_QUOTES) else c
        for i, c in enumerate(text))


def build_lyric_lines(measures: 'list[list[JianpuNote]]') -> list[str]:
    """Flatten a section's per-note lyrics into jianpu-ly ``L:``/``H:`` lines.

    One line per verse number present anywhere in *measures*. Alignment follows
    jianpu-ly's own note-counting: each non-rest ``JianpuNote`` consumes exactly
    one lyric-stream token; rests are skipped entirely (jianpu-ly's own
    ``use_rest_hack``, see B10.3 in the fix-plan doc).

    Real-world MusicXML lyrics are often *sparse*, not one-syllable-per-note
    throughout — verified empirically on Scarborough Fair-Flauta: only 46 of its
    200 non-rest notes carry a lyric, in a scattered pattern with gaps up to 39
    notes wide (an instrumental-arrangement flute part that only annotates notes
    matching an original vocal line). Silently omitting gap notes would shift
    every later syllable onto the wrong note, so a note with no entry for a
    given verse emits a literal ``_`` — standard LilyPond ``\\lyricmode`` "skip
    this note" syntax — for ``L:`` (non-CJK) lines only.

    ``H:`` (CJK) lines cannot use the same trick: jianpu-ly's own hanzi-spacing
    pass treats a bare ``_`` as "glue this hanzi to the previous one" and
    *strips* it from the output (see ``jianpu-ly.py``'s ``do_hanzi_spacing``
    loop), so a skip token would silently vanish instead of skipping. A CJK
    verse with a gap is therefore written as an ``L:`` line, where ``_`` skips
    and hanzi are ordinary words (verified by rendering). It used to be dropped
    whole, which in the editor meant that inserting one note into a sung score
    deleted its lyrics.

    In an ``H:`` line every hanzi takes a note of its own unless ``_`` joins it
    to the one before, so a note holding two is written ``天_地``
    (``split_hanzi_lyrics`` reads it back).
    """
    if not ENABLE_LYRICS_OUTPUT:
        return []

    non_rest = lyric_target_notes(measures)
    lines: list[str] = []
    for verse, is_cjk in lyric_verses(measures).items():
        tokens: list[str] = []
        for note in non_rest:
            entry = note.lyrics.get(verse)
            if entry is None:
                if is_cjk:
                    break   # past its last syllable: H: has no skip token, and needs none
                tokens.append('_')
                continue
            text, hyphenated = entry
            if is_cjk:
                text = _join_hanzi(text)
            tokens.append(f'{text}-' if hyphenated else text)
        prefix = 'H:' if is_cjk else 'L:'
        stanza = f'{verse}. ' if verse != 1 else ''
        lines.append(f'{prefix} {stanza}{" ".join(tokens)}')
    return lines


def _extract_lyrics(element) -> dict[int, tuple[str, bool]]:
    """Read music21 ``Lyric`` objects off *element* into ``JianpuNote.lyrics`` shape.

    Key = verse number (music21's ``Lyric.number``, defaulting to 1 when absent/
    non-positive); value = (syllable text, hyphenated-to-next-syllable). The
    hyphen flag mirrors jianpu-ly's own convention (see B10.2 in the fix-plan
    doc): a ``begin``/``middle`` syllabic position means this syllable belongs
    to the same word as the next one.
    """
    result: dict[int, tuple[str, bool]] = {}
    for lyric in getattr(element, 'lyrics', None) or ():
        text = (lyric.text or '').strip()
        if not text:
            continue
        verse = lyric.number if isinstance(lyric.number, int) and lyric.number > 0 else 1
        hyphenated = lyric.syllabic in ('begin', 'middle')
        result[verse] = (text, hyphenated)
    return result


def note_to_jianpu(element, key_tonic_semitone: int = 0) -> JianpuNote:
    """Convert a music21 note or rest to a JianpuNote dataclass (Movable-Do / 首调唱名法).

    *key_tonic_semitone* is the pitch-class (0–11) of the reference tonic
    (the note that maps to '1' / do).  For C major supply 0, for G major 7, etc.
    For minor keys pass the *relative-major* tonic (e.g. A-minor → C=0).
    """
    if isinstance(element, m21note.Rest):
        return JianpuNote(
            symbol='0',
            accidental='',
            upper_dots=0,
            lower_dots=0,
            duration=float(element.duration.quarterLength),
            duration_dots=int(getattr(element.duration, 'dots', 0)),
            midi=None,
            is_rest=True,
        )

    pitch = element.pitch
    if pitch is None:
        return JianpuNote(
            symbol='?', accidental='', upper_dots=0, lower_dots=0,
            duration=float(element.duration.quarterLength),
            duration_dots=int(getattr(element.duration, 'dots', 0)),
            midi=None, is_rest=False,
            lyrics=_extract_lyrics(element),
        )

    # Determine MIDI pitch (C4 = 60)
    note_midi = pitch.midi
    if note_midi is None:
        _step_pc = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}
        _alter = int(pitch.accidental.alter) if pitch.accidental else 0
        _octave = pitch.octave if pitch.octave is not None else 4
        note_midi = _step_pc.get(pitch.step, 0) + _alter + (_octave + 1) * 12

    # Reference: key tonic at octave 4 (MIDI 60 = C4)
    key_midi_ref = (key_tonic_semitone % 12) + 60
    diff = note_midi - key_midi_ref
    relative_semitone = diff % 12
    octave_offset = diff // 12

    if relative_semitone in _DIATONIC_SEMITONES:
        symbol = _DIATONIC_SEMITONES[relative_semitone]
        accidental = ''
    else:
        if key_tonic_semitone in _FLAT_KEY_SEMITONES:
            accidental, symbol = _CHROMATIC_FLAT[relative_semitone]
        else:
            accidental, symbol = _CHROMATIC_SHARP[relative_semitone]

    upper_dots = max(octave_offset, 0)
    lower_dots = max(-octave_offset, 0)

    return JianpuNote(
        symbol=symbol,
        accidental=accidental,
        upper_dots=upper_dots,
        lower_dots=lower_dots,
        duration=float(element.duration.quarterLength),
        duration_dots=int(getattr(element.duration, 'dots', 0)),
        midi=note_midi,
        is_rest=False,
        lyrics=_extract_lyrics(element),
        articulations=_extract_articulations(element),
    )


def jianpu_note_to_midi(note: JianpuNote, key_tonic_semitone: int) -> Optional[int]:
    """Invert note_to_jianpu(): recover the absolute MIDI pitch from a JianpuNote.

    *key_tonic_semitone* must be the same reference tonic (0-11,
    relative-major-reduced) note_to_jianpu() would have been called with —
    see key_header_tonic_semitone() to derive it from a JianpuDoc.key_header.

    Returns None for rests, dash-continuation tokens (symbol='-') and
    unrecognised symbols ('?'). A dash's pitch is a function of the note it
    continues, not of the dash token itself — resolving that is the job of
    whatever merges consecutive dash notes into one sustained note (the
    JianpuDoc -> renderer-JSON conversion), not this per-token function.
    """
    if note.is_rest or note.symbol in ('-', '?'):
        return None
    natural_semitone = _DIATONIC_TO_SEMITONE.get(note.symbol)
    if natural_semitone is None:
        return None
    if note.accidental == '':
        relative_semitone = natural_semitone
    elif note.accidental == '#':
        relative_semitone = (natural_semitone + 1) % 12
    elif note.accidental == 'b':
        relative_semitone = (natural_semitone - 1) % 12
    else:
        return None
    octave_offset = note.upper_dots - note.lower_dots
    return (key_tonic_semitone % 12) + 60 + octave_offset * 12 + relative_semitone


def fill_midi(doc: JianpuDoc) -> None:
    """Derive every note's ``midi`` from its digit and the key its measure is in."""
    for section in doc.sections:
        for measure, key in zip(section.measures, section.keys(doc.key_header), strict=True):
            tonic = key_header_tonic_semitone(key)
            for note in measure:
                note.midi = jianpu_note_to_midi(note, tonic)


def format_jianpu_note_text(note: JianpuNote) -> str:
    """Format a JianpuNote as the display string used in direct PDF rendering."""
    if note.is_rest:
        return '0'
    text = ''.join('·' for _ in range(note.upper_dots))
    text += note.accidental + note.symbol
    text += ''.join('·' for _ in range(note.lower_dots))
    text += duration_suffix(note.duration, note.duration_dots)
    return text


def jianpu_octave_symbol(upper_dots: int, lower_dots: int) -> str:
    """Return the jianpu-ly octave marker: single-quotes for high, commas for low."""
    if upper_dots > 0:
        return "'" * upper_dots
    if lower_dots > 0:
        return ',' * lower_dots
    return ''


# LilyPond's absolute dynamic marks — exactly the ``AbsoluteDynamicEvent``
# definitions in the bundled LilyPond 2.24.4's ly/dynamic-scripts-init.ly, not
# a list from memory. jianpu-ly itself has no list: it forwards any
# backslash word to LilyPond verbatim, so the only real authority on what is
# legal is LilyPond. All 22 were rendered through jianpu-ly and that LilyPond
# with no error and no dropped event; an unknown word (``\foo``) or a
# wrong case (``\PP``) is a LilyPond error.
#
# Hairpins (``\<`` ``\>`` ``\!``) are deliberately absent: they are spanner
# start/stop events rather than a mark on one note, which is a different
# shape of data — closer to a repeat than to a per-note attribute.
HAIRPIN_STARTS: frozenset[str] = frozenset(('<', '>'))

DYNAMIC_MARKS: frozenset[str] = frozenset((
    'ppppp', 'pppp', 'ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff', 'ffff', 'fffff',
    'fp', 'sf', 'sfp', 'sff', 'sfz', 'fz', 'sp', 'spp', 'rfz', 'n',
))

# What a note can carry besides a dynamic, as LilyPond commands, from the digit
# upwards as LilyPond stacks them. No ``\staccato``: over a digit its dot is
# the octave dot -- ``1 \staccato`` prints exactly like ``1'`` -- so a staccato
# is written as jianpu writes it, with the wedge.
ARTICULATIONS: tuple[str, ...] = ('tenuto', 'staccatissimo', 'accent', 'trill', 'fermata')
_ARTICULATION_OF_CLASS = {
    'Tenuto': 'tenuto', 'Staccato': 'staccatissimo', 'Staccatissimo': 'staccatissimo',
    'Accent': 'accent', 'Trill': 'trill', 'Fermata': 'fermata',
}


def _extract_articulations(element) -> list[str]:
    """The marks of ``ARTICULATIONS`` a music21 note carries; others (bowings, turns, breaths, strong accents) are left out."""
    found = {_ARTICULATION_OF_CLASS.get(type(mark).__name__) for mark in [*element.articulations, *element.expressions]}
    return [mark for mark in ARTICULATIONS if mark in found]


def jianpu_note_token(note: JianpuNote) -> str:
    """Produce the jianpu-ly token string for a single note, with its marks.

    Marks go right after the note's *head* token, before any
    continuation dashes: ``1 \\f - - -``, not ``1 - - - \\f``. jianpu-ly attaches a
    dynamic to the note written just before it, so after the last dash it
    would land three beats late instead of on the attack.

    A value outside ``DYNAMIC_MARKS`` / ``HAIRPIN_STARTS`` is not written: it
    could only reach here through a bug, and writing it would make LilyPond
    reject the whole file.

    The order is always end, dynamic, start: close what was running, set the
    level, open what comes next. It is a choice, not a requirement -- every
    permutation was rendered through jianpu-ly and LilyPond and gave
    pixel-identical pages and byte-identical MIDI -- so text written in
    another order is normalised without changing what is heard or printed.
    A slur's ``)`` and ``(`` come before them, in that order too.
    """
    token = _jianpu_note_token_bare(note)
    marks = []
    if note.slur_end:
        marks.append(')')
    if note.slur_start:
        marks.append('(')
    marks += [f'\\{mark}' for mark in ARTICULATIONS if mark in note.articulations]
    if note.hairpin_end:
        marks.append('\\!')
    if note.dynamic in DYNAMIC_MARKS:
        marks.append('\\' + note.dynamic)
    if note.hairpin_start in HAIRPIN_STARTS:
        marks.append('\\' + note.hairpin_start)
    if not marks:
        return token
    head, _, tail = token.partition(' ')
    return ' '.join([head, *marks] + ([tail] if tail else []))


def measure_tokens(measure: 'list[JianpuNote]') -> str:
    """The notes of one measure as jianpu-ly text, its tuplets in ``3[ ... ]``."""
    words: list[str] = []
    open_number = 0
    for i, note in enumerate(measure):
        if note.tuplet and not open_number:
            words.append(f'{note.tuplet}[')
        words.append(jianpu_note_token(note))
        following = measure[i + 1].tuplet if i + 1 < len(measure) else 0
        open_number = 0 if note.tuplet_end or following != note.tuplet else note.tuplet
        if note.tuplet and not open_number:
            words.append(']')
    return ' '.join(words)


def jianpu_token_shape(note: JianpuNote) -> tuple[int, int, int]:
    """How a note is written: (underlines, augmentation dots, trailing dashes).

    Read off the very text the serializer writes for the note, so whatever
    draws the note from these numbers draws what the text says. ``q``/``s``/``d``
    are one, two and three underlines; a trailing ``.`` is one dot. Trailing
    dashes are the ``-`` tokens written after the head, which only happens for
    a note longer than a dotted quarter (``1 -`` for a half note) -- never for
    a note the parser read, where every ``-`` is a note of its own.
    """
    head, *tail = _jianpu_note_token_bare(note).split(' ')
    lines = {'q': 1, 's': 2, 'd': 3}.get(head[0], 0)
    return lines, int(head.endswith('.')), len(tail)


def _jianpu_note_token_bare(note: JianpuNote) -> str:
    """The token for pitch, octave marker and duration only — no dynamic."""
    if note.is_rest:
        base_note = '0'
    else:
        base_note = note.accidental + note.symbol + jianpu_octave_symbol(note.upper_dots, note.lower_dots)

    tol = 0.01
    d = note.duration

    if note.is_rest:
        if abs(d - 4.0) < tol:
            return '0 - - -'
        if abs(d - 3.0) < tol:
            return '0 - -'
        if abs(d - 2.0) < tol:
            return '0 -'
        if abs(d - 1.5) < tol:
            return '0.'
        if abs(d - 1.0) < tol:
            return '0'
        if abs(d - 0.75) < tol:
            return 'q0.'
        if abs(d - 0.5) < tol:
            return 'q0'
        if abs(d - 0.375) < tol:
            return 's0.'
        if abs(d - 0.25) < tol:
            return 's0'
        if abs(d - 0.1875) < tol:
            return 'd0.'
        if abs(d - 0.125) < tol:
            return 'd0'
        return '0'

    if abs(d - 4.0) < tol:
        return f'{base_note} - - -'
    if abs(d - 3.0) < tol:
        return f'{base_note} - -'
    if abs(d - 2.0) < tol:
        return f'{base_note} -'
    if abs(d - 1.5) < tol:
        return f'{base_note}.'
    if abs(d - 1.0) < tol:
        return base_note
    if abs(d - 0.75) < tol:
        return f'q{base_note}.'
    if abs(d - 0.5) < tol:
        return f'q{base_note}'
    if abs(d - 0.375) < tol:
        return f's{base_note}.'
    if abs(d - 0.25) < tol:
        return f's{base_note}'
    if abs(d - 0.1875) < tol:
        return f'd{base_note}.'
    if abs(d - 0.125) < tol:
        return f'd{base_note}'
    return f'q{base_note}'


def normalize_jianpu_duration(duration: float) -> float:
    """Round a duration down to the nearest allowed jianpu duration value."""
    tol = 0.01
    for candidate in ALLOWED_JIANPU_DURATIONS:
        if duration + tol >= candidate:
            return candidate
    return 0.125


def infer_duration_dots(duration: float) -> int:
    """Return 1 if the duration matches a dotted note value, otherwise 0."""
    for candidate in (1.5, 0.75, 0.375, 0.1875):
        if abs(duration - candidate) < 0.01:
            return 1
    return 0


def clone_jianpu_note(note: JianpuNote, duration: float, is_first_fragment: bool = True) -> JianpuNote:
    """Clone a JianpuNote with a new duration (auto-normalised and dotted).

    *is_first_fragment*: when a note is split into several duration-limited
    fragments (see ``repair_jianpu_measure``'s ``split_duration_chunks`` loop),
    only the *first* fragment keeps what is anchored to the note's attack:

    * the syllable — jianpu-ly counts every emitted token as one lyric slot, so
      carrying it onto every fragment would desync all following lyrics by
      the fragment count minus one;
    * the dynamic, the articulations and any hairpin or slur start/end — they mark where the note begins;
      repeating them on each fragment would print the same mark several
      times in a row.
    """
    normalized_duration = normalize_jianpu_duration(duration)
    return JianpuNote(
        symbol=note.symbol,
        accidental=note.accidental,
        upper_dots=note.upper_dots,
        lower_dots=note.lower_dots,
        duration=normalized_duration,
        duration_dots=infer_duration_dots(normalized_duration),
        midi=note.midi,
        is_rest=note.is_rest,
        lyrics=note.lyrics if is_first_fragment else {},
        dynamic=note.dynamic if is_first_fragment else '',
        hairpin_start=note.hairpin_start if is_first_fragment else '',
        hairpin_end=note.hairpin_end if is_first_fragment else False,
        articulations=note.articulations if is_first_fragment else [],
        slur_start=note.slur_start and is_first_fragment,
        slur_end=note.slur_end and is_first_fragment,
    )


def split_duration_chunks(duration: float) -> list[float]:
    """Split a remaining duration into allowed jianpu chunks (greedy, largest first).

    Returns [] for duration <= tol: 旧实现兜底返回 [0.125]，会凭空造出不存在的
    时值——调用方拿它填 gap 时全部有 > tol 守卫，从不依赖该兜底；而病态路径
    （capacity≤0 的 append_element_chunks 循环）恰恰靠这个假音符"推进"位置，
    生成整片垃圾。空列表让调用方显式面对"无可分配时值"。
    """
    remaining = max(float(duration), 0.0)
    chunks: list[float] = []
    tol = 0.01
    while remaining > tol:
        piece = normalize_jianpu_duration(remaining)
        piece = min(piece, remaining)
        if piece <= tol:
            piece = min(0.125, remaining)
        chunks.append(piece)
        remaining -= piece
    return chunks


# ── Integer 64th-note unit validation (matches jianpu-ly.py's barLength arithmetic) ──────────

# jianpu-ly.py sets barLength = int(64 * num / denom) and uses integer Fraction arithmetic.
# Map each allowed quarter-length duration to its 64th-note unit count.
_DURATION_TO_UNITS: dict[float, int] = {
    4.0: 64, 3.0: 48, 2.0: 32, 1.5: 24, 1.0: 16,
    0.75: 12, 0.5: 8, 0.375: 6, 0.25: 4, 0.1875: 3, 0.125: 2,
}
_ALLOWED_UNITS_DESC: list[tuple[int, float]] = sorted(
    ((u, d) for d, u in _DURATION_TO_UNITS.items()), reverse=True
)  # [(64, 4.0), (48, 3.0), ..., (2, 0.125)]

# Jianpu-ly anacrusis (弱起) duration code mapping.
# Key: pickup duration in quarter lengths (QL); Value: duration code written after ',' in time sig.
# The code is the note-type denominator for \partial in LilyPond:
#   '4' = quarter note pickup (1.0 QL), '8' = eighth (0.5 QL), '16' = sixteenth (0.25 QL), etc.
# jianpu-ly.py line ~1170 uses the same table but keyed in quavers (1 quaver = 0.5 QL),
# so quaver key N maps to our QL key N*0.5 (e.g. quaver 2 → QL 1.0 → code '4').
_QL_TO_ANACRUSIS_CODE: dict[float, str] = {
    0.25: '16', 0.375: '16.', 0.5: '8', 0.75: '8.',
    1.0: '4', 1.5: '4.', 2.0: '2', 3.0: '2.', 4.0: '1', 6.0: '1.',
}
# Anacrusis code → 64th-note units (1 quarter = 16 units)
_ANACRUSIS_CODE_TO_UNITS: dict[str, int] = {
    code: round(ql * 16) for ql, code in _QL_TO_ANACRUSIS_CODE.items()
}

# 安全上限：超过此数量的小节被认为是 MusicXML 解析异常（内部偏移错误）
# 将在日志中发出警告并截断。600 小节 ≈ 150 拍 4/4 = 已足够容纳给小篇音乐。
MAX_SANE_BARS = 600


_VOLTA_LABEL_UNSAFE_RE = re.compile(r'[^0-9,.\- ]')


def volta_label(number: str) -> str:
    """Turn a MusicXML ending number into a bracket label: ``'1'`` → ``'1.'``.

    MusicXML allows ``"1, 2"`` for an ending taken on several passes, so commas
    and spaces survive; anything else is dropped rather than written into a
    LilyPond string literal. Returns ``''`` when nothing printable is left.
    """
    label = _VOLTA_LABEL_UNSAFE_RE.sub('', str(number or '')).strip()
    if not label:
        return ''
    return label if label.endswith('.') else f'{label}.'
