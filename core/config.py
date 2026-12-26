# core/config.py — constants, dataclasses, global logger
import logging
from dataclasses import dataclass, field
from enum import Enum
from fractions import Fraction
from typing import Optional

# Jianpu note name map (Western pitch → numbered notation digit)
JIANPU_MAP = {
    'C': '1',
    'D': '2',
    'E': '3',
    'F': '4',
    'G': '5',
    'A': '6',
    'B': '7',
}

CJK_FONT_CANDIDATES = [
    ('Meiryo', r'%SystemRoot%\Fonts\meiryo.ttc'),
    ('Yu Gothic', r'%SystemRoot%\Fonts\YuGothM.ttc'),
    ('MS Gothic', r'%SystemRoot%\Fonts\msgothic.ttc'),
    ('Microsoft YaHei', r'%SystemRoot%\Fonts\msyh.ttc'),
    ('Microsoft JhengHei', r'%SystemRoot%\Fonts\msjh.ttc'),
    ('SimSun', r'%SystemRoot%\Fonts\simsun.ttc'),
    ('SimHei', r'%SystemRoot%\Fonts\simhei.ttf'),
    ('Microsoft YaHei Bold', r'%SystemRoot%\Fonts\msyhbd.ttc'),
]

ALLOWED_JIANPU_DURATIONS = [4.0, 3.0, 2.0, 1.5, 1.0, 0.75, 0.5, 0.375, 0.25, 0.1875, 0.125]
SUPPORTED_INPUT_SUFFIXES = {'.pdf', '.png', '.jpg', '.jpeg'}
# Audio inputs routed to the piano-transcription engine (audio → MIDI → MusicXML).
# Only formats decodable by the bundled libsndfile (via soundfile) are accepted:
# WAV/FLAC/OGG/MP3 are all supported by libsndfile 1.2.2. .m4a/AAC is intentionally
# excluded — libsndfile can't decode it and no ffmpeg is bundled, so accepting it
# would only produce a silent "audio read failed" for the user (verified 2026-07-11).
SUPPORTED_AUDIO_SUFFIXES = {'.mp3', '.wav', '.flac', '.ogg'}
ENABLE_LYRICS_OUTPUT = True
MAX_AUDIVERIS_SECONDS = 1800
MAX_HOMR_SECONDS = 900
MAX_LILYPOND_SECONDS = 600
MAX_JIANPU_LY_SECONDS = 120
DEFAULT_AUDIVERIS_MIN_JAVA_VERSION = 25
RUNTIME_ASSETS_DIR_NAME = 'package-assets'
AUDIVERIS_RUNTIME_DIR_NAME = 'audiveris-runtime'
LILYPOND_RUNTIME_DIR_NAME = 'lilypond-runtime'
WAIFU2X_RUNTIME_DIR_NAME = 'waifu2x-runtime'
REALESRGAN_RUNTIME_DIR_NAME = 'realesrgan-runtime'
OMR_ENGINE_DIR_NAME = 'omr_engine'
AUDIVERIS_INSTALL_DIR_NAME = 'Audiveris'
# Version of the Audiveris source pinned by the omr_engine/audiveris submodule.
# Only used to build the *fallback* directory / installer names below, for setups
# where an official source or MSI release is dropped next to the repo instead of
# checking the submodule out. Bump it together with the submodule pin — it is the
# single place the version appears, so grep-and-replace is not needed elsewhere.
AUDIVERIS_PINNED_VERSION = '5.11.0'
AUDIVERIS_SOURCE_DIR_NAMES = ('audiveris', f'audiveris-{AUDIVERIS_PINNED_VERSION}')
HOMR_SOURCE_DIR_NAME = 'homr'
CONVERSION_HISTORY_FILE = 'conversion_history.json'
CONVERSION_PIPELINE_VERSION = 7
APP_VERSION = '0.5.3'
AUDIVERIS_MSI_NAMES = [
    f'Audiveris-{AUDIVERIS_PINNED_VERSION}-windows-x86_64.msi',
    'Audiveris.msi',
    'audiveris.msi',
]


