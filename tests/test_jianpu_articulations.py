# tests/test_jianpu_articulations.py — marks over notes, from MusicXML to text, model and drawing (stage 7.3).
import re
from pathlib import Path

import pytest
from music21 import articulations, converter, expressions, stream

from core.config import JianpuNote
from core.notation.jianpu import build_jianpu_ly_text, build_jianpu_ly_text_from_doc
from core.notation.jianpu.doc_json import jianpu_doc_from_dict, jianpu_doc_to_dict
from core.notation.jianpu.parser import JianpuParseError, parse_jianpu_ly_text
from core.notation.jianpu.primitives import ARTICULATIONS, jianpu_note_token
from core.notation.jianpu.render_json import jianpu_section_to_render_json

HEAD = '1=C\n4/4\n'


def _score(notes):
    return stream.Score([converter.parse('tinyNotation: ' + notes)])


@pytest.mark.parametrize('line', [
    '1 \\accent 2 \\tenuto \\fermata 3 - |',
    '1 ( \\staccatissimo \\f 2 ) \\trill 3 4 |',
    '3[ q1 \\accent q2 q3 ] 4 5 6 |',
])
def test_marks_survive_the_trip_through_the_editor(line):
    doc = parse_jianpu_ly_text(HEAD + line)
    text = build_jianpu_ly_text_from_doc(jianpu_doc_from_dict(jianpu_doc_to_dict(doc)))
    assert line in text
    assert parse_jianpu_ly_text(text).sections[0].measures == doc.sections[0].measures


@pytest.mark.parametrize('line', [
    '\\accent 1 2 3 4 |',
    '0 \\fermata 1 2 3 |',
    '1 - \\accent 2 3 |',
    '1 2 3 4 | \\accent 1 2 3 4 |',
    '1 \\accent \\accent 2 3 4 |',
    '1 \\staccato 2 3 4 |',
    '1 \\marcato 2 3 4 |',
])
def test_what_would_not_print_as_written_is_refused(line):
    with pytest.raises(JianpuParseError):
        parse_jianpu_ly_text(HEAD + line)


def test_marks_are_written_in_the_order_they_are_printed():
    n = JianpuNote(symbol='1', accidental='', upper_dots=0, lower_dots=0, duration=1.0, duration_dots=0, midi=60, is_rest=False,
                   articulations=['fermata', 'tenuto'])
    assert jianpu_note_token(n) == '1 \\tenuto \\fermata'


def test_musicxml_marks_go_on_the_note_that_carries_them():
    score = _score('4/4 c4 d e f')
    notes = list(score.recurse().notes)
    for n, mark in zip(notes, [articulations.Staccato(), articulations.Accent(), None, articulations.UpBow()],
                       strict=True):
        n.articulations = [mark] if mark else []
    notes[2].expressions = [expressions.Fermata()]
    assert '1 \\staccatissimo 2 \\accent 3 \\fermata 4 |' in build_jianpu_ly_text(score, title='t')


def test_a_note_held_into_the_next_measure_is_marked_once():
    score = _score('4/4 r2. c4~ c4 r2.')
    list(score.recurse().notes)[0].articulations = [articulations.Accent()]
    text = build_jianpu_ly_text(score, title='t')
    assert text.count('\\accent') == 1


@pytest.mark.parametrize(('notes', 'written'), [
    ('4/4 c4 c d2~ d1', '\\fermata - | - - - - |'),
    ('4/4 c4 c d~ d', '\\fermata - |'),
])
def test_a_fermata_at_the_end_of_a_held_note_goes_where_the_note_is_written(notes, written):
    score = _score(notes)
    list(score.recurse().notes)[-1].expressions = [expressions.Fermata()]
    assert written in build_jianpu_ly_text(score, title='t')


def test_strict_timing_marks_a_split_note_once():
    score = _score('4/4 c4 d2~ d8 e4. r2.')
    list(score.recurse().notes)[1].expressions = [expressions.Fermata()]
    assert build_jianpu_ly_text(score, title='t', use_strict_timing=True).count('\\fermata') == 1


def test_the_drawing_gets_the_marks():
    section = parse_jianpu_ly_text(HEAD + '1 \\accent 2 3 4 |').sections[0]
    notes = jianpu_section_to_render_json(section, '1=C', 120)['notes']
    assert [n.get('articulations') for n in notes] == [['accent'], None, None, None]


def test_the_editor_and_the_drawing_know_the_same_marks():
    static = Path(__file__).resolve().parent.parent / 'webui' / 'static'
    block = re.search(r'const ARTICULATIONS = \[(.*?)\];', (static / 'js' / 'jianpu-lint.js').read_text(encoding='utf-8'))
    assert block and tuple(re.findall(r"'([^']+)'", block.group(1))) == ARTICULATIONS
