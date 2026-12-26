# tests/test_jianpu_parser.py — unit tests for the 阶段2 jianpu-ly parser
# (core/notation/jianpu/parser.py). See 修复计划2与简谱编辑器规划.md B3/B6.
import glob
import os

import pytest

from core.notation.jianpu import build_jianpu_ly_text_from_doc
from core.notation.jianpu.parser import JianpuParseError, parse_jianpu_ly_text
from core.notation.jianpu.primitives import build_lyric_lines
from core.notation.jianpu.render_json import jianpu_section_to_render_json

GOLDEN_DIR = os.path.join(os.path.dirname(__file__), 'fixtures', 'golden')


def test_parses_title_composer_key_tempo():
    body = '% jianpu-ly.py\ntitle=My Title\ncomposer=Someone\n1=C\n4/4\n4=120\n\n1 2 3 4 |\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.title == 'My Title'
    assert doc.composer == 'Someone'
    assert doc.key_header == '1=C'
    assert doc.tempo == 120


def test_title_and_composer_values_may_contain_spaces():
    body = 'title=Scarborough Fair-Flauta\n1=C\n4/4\n\n1 2 3 4 |\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.title == 'Scarborough Fair-Flauta'


def test_minor_key_header_preserved_verbatim():
    doc = parse_jianpu_ly_text('title=T\n6=G\n4/4\n\n6 7 1 2 |\n')
    assert doc.key_header == '6=G'


def test_single_section_measure_grouping():
    doc = parse_jianpu_ly_text('4/4\n\n1 2 3 4 | 5 6 7 1 |\n')
    assert len(doc.sections) == 1
    assert doc.sections[0].time_sig == '4/4'
    assert len(doc.sections[0].measures) == 2
    assert [n.symbol for n in doc.sections[0].measures[0]] == ['1', '2', '3', '4']
    assert [n.symbol for n in doc.sections[0].measures[1]] == ['5', '6', '7', '1']


@pytest.mark.parametrize(('token', 'expect'), [
    ('1', {'symbol': '1', 'accidental': '', 'upper_dots': 0, 'lower_dots': 0, 'duration': 1.0, 'is_rest': False}),
    ('0', {'symbol': '0', 'accidental': '', 'upper_dots': 0, 'lower_dots': 0, 'duration': 1.0, 'is_rest': True}),
    ('b2', {'symbol': '2', 'accidental': 'b', 'upper_dots': 0, 'lower_dots': 0, 'duration': 1.0, 'is_rest': False}),
    ("#4", {'symbol': '4', 'accidental': '#', 'upper_dots': 0, 'lower_dots': 0, 'duration': 1.0, 'is_rest': False}),
    ("1'", {'symbol': '1', 'accidental': '', 'upper_dots': 1, 'lower_dots': 0, 'duration': 1.0, 'is_rest': False}),
    ("4''", {'symbol': '4', 'accidental': '', 'upper_dots': 2, 'lower_dots': 0, 'duration': 1.0, 'is_rest': False}),
    ('1,', {'symbol': '1', 'accidental': '', 'upper_dots': 0, 'lower_dots': 1, 'duration': 1.0, 'is_rest': False}),
    ("q2'.", {'symbol': '2', 'accidental': '', 'upper_dots': 1, 'lower_dots': 0, 'duration': 0.75, 'is_rest': False}),
    ("s3'", {'symbol': '3', 'accidental': '', 'upper_dots': 1, 'lower_dots': 0, 'duration': 0.25, 'is_rest': False}),
    ("d1'", {'symbol': '1', 'accidental': '', 'upper_dots': 1, 'lower_dots': 0, 'duration': 0.125, 'is_rest': False}),
    ('6,.', {'symbol': '6', 'accidental': '', 'upper_dots': 0, 'lower_dots': 1, 'duration': 1.5, 'is_rest': False}),
])
def test_note_token_shapes_decode_correctly(token, expect):
    doc = parse_jianpu_ly_text(f'4/4\n\n{token} |\n')
    note = doc.sections[0].measures[0][0]
    for field, value in expect.items():
        assert getattr(note, field) == value, f'{token}: {field}'
    # 阶段3.1: 休止符仍不计算 midi，真实音符现在都会算出 midi（见 parser.py 模块文档）
    if expect['is_rest']:
        assert note.midi is None
    else:
        assert note.midi is not None