# Super-resolution engine
class SREngine(Enum):
    """Available super-resolution upscaling engines.

    WAIFU2X:    waifu2x-ncnn-vulkan; optimised for line-art (current default).
    REALESRGAN: Real-ESRGAN anime model; generally better quality for sheet music.
                Prefers realesrgan-ncnn-vulkan binary, falls back to Python script.
    """
    WAIFU2X = 'waifu2x'
    REALESRGAN = 'realesrgan'


# OMR engine
class OMREngine(Enum):
    """Available optical music recognition engines.

    AUTO:      Auto-select by input (recommended): images → Homr; vector PDF →
               Audiveris; bitmap (scanned) PDF → Homr. See pipeline.py routing.
    AUDIVERIS: Java-based traditional OMR; accepts PDF/image; outputs MusicXML (.mxl).
               Requires a local JDK + Audiveris installation.
    HOMR:      End-to-end DL OMR via homr; accepts images and PDFs (multi-page
               supported, pages converted to PNG); outputs .musicxml.
    """
    AUTO = 'auto'
    AUDIVERIS = 'audiveris'
    HOMR = 'homr'

# Global logger (initialised lazily by utils.setup_logging)
# LOG_FILE_PATH 是可变状态，定义在 core/utils.py
LOGGER = logging.getLogger('convert')


# Dataclasses
@dataclass(frozen=True)
class AppConfig:
    """Application directory layout and OMR engine selection."""
    input_dir_name: str = 'Input'
    output_dir_name: str = 'Output'
    temp_dir_name: str = 'omr-temp'
    logs_dir_name: str = 'logs'
    omr_engine: OMREngine = OMREngine.AUDIVERIS


@dataclass
class ConversionSummary:
    """Batch conversion counters and per-status file lists."""
    total: int = 0
    success: int = 0
    skipped: int = 0
    failed: int = 0
    generated_pdfs: list[str] = field(default_factory=list)
    skipped_files: list[str] = field(default_factory=list)
    failed_files: list[str] = field(default_factory=list)


def tuplet_fit(number: int) -> int:
    """How many notes' time a tuplet of *number* notes takes, by jianpu-ly's rule for ``N[``: 3 -> 2, 5 to 7 -> 4."""
    power = 2
    while power < number:
        power *= 2
    return number * 3 // 2 if power == number else power // 2


@dataclass
class JianpuNote:
    """A single jianpu note or rest: pitch, accidental, octave dots, duration, MIDI pitch."""
    symbol: str
    accidental: str
    upper_dots: int
    lower_dots: int
    duration: float
    duration_dots: int
    midi: Optional[int]
    is_rest: bool
    # Multi-verse lyrics anchored to this note: verse number -> (syllable text,
    # hyphenated-to-next-syllable). Anchoring to the note (rather than a free-floating
    # text stream) means inserting/deleting notes never desyncs the lyrics — see
    # docs/修复计划2与简谱编辑器规划.md's B10.4 for the rationale.
    lyrics: dict[int, tuple[str, bool]] = field(default_factory=dict)
    # A LilyPond absolute dynamic mark attached to this note, without its
    # backslash ('p', 'mf', 'sfz', ...), or '' for none. Anchored to the note
    # for the same reason lyrics are: jianpu-ly applies ``\p`` to the
    # preceding note, so inserting or deleting notes must not move it. The
    # allowed values are ``primitives.DYNAMIC_MARKS``.
    dynamic: str = ''
    # Hairpins, as jianpu-ly writes them: post-events on the note written just
    # before, so they anchor to notes like a dynamic does. ``hairpin_start`` is
    # '<' (crescendo) or '>' (decrescendo) when one begins on this note;
    # ``hairpin_end`` is True for a ``\!`` on this note. Pairing a start with its
    # end is left to whoever draws them: storing the two halves where they were
    # written is what keeps an unfinished one (normal while typing) representable.
    hairpin_start: str = ''
    hairpin_end: bool = False
    # Tuplets (stage 7.1): every note of one carries its number (3 for a
    # triplet), the last one ``tuplet_end``. ``duration`` stays as written --
    # an eighth of a triplet is 0.5 -- and ``quarters`` is how long it sounds.
    tuplet: int = 0
    tuplet_end: bool = False
    # Marks printed over the note, in the order of ``primitives.ARTICULATIONS``, each at most once (stage 7.3).
    articulations: list[str] = field(default_factory=list)
    # Slurs (stage 7.2): one begins or ends on this note. Always paired within a
    # section, never nested; a note may end one and begin the next.
    slur_start: bool = False
    slur_end: bool = False

    @property
    def quarters(self) -> Fraction:
        """How long the note sounds. Exact, so that three thirds make a beat however many are added up."""
        length = Fraction(self.duration)
        return length * tuplet_fit(self.tuplet) / self.tuplet if self.tuplet else length


