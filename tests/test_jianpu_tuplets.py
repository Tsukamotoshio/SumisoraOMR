# tests/test_jianpu_tuplets.py — tuplets from MusicXML to text, model and drawing (stage 7.1).
from fractions import Fraction

import pytest
from music21 import converter

from core.config import JianpuNote, tuplet_fit
from core.notation.jianpu import build_jianpu_ly_text, build_jianpu_ly_text_from_doc
from core.notation.jianpu.doc_json import jianpu_doc_from_dict, jianpu_doc_to_dict
from core.notation.jianpu.measure import pad_measure_to_bar
from core.notation.jianpu.parser import JianpuParseError, parse_jianpu_ly_text
from core.notation.jianpu.render_json import jianpu_section_to_render_json

HEAD = '1=C\n4/4\n'


def _parse(line):
    return parse_jianpu_ly_text(HEAD + line)


def test_a_tuplet_takes_the_time_jianpu_ly_gives_it():
    assert {n: tuplet_fit(n) for n in range(2, 10)} == {2: 3, 3: 2, 4: 6, 5: 4, 6: 4, 7: 4, 8: 12, 9: 8}
    note = JianpuNote('1', '', 0, 0, 0.5, 0, None, False, tuplet=3)
    assert note.quarters == Fraction(1, 3) and note.duration == 0.5


@pytest.mark.parametrize('line', [
    '3[ q1 q2 q3 ] 4 5 6 |',
    '3[ q1 q2 q3 ] 3[ q4 q0 q- ] 5 - | 5[ s1 s2 s3 s4 s5 ] 1 2 3 |',
    '3[ q1 q2 \\f q3 ] 4 5 6 |',
])
def test_tuplets_survive_the_trip_through_the_editor(line):
    doc = _parse(line)
    again = jianpu_doc_from_dict(jianpu_doc_to_dict(doc))
    text = build_jianpu_ly_text_from_doc(again)
    assert line in text
    assert parse_jianpu_ly_text(text).sections[0].measures == doc.sections[0].measures


@pytest.mark.parametrize('line', [
    '3[ q1 q2 | q3 ] 4 5 6 |',         # runs over a barline
    '3[ q1 q2 q3',
    '3[ q1 q2 q3 NextPart 4/4 1 |',
    '3[ q1 3[ s1 s2 s3 ] q3 ] 5 6 |',
    '3[ ] 1 2 3 4 |',
    '1 2 3 4 ] |',
    '3[ \\f q1 q2 q3 ] 4 5 6 |',       # LilyPond puts these two marks elsewhere
    '3[ q1 q2 q3 ] \\f 4 5 6 |',
])
def test_what_the_model_cannot_hold_is_refused(line):
    with pytest.raises(JianpuParseError):
        _parse(line)


def test_the_drawing_gets_times_as_they_sound_and_the_brackets():
    render = jianpu_section_to_render_json(_parse('4 3[ q1 q2 q3 ] 3[ q4 q5 q- ] 6 |').sections[0], '1=C')
    assert [(t['start'], t['end'], t['number']) for t in render['tuplets']] == [(1.0, 2.0, 3), (2.0, 3.0, 3)]
    assert [s['start'] for s in render['slots']] == pytest.approx([0, 1, 4 / 3, 5 / 3, 2, 7 / 3, 8 / 3, 3])
    assert render['notes'][-1]['start'] == 3.0 and render['totalLength'] == 4.0
    assert render['notes'][-2]['length'] == pytest.approx(2 / 3)
    assert [s['lines'] for s in render['slots']] == [0, 1, 1, 1, 1, 1, 1, 0]
    assert 'tuplets' not in jianpu_section_to_render_json(_parse('1 2 3 4 |').sections[0], '1=C')


def test_a_measure_with_a_tuplet_is_filled_up_by_what_it_lacks():
    measure = _parse('3[ q1 q2 q3 ] 4 |').sections[0].measures[0]
    assert sum(n.quarters for n in pad_measure_to_bar(measure, 64)) == 4


def _musicxml(notes, beats=2):
    """One measure of *beats* quarters, 12 divisions; a note is (step or None, duration, type, tuplet mark, extra)."""
    out = []
    for step, duration, kind, mark, extra in notes:
        pitch = f'<pitch><step>{step}</step><octave>4</octave></pitch>' if step else '<rest/>'
        bracket = '<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>'
        out.append(f'<note>{pitch}<duration>{duration}</duration><voice>1</voice><type>{kind}</type>'
                   + (bracket if mark is not None else '')
                   + (f'<notations><tuplet type="{mark}"/></notations>' if mark else '') + extra + '</note>')
    return ('<?xml version="1.0"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name/></score-part>'
            '</part-list><part id="P1"><measure number="1"><attributes><divisions>12</divisions><key><fifths>0</fifths></key>'
            f'<time><beats>{beats}</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>'
            + ''.join(out) + '</measure></part></score-partwise>')


def _music(notes, beats=2):
    text = build_jianpu_ly_text(converter.parseData(_musicxml(notes, beats), format='musicxml'), 'T')
    return next(line for line in text.splitlines() if line.endswith('|'))


def test_triplets_of_the_score_are_written_as_such():
    triplet = [('C', 4, 'eighth', 'start', ''), (None, 4, 'eighth', '', ''), ('E', 4, 'eighth', 'stop', '')]
    assert _music([*triplet, ('F', 12, 'quarter', None, '')]) == '3[ q1 q0 q3 ] 4 |'
    uneven = [('C', 8, 'quarter', 'start', ''), ('D', 4, 'eighth', 'stop', '')]
    assert _music([*uneven, ('F', 12, 'quarter', None, '')]) == '3[ 1 q2 ] 4 |'


def test_a_measure_with_tuplets_it_cannot_write_brackets_none():
    triplet = [('C', 4, 'eighth', 'start', ''), ('D', 4, 'eighth', '', ''), ('E', 4, 'eighth', 'stop', '')]
    six = [('F', 2, '16th', 'start', '')] + [('F', 2, '16th', '', '')] * 4 + [('F', 2, '16th', 'stop', '')]
    odd = _musicxml([*triplet, *six, *triplet], beats=3).replace(
        '<type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2<',
        '<type>16th</type><time-modification><actual-notes>6</actual-notes><normal-notes>4<')
    text = build_jianpu_ly_text(converter.parseData(odd, format='musicxml'), 'T')
    assert '[' not in text
    measure = parse_jianpu_ly_text(text).sections[0].measures[0]
    assert sum(note.quarters for note in measure) == 3


def test_an_unfinished_or_overflowing_triplet_is_not_bracketed():
    unfinished = [('C', 4, 'eighth', 'start', ''), ('E', 4, 'eighth', 'stop', ''), ('F', 12, 'quarter', None, '')]
    assert '[' not in _music(unfinished)
    past_the_bar = [('F', 24, 'half', None, ''), ('C', 4, 'eighth', 'start', ''), ('D', 4, 'eighth', '', ''), ('E', 4, 'eighth', 'stop', '')]
    assert '[' not in _music(past_the_bar)