@pytest.mark.parametrize(('token', 'prefix_ql'), [('-', 1.0), ('q-', 0.5), ('s-', 0.25), ('d-', 0.125)])
def test_dash_continuation_tokens_decode_as_their_own_note(token, prefix_ql):
    doc = parse_jianpu_ly_text(f'4/4\n\n1 {token} |\n')
    dash_note = doc.sections[0].measures[0][1]
    assert dash_note.symbol == '-'
    assert dash_note.is_rest is False
    assert dash_note.accidental == ''
    assert dash_note.upper_dots == 0 and dash_note.lower_dots == 0
    assert dash_note.duration == prefix_ql


def test_multi_dash_note_is_one_token_group_not_merged():
    # "1 - -" is jianpu-ly's own encoding for a single 3.0-QL note (docs §1.5) —
    # the parser must NOT try to collapse it into one JianpuNote; each word
    # decodes independently (1.0 + 1.0 + 1.0), and it's the *serializer's* job
    # (not the parser's) to reconstitute the compact multi-dash form on output.
    doc = parse_jianpu_ly_text('4/4\n\n1 - - |\n')
    measure = doc.sections[0].measures[0]
    assert [n.symbol for n in measure] == ['1', '-', '-']
    assert [n.duration for n in measure] == [1.0, 1.0, 1.0]


def test_anacrusis_preserved_verbatim_in_time_sig():
    doc = parse_jianpu_ly_text('3/4,8\n\nq1 | 1 2 3 |\n')
    assert doc.sections[0].time_sig == '3/4,8'


def test_nextpart_starts_a_new_section_and_resets_time_sig_tracking():
    body = '4/4\n\n1 2 3 4 |\nNextPart\n2/4\n\n5 6 |\n'
    doc = parse_jianpu_ly_text(body)
    assert len(doc.sections) == 2
    assert doc.sections[0].time_sig == '4/4'
    assert doc.sections[1].time_sig == '2/4'
    assert len(doc.sections[0].measures) == 1
    assert len(doc.sections[1].measures) == 1


def test_a_meter_and_a_key_may_change_inside_a_part():
    doc = parse_jianpu_ly_text('1=C\n4/4\n1 2 3 4 |\n3/4\n1=D\n1 6 7 | 1 1 1 |\nNextPart\n4/4\n1 1 1 1 |\n')
    first, second = doc.sections
    assert first.changes == [{'at': 1, 'token': '3/4'}, {'at': 1, 'token': '1=D'}] and second.changes == []
    assert first.meters() == ['4/4', '3/4', '3/4'] and first.keys('1=C') == ['1=C', '1=D', '1=D']
    assert [n.midi for n in first.measures[1]] == [62, 71, 73] and second.measures[0][0].midi == 60


def test_the_tempo_may_change_inside_the_first_part():
    body = '1=C\n4/4\n4=120\n1 2 3 4 |\n4=80\n1 2 3 4 |\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.tempo == 120 and doc.sections[0].changes == [{'at': 1, 'token': '4=80'}]
    assert doc.sections[0].meters() == ['4/4', '4/4'] and doc.sections[0].keys('1=C') == ['1=C', '1=C']
    assert '\n4=80\n1 2 3 4 |' in build_jianpu_ly_text_from_doc(doc)
    render = jianpu_section_to_render_json(doc.sections[0], doc.key_header, doc.tempo)
    assert render['tempos'] == [{'start': 0, 'qpm': 120}, {'start': 4.0, 'qpm': 80}]
    with pytest.raises(JianpuParseError):
        parse_jianpu_ly_text(body + 'NextPart\n4/4\n1 2 3 4 |\n4=60\n1 2 3 4 |\n')
    with pytest.raises(JianpuParseError):      # the first part's 4=80 is in force by then
        parse_jianpu_ly_text(body + 'NextPart\n4/4\n1 2 3 4 |\n4=120\n1 2 3 4 |\n')