def change_kind(token: str) -> str:
    """What an entry of ``JianpuSection.changes`` changes: 'meter', 'key' or 'tempo'."""
    return 'tempo' if token.startswith('4=') else 'key' if '=' in token else 'meter'


@dataclass
class JianpuSection:
    """One part of a jianpu-ly document: what stands between two ``NextPart``.

    ``time_sig`` is the meter it opens with; the key it opens with is the
    document's. ``changes`` has those that come later.
    """
    time_sig: str
    measures: list[list[JianpuNote]] = field(default_factory=list)
    # Body-level repeat structure: the ``R{`` / ``R3{`` / ``A{`` / ``}`` words
    # and the alternative separators, as ``{'at': <measure index>, 'token':
    # <word>}`` in reading order. ``at`` is the measure the word comes *before*
    # (``len(measures)`` for one trailing the last measure), so the notes stay
    # plain measures and nothing about addressing a note changes.
    #
    # Separate from ``JianpuDoc.repeat_barlines``, which is the OMR bypass: a
    # barline *glyph* injected into the .ly afterwards. These are the real
    # thing -- jianpu-ly turns them into ``\repeat volta`` and
    # ``\alternative``, which repeat in the MIDI and can carry 1./2. brackets.
    # Both stay (6.2c): most repeats OMR recognises print no opening ``|:``,
    # which the body syntax cannot leave out.
    repeats: list[dict] = field(default_factory=list)
    # The meters, keys and tempos that take over on the way (stage 7.4), pinned to
    # measures like ``repeats``: ``{'at': 8, 'token': '3/4'}``, ``'1=D'``, ``'4=80'``.
    # A tempo holds for all parts, and only the first part has them.
    changes: list[dict] = field(default_factory=list)

    def _in_force(self, first: str, kind: str) -> list[str]:
        taking_over = {c['at']: c['token'] for c in self.changes if change_kind(c['token']) == kind}
        out: list[str] = []
        for index in range(len(self.measures)):
            first = taking_over.get(index, first)
            out.append(first)
        return out

    def meters(self) -> list[str]:
        """The time signature each measure is in."""
        return self._in_force(self.time_sig, 'meter')

    def keys(self, key_header: str) -> list[str]:
        """The key each measure is in, *key_header* being the document's."""
        return self._in_force(key_header, 'key')


@dataclass
class JianpuDoc:
    """Editor-model form of a jianpu-ly document (修复计划2 B3, 方案 C).

    The 唯一事实源 (single source of truth) for the graphical editor: parsed
    from jianpu-ly text (``core.notation.jianpu.parser.parse_jianpu_ly_text``)
    and serialized back to it (``core.notation.jianpu.build_jianpu_ly_text_from_doc``).
    ``midi`` on each note is populated by the parser (阶段3.1, via
    ``primitives.jianpu_note_to_midi``) for real notes; dash-continuation
    notes and rests keep ``None`` — a dash's pitch depends on the note it
    continues, resolved later by whatever merges dashes into one sustained
    note (not the parser's job).
    """
    title: str
    composer: str = ''
    key_header: str = '1=C'
    tempo: int = 0
    sections: list[JianpuSection] = field(default_factory=list)
    voice_groups: list[list[int]] = field(default_factory=list)
    # The header's repeat marks, by measure of the first part (see score_repeats()):
    # not in the text, so the parser leaves them empty and webui/editor.py fills them in.
    repeat_barlines: dict[int, dict[str, bool]] = field(default_factory=dict)
    volta_brackets: list[dict] = field(default_factory=list)
