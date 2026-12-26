# tests/test_score_tempos.py — the tempos of a MusicXML score, for the jianpu text.
from music21 import meter, note, stream, tempo

from core.notation.jianpu import build_jianpu_ly_text, score_tempos


def _score(marks, count=8):
    """*count* measures of four quarters; *marks*: measure -> MetronomeMark, half a beat into it."""
    part = stream.Part()
    for index in range(count):
        measure = stream.Measure(number=index + 1)
        if not index:
            measure.timeSignature = meter.TimeSignature('4/4')
        for _ in range(4):
            measure.append(note.Note('C4'))
        if index in marks:
            measure.insert(0.5, marks[index])
        part.append(measure)
    return stream.Score([part])


def test_a_tempo_first_printed_later_does_not_become_the_opening_one():
    score = _score({4: tempo.MetronomeMark(number=80)})
    assert score_tempos(score) == (0, [{'at': 4, 'token': '4=80'}])
    lines = build_jianpu_ly_text(score, 'T').splitlines()
    assert '|' in lines[lines.index('4=80') - 1]


def test_beats_other_than_quarters_are_converted_and_words_alone_are_not_a_tempo():
    score = _score({
        0: tempo.MetronomeMark(number=60, referent=note.Note(quarterLength=1.5)),
        2: tempo.MetronomeMark('Allegro'),
        4: tempo.MetronomeMark(number=90),      # as fast as before
        6: tempo.MetronomeMark(number=60),
    })
    assert score_tempos(score) == (90, [{'at': 6, 'token': '4=60'}])


def test_the_timing_of_a_performance_is_not_notation():
    score = _score({i: tempo.MetronomeMark(number=100 + i) for i in range(8)})
    assert score_tempos(score) == (100, [])


def test_the_last_of_several_tempos_in_a_measure_holds_on():
    score = _score({0: tempo.MetronomeMark(number=100), 4: tempo.MetronomeMark(number=60)})
    measures = list(score.parts[0].getElementsByClass(stream.Measure))
    measures[0].insert(3, tempo.MetronomeMark(number=120))
    measures[4].insert(2, tempo.MetronomeMark(number=90))
    assert score_tempos(score) == (100, [{'at': 1, 'token': '4=120'}, {'at': 4, 'token': '4=90'}])