@pytest.mark.parametrize('body', [
    '1 2 3/4 3 4 |',                       # not at a barline
    '1 2 3 4 | 3/4,8 q1 | 1 2 3 |',        # a pickup in the middle
    'R{ 1 2 3 4 | 3/4 1 2 3 }',            # inside a repeat
    'R{ 1 2 3 4 } 3/4 A{ 1 2 3 | 1 2 3 }',
    '1 2 3 4 |\n3/4',                      # no measure after it
    '1 2 3 4 |\n1=D\nNextPart\n4/4\n1 2 3 4 |',
])
def test_where_a_meter_may_not_change(body):
    with pytest.raises(JianpuParseError):
        parse_jianpu_ly_text(f'1=C\n4/4\n{body}\n')


def test_a_change_after_a_repeat_goes_back_where_it_was():
    text = '1=C\n4/4\nR{ 1 2 3 4 }\n3/4\nR{ 1 2 3 } 5 6 7 |\n'
    assert text.split('4/4\n')[1] in build_jianpu_ly_text_from_doc(parse_jianpu_ly_text(text))


def test_key_title_composer_tempo_are_document_level_not_per_section():
    # 2026-08-05 correction (docs/jianpu-ly-syntax.md §1.6): only time_sig
    # repeats after NextPart in real files; key/title/composer/tempo don't.
    body = 'title=T\ncomposer=C\n1=D\n4/4\n4=100\n\n1 |\nNextPart\n3/4\n\n2 3 4 |\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.title == 'T' and doc.composer == 'C' and doc.key_header == '1=D' and doc.tempo == 100
    assert len(doc.sections) == 2


def test_comment_lines_are_ignored():
    body = '% jianpu-ly.py\n% a full-line comment\ntitle=T\n1=C\n4/4\n\n1 2 3 4 |\n% trailing comment\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.title == 'T'
    assert len(doc.sections[0].measures) == 1


def test_crlf_line_endings_do_not_corrupt_header_lines():
    body = 'title=T\r\n1=C\r\n4/4\r\n\r\n1 2 3 4 |\r\n'
    doc = parse_jianpu_ly_text(body)
    assert doc.title == 'T'
    assert doc.key_header == '1=C'
    assert len(doc.sections[0].measures) == 1


def test_unrecognized_token_raises_with_position():
    with pytest.raises(JianpuParseError) as exc_info:
        parse_jianpu_ly_text("4/4\n\n1 2 qi' 4 |\n")
    err = exc_info.value
    assert err.token == "qi'"
    assert err.line == 3


def test_historical_ocr_garbage_tokens_raise():
    for bad in ('qo', '?,'):
        with pytest.raises(JianpuParseError):
            parse_jianpu_ly_text(f'4/4\n\n{bad} 1 |\n')


def test_lyric_lines_attach_syllables_to_notes():
    # 阶段5.2.5: lyrics are parsed into JianpuNote.lyrics (they used to raise).
    # Alignment is positional over non-rest notes, mirroring build_lyric_lines.
    doc = parse_jianpu_ly_text('4/4\n\n1 2 3 4 |\nL: syl- la- ble\n')
    notes = doc.sections[0].measures[0]
    assert notes[0].lyrics == {1: ('syl', True)}, 'trailing hyphen means "same word as next"'
    assert notes[1].lyrics == {1: ('la', True)}
    assert notes[2].lyrics == {1: ('ble', False)}
    assert notes[3].lyrics == {}, 'no token left for the 4th note'


def test_lyric_underscore_skips_a_note_without_shifting_the_rest():
    doc = parse_jianpu_ly_text('4/4\n\n1 2 3 4 |\nL: one _ three\n')
    notes = doc.sections[0].measures[0]
    assert notes[0].lyrics == {1: ('one', False)}
    assert notes[1].lyrics == {}, '_ means this note has no syllable'
    assert notes[2].lyrics == {1: ('three', False)}, 'and the next syllable does not slide onto it'


def test_lyric_rests_consume_no_syllable():
    doc = parse_jianpu_ly_text('4/4\n\n1 0 2 |\nL: aa bb\n')
    notes = doc.sections[0].measures[0]
    assert notes[0].lyrics == {1: ('aa', False)}
    assert notes[1].lyrics == {}, 'the rest is skipped entirely'
    assert notes[2].lyrics == {1: ('bb', False)}


