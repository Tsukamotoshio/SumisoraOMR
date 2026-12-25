# tests/test_line_break_injection.py — fixing the PDF's line breaks in the
# generated .ly (stage V3a). LilyPond itself is checked outside the suite.
import re

import pytest

from core.render.jianpu_runner import (
    _insert_repeat_bar_commands,
    inject_line_breaks_to_ly,
)


def _score(*bars: int, second_voice: bool = False) -> str:
    voice = 'c4 ' + ' '.join(f'| %{{ bar {n}: %}} c4' for n in bars) + ' | \\bar "|."'
    score = f'\\new Voice="W" {{ {voice} }}'
    return f'{score}\n\\new Voice="X" {{ {voice} }}' if second_voice else score


def _breaks(text: str) -> dict[int, str]:
    return {int(n): cmd for n, cmd in re.findall(r'bar (\d+): %\}\s*\\(break|noBreak)', text)}


def test_every_marker_is_decided(tmp_path):
    ly = tmp_path / 's.ly'
    ly.write_text(_score(2, 3, 4, 5), encoding='utf-8')
    assert inject_line_breaks_to_ly(ly, [3, 5])
    assert _breaks(ly.read_text(encoding='utf-8')) == {2: 'noBreak', 3: 'break', 4: 'noBreak', 5: 'break'}


def test_only_the_first_voice_is_touched(tmp_path):
    ly = tmp_path / 's.ly'
    ly.write_text(_score(2, 3, second_voice=True), encoding='utf-8')
    inject_line_breaks_to_ly(ly, [3])
    first, second = ly.read_text(encoding='utf-8').split('\n\\new Voice="X"')
    assert _breaks(first) and not _breaks(second)


def test_repeat_barlines_already_in_place_are_kept(tmp_path):
    ly = tmp_path / 's.ly'
    repeats = {1: {'start': True, 'end': False}, 2: {'start': False, 'end': True}}
    ly.write_text(_insert_repeat_bar_commands(_score(2, 3, 4), repeats), encoding='utf-8')
    assert inject_line_breaks_to_ly(ly, [2])
    text = ly.read_text(encoding='utf-8')
    assert '\\bar ".|:-|"' in text and '\\bar ":|."' in text
    assert text.count('\\break') == 1


@pytest.mark.parametrize('bars, wanted', [((2, 3), [3, 9]), ((2, 2, 3), [3]), ((2, 3), [])])
def test_all_or_nothing(tmp_path, bars, wanted):
    ly = tmp_path / 's.ly'
    before = _score(*bars)
    ly.write_text(before, encoding='utf-8')
    assert not inject_line_breaks_to_ly(ly, wanted)
    assert ly.read_text(encoding='utf-8') == before


def test_a_missing_file_is_not_an_error(tmp_path):
    assert inject_line_breaks_to_ly(tmp_path / 'none.ly', [2]) is False


def test_page_starts_turn_the_page_and_the_other_lines_stay(tmp_path):
    ly = tmp_path / 's.ly'
    ly.write_text(_score(2, 3, 4, 5), encoding='utf-8')
    assert inject_line_breaks_to_ly(ly, [3, 5], [5])
    text = ly.read_text(encoding='utf-8')
    assert re.findall(r'bar (\d+): %\}\s*((?:\\\w+ )+)', text) == [
        ('2', '\\noBreak '), ('3', '\\break \\noPageBreak '), ('4', '\\noBreak '), ('5', '\\pageBreak ')]


@pytest.mark.parametrize('pages, kept', [([], 1), (None, 0)])
def test_one_page_is_said_and_unknown_pages_are_left_to_lilypond(tmp_path, pages, kept):
    ly = tmp_path / 's.ly'
    ly.write_text(_score(2, 3), encoding='utf-8')
    assert inject_line_breaks_to_ly(ly, [3], pages)
    text = ly.read_text(encoding='utf-8')
    assert (text.count('\\noPageBreak'), text.count('\\pageBreak')) == (kept, 0)


def test_fixed_breaks_leave_the_note_spacing_alone(tmp_path):
    # \noBreak would make LilyPond take a whole line for one measure when it looks for the common shortest duration.
    ly = tmp_path / 's.ly'
    ly.write_text(_score(2, 3), encoding='utf-8')
    inject_line_breaks_to_ly(ly, [3])
    voice = ly.read_text(encoding='utf-8').split('{', 1)[1]
    assert voice.index('SpacingSpanner.common-shortest-duration') < voice.index('c4')
    assert voice.split('c4', 1)[0].count('(') == voice.split('c4', 1)[0].count(')')
