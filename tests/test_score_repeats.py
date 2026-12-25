# tests/test_score_repeats.py — what render_json.score_repeats() hands the
# renderer (stage 6.2d). The expected marks were read off LilyPond's PDF of the
# same texts.
import pytest

from core.notation.jianpu import bar_offsets, parse_jianpu_ly_text, score_repeats

START, END = {'start': True, 'end': False}, {'start': False, 'end': True}


def _sections(body, time='4/4'):
    return parse_jianpu_ly_text(f'1=C\n{time}\n{body}\n').sections


def _labels(marks):
    return [(v['label'], v['first'], v['last']) for v in marks.get('voltas', [])]


def test_no_repeats_no_marks():
    assert score_repeats(_sections('1 1 1 1 | 2 2 2 2 |')) == [{}]


def test_two_endings():
    marks, = score_repeats(_sections('1 1 1 1 | R{ 2 2 2 2 } A{ 3 3 3 3 | 4 4 4 4 } 5 5 5 5 |'))
    assert (marks['starts'], marks['ends']) == ([1], [2])
    assert _labels(marks) == [('1.', 2, 2), ('2.', 3, 3)]
    assert 'joined' not in marks


def test_repeat_at_the_very_start_prints_no_opening_barline():
    marks, = score_repeats(_sections('R{ 1 1 1 1 } 2 2 2 2 |'))
    assert marks == {'ends': [0]}


def test_repeat_at_the_end_leaves_the_final_barline():
    marks, = score_repeats(_sections('1 1 1 1 | R{ 2 2 2 2 }'))
    assert marks == {'starts': [1]}


def test_first_ending_takes_the_spare_passes():
    marks, = score_repeats(_sections('R3{ 2 2 2 2 } A{ 3 3 3 3 | 4 4 4 4 } 5 5 5 5 |'))
    assert _labels(marks) == [('1.2.', 1, 1), ('3.', 2, 2)]


def test_percent_repeat_has_no_barlines():
    assert score_repeats(_sections('1 1 1 1 | R3{ 2 2 2 2 } 3 3 3 3 |')) == [{}]


def test_repeats_cut_in_mid_bar():
    marks, = score_repeats(_sections('5 5 5 5 | R{ 1 1 1 1 | 1 1 1 } A{ 2 | 3 } 4 4 4 4 | R{ 6 6 } 7 7 | 1 1 1 1 |'))
    assert (marks['starts'], marks['ends'], marks['joined']) == ([1, 6], [3, 6], [2, 6])


def test_pickup_counts_from_the_end_of_the_bar():
    marks, = score_repeats(_sections('R{ 5 | 1 2 3 4 | 1 2 3 } 5 | 1 1 1 1 |', time='4/4,4'))
    assert marks == {'ends': [2], 'joined': [2]}


def test_header_repeats_reach_every_part_but_brackets_only_the_first():
    sections = _sections('1 1 1 1 | 2 2 2 2 |\nNextPart\n4/4\n3 3 3 3 | 4 4 4 4 |')
    top, low = score_repeats(sections, {0: START, 1: END}, [{'number': '1', 'first': 1, 'last': 1}])
    assert _labels(top) == [('1.', 1, 1)]
    assert low == {'starts': [0], 'ends': [1]}


def test_marks_are_counted_from_each_sections_own_first_measure():
    # A time signature change inside a part opens a section of the same part.
    sections = _sections('1 1 1 1 | 2 2 2 2 |\n3/4\n3 3 3 | R{ 4 4 4 } 5 5 5 |')
    first, second = score_repeats(sections, {1: END})
    assert first == {'ends': [1]}
    assert second == {'starts': [1], 'ends': [1]}


@pytest.mark.parametrize('bracket', [{}, {'number': 'x', 'first': 0, 'last': 0}, {'number': '1', 'first': 2, 'last': 1},
                                     {'number': '1', 'first': 'a', 'last': 1},
                                     {'number': '1', 'first': float('inf'), 'last': 1}])
def test_unusable_bracket_is_skipped(bracket):
    good = {'number': '2', 'first': 0, 'last': 0}
    assert _labels(score_repeats(_sections('1 1 1 1 |'), {}, [bracket, good])[0]) == [('2.', 0, 0)]


def test_malformed_header_flags_are_skipped():
    assert score_repeats(_sections('1 1 1 1 |'), {0: True, 1: None}) == [{}]  # pyright: ignore[reportArgumentType]


@pytest.mark.parametrize('time', ['4/0', '0/4'])
def test_impossible_time_signature_does_not_raise(time):
    assert score_repeats(_sections('R{ 1 1 } 2 2 |', time=time))[0]['ends'] == [0]


def test_single_ending_turns_back_on_every_pass():
    marks, = score_repeats(_sections('1 1 1 1 | R{ 2 2 2 2 } A{ 3 3 3 3 } 4 4 4 4 |'))
    assert marks['ends'] == [2]
    assert _labels(marks) == [('1.2.', 2, 2)]


@pytest.mark.parametrize('body, joined', [('R4{ 1 2 } 3 3 3 3 | 4 4 4 4 |', None), ('R4{ 1 } 3 3 3 3 |', None),
                                          ('5 5 5 5 | R3{ 1 2 } 3 3 | 4 4 4 4 |', [1])])
def test_short_percent_repeat_counts_its_unwritten_passes(body, joined):
    assert score_repeats(_sections(body))[0].get('joined') == joined


@pytest.mark.parametrize('body, time, offsets', [
    ('1 1 1 1 | 2 2 2 2 |', '4/4', {}),
    ('5 | 1 2 3 |', '3/4,4', {'0': 2.0}),
    ('1 1 1 1 | R{ 1 1 1 1 | 1 1 1 } A{ 2 | 3 } 4 4 4 4 |', '4/4', {'3': 3.0, '4': 3.0}),   # both endings go on from the body
])
def test_measures_that_begin_inside_a_bar(body, time, offsets):
    section, = _sections(body, time=time)
    assert bar_offsets(section) == offsets