def test_lyric_continuation_dashes_consume_no_syllable():
    # A dash is a tie continuation, and jianpu-ly renders it as a real tie
    # (`c4 ~ c4`). Under \lyricsto a tied group takes ONE syllable, on its first
    # note -- verified by rendering `1 - 2 3 | 4 5 6 7` with eight syllables and
    # seeing seven engraved, one per notehead. Letting the dash eat a token
    # pushes every later syllable onto the wrong note.
    doc = parse_jianpu_ly_text('4/4\n\n1 - 2 3 |\nL: aa bb cc\n')
    notes = doc.sections[0].measures[0]
    assert notes[0].lyrics == {1: ('aa', False)}
    assert notes[1].symbol == '-'
    assert notes[1].lyrics == {}, 'the dash is part of the note before it'
    assert notes[2].lyrics == {1: ('bb', False)}, 'the next syllable does not slide onto the dash'
    assert notes[3].lyrics == {1: ('cc', False)}


def test_lyric_dashes_and_rests_are_skipped_together():
    doc = parse_jianpu_ly_text('4/4\n\n1 - 0 2 |\nL: aa bb\n')
    notes = doc.sections[0].measures[0]
    assert [n.symbol for n in notes] == ['1', '-', '0', '2']
    assert notes[0].lyrics == {1: ('aa', False)}
    assert notes[1].lyrics == {}
    assert notes[2].lyrics == {}
    assert notes[3].lyrics == {1: ('bb', False)}


def test_lyric_verse_numbers_and_cjk_prefix():
    doc = parse_jianpu_ly_text('4/4\n\n1 2 |\nL: one two\nL: 2. uno dos\nH: 3. 一 二\n')
    notes = doc.sections[0].measures[0]
    assert notes[0].lyrics == {1: ('one', False), 2: ('uno', False), 3: ('一', False)}
    assert notes[1].lyrics == {1: ('two', False), 2: ('dos', False), 3: ('二', False)}


def test_hanzi_line_gives_every_hanzi_its_own_note():
    # As jianpu-ly's do_hanzi_spacing splits it, spaces or not; '_' joins two on one note.
    doc = parse_jianpu_ly_text('4/4\n\n1 2 3 4 | 5 6 7 1 |\nH: 春眠不，觉《晓 处_处 闻 la\n')
    notes = [n for m in doc.sections[0].measures for n in m]
    assert [n.lyrics[1][0] for n in notes] == ['春', '眠', '不，', '觉', '《晓', '处处', '闻', 'la']


@pytest.mark.parametrize('line', [
    'H: 春 眠 不， 觉 《晓 处_处 闻 la',
    'H: 天，_地 a 春_《眠_不 觉 晓 处 处 闻',
    'L: 春 _ 不， 觉 _ 处处 闻 la',
    'H: 天 b_地 la_《不” 觉',            # hanzi after Latin: whether it splits depends on earlier tokens
    'H: 春 眠 不',                        # shorter than the music: not a gap
    'L: 天 a_b 不 觉 晓 处 处 闻',         # H: would swallow the '_'
])
def test_hanzi_lyrics_survive_a_write_back(line):
    # The last one has gaps: H: has no skip token, so it must come back as L:, not vanish.
    doc = parse_jianpu_ly_text(f'4/4\n\n1 2 3 4 | 5 6 7 1 |\n{line}\n')
    assert build_lyric_lines(doc.sections[0].measures) == [line]


@pytest.mark.parametrize(('lines', 'verses'), [
    ('H: 春眠不觉\nH: 2.处处闻啼', {1: ('春', False), 2: ('处', False)}),
    ('H: 春眠不觉\nH: 2．处处闻啼', {1: ('春', False), 2: ('处', False)}),
    ('L: a b c d\nL: 2.e f g h', {1: ('a', False), 2: ('e', False)}),
    ('L: a b c d\nL: e f g h', {1: ('a', False), 2: ('e', False)}),
])
def test_a_second_lyric_line_never_overwrites_the_first(lines, verses):
    doc = parse_jianpu_ly_text(f'4/4\n\n1 2 3 4 |\n{lines}\n')
    assert doc.sections[0].measures[0][0].lyrics == verses


def test_inserting_a_note_into_a_hanzi_verse_keeps_the_lyrics():
    doc = parse_jianpu_ly_text('4/4\n\n1 2 3 4 |\nH: 春 眠 不 觉\n')
    measure = doc.sections[0].measures[0]
    measure[1].lyrics = {}
    assert build_lyric_lines([measure]) == ['L: 春 _ 不 觉']


def test_lyric_line_longer_than_the_music_is_tolerated():
    # 不阻断原则: a miscount must not cost the user the file.
    doc = parse_jianpu_ly_text('4/4\n\n1 2 |\nL: a b c d e\n')
    notes = doc.sections[0].measures[0]
    assert [n.lyrics[1][0] for n in notes] == ['a', 'b']


def test_lyrics_belong_to_their_own_section():
    doc = parse_jianpu_ly_text(
        '4/4\n\n1 2 |\nL: aa bb\nNextPart\n4/4\n\n3 4 |\nL: cc dd\n')
    assert doc.sections[0].measures[0][0].lyrics == {1: ('aa', False)}
    assert doc.sections[1].measures[0][0].lyrics == {1: ('cc', False)}


def test_excluded_lilypond_block_raises():
    with pytest.raises(JianpuParseError):
        parse_jianpu_ly_text('4/4\n\nLP:\nsome code\n:LP\n1 2 3 4 |\n')


# Every golden fixture now parses: "Scarborough Fair-Flauta" used to be the one
# exception because of its L:/H: lyric lines, which 阶段5.2.5 taught the parser
# to read into JianpuNote.lyrics instead of rejecting.
_KNOWN_OUT_OF_SCOPE: set[str] = set()


def test_parses_all_golden_fixtures_without_raising():
    files = glob.glob(os.path.join(GOLDEN_DIR, '*.jly.txt'))
    assert len(files) >= 10, 'expected the golden fixture set to be present'
    for path in files:
        with open(path, encoding='utf-8') as f:
            body = f.read()
        if os.path.basename(path) in _KNOWN_OUT_OF_SCOPE:
            with pytest.raises(JianpuParseError):
                parse_jianpu_ly_text(body)
            continue
        doc = parse_jianpu_ly_text(body)
        assert doc.sections, f'{path}: expected at least one section'
        assert any(m for section in doc.sections for m in section.measures), \
            f'{path}: expected at least one non-empty measure'


def test_golden_fixtures_get_non_none_midi_for_real_notes():
    # 阶段3.1: every real (non-rest, non-dash) note parsed from a golden
    # fixture must come out with a computed .midi — only rests and dash
    # continuations are allowed to keep None (see parser.py module docstring).
    files = glob.glob(os.path.join(GOLDEN_DIR, '*.jly.txt'))
    checked_any_note = False
    for path in files:
        if os.path.basename(path) in _KNOWN_OUT_OF_SCOPE:
            continue
        with open(path, encoding='utf-8') as f:
            doc = parse_jianpu_ly_text(f.read())
        for section in doc.sections:
            for measure in section.measures:
                for note in measure:
                    if note.is_rest or note.symbol in ('-', '?'):
                        assert note.midi is None, f'{path}: expected None midi for {note.symbol!r}'
                        continue
                    checked_any_note = True
                    assert note.midi is not None, f'{path}: expected computed midi for {note.symbol!r}'
    assert checked_any_note, 'expected at least one real note across the golden fixture set'


@pytest.mark.parametrize('join, change', [('NextPart\n', '4=80'), ('NextPart\n', '1=D')])
def test_a_part_with_its_own_tempo_or_key_is_refused(join, change):
    # Taken silently, the later one became the whole score's on the next graphical edit.
    with pytest.raises(JianpuParseError):
        parse_jianpu_ly_text(f'1=C\n4=120\n4/4\n1 2 3 4 |\n{join}{change}\n4/4\n1 2 3 4 |\n')


def test_the_same_key_and_tempo_may_be_written_again():
    doc = parse_jianpu_ly_text('1=C\n4=120\n4/4\n1 2 3 4 |\nNextPart\n1=C\n4=120\n4/4\n1 2 3 4 |\n')
    assert (doc.key_header, doc.tempo, len(doc.sections)) == ('1=C', 120, 2)
