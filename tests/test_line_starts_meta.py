# tests/test_line_starts_meta.py — the page view's line starts on their way
# from the editor into the file and out to the PDF (stage V3b).
from typing import cast

import pytest

from core.notation.jianpu import line_start_bars, parse_jianpu_ly_text
from core.render.renderer import (
    _build_editor_header,
    parse_jianpu_meta_comment,
    parse_meta_line_starts,
    parse_meta_page_starts,
    with_meta_line_starts,
)
from webui.editor import EditorService, _split_header
from webui.events import EventPusher
from webui.server import FileWhitelist

BODY = '1=C\n4/4\n1 1 1 1 | 2 2 2 2 | 3 3 3 3 |\n'


def test_round_trip_keeps_the_rest_of_the_meta_line():
    before = _build_editor_header('T', voice_groups=[[0, 1]], repeat_barlines={2: {'start': False, 'end': True}})
    after = with_meta_line_starts(before, [4, 9])
    assert parse_meta_line_starts(after) == [4, 9]
    assert parse_jianpu_meta_comment(after) == parse_jianpu_meta_comment(before)
    assert with_meta_line_starts(after, None).split() == before.split()


@pytest.mark.parametrize('header', ['', '# a note\n', '# a note\n\n', '# a note\n  \n', '# a note\n\t\n'])
def test_a_header_without_a_meta_line_gets_one_and_loses_it_again(header):
    after = with_meta_line_starts(header, [2])
    assert parse_meta_line_starts(after) == [2]
    assert _split_header(after + BODY) == (after, BODY)      # still all header, and the body untouched
    assert with_meta_line_starts(after, None).split() == header.split()


def test_nothing_to_store_leaves_the_header_alone():
    assert with_meta_line_starts('# a note\n\n', []) == '# a note\n\n'


def test_a_broken_meta_line_is_left_alone():
    header = '#__jianpu_meta__: {oops\n\n'
    assert with_meta_line_starts(header, [2]) == header
    assert parse_meta_line_starts(header) == []


@pytest.mark.parametrize('value', ['3', '{"a": 1}', '["x", null, -1, 0, true]'])
def test_unusable_line_starts_read_as_none(value):
    assert parse_meta_line_starts(f'#__jianpu_meta__: {{"line_starts": {value}}}') == []


@pytest.mark.parametrize('body, starts, bars', [
    (BODY, [1, 2], [2, 3]),
    (BODY, [3], None),                                                            # past the end
    ('5 5 5 5 | R{ 1 1 1 1 | 1 1 1 } A{ 2 | 3 } 4 4 4 4 |', [1, 5], [2, 5]),      # measure 3 is half a bar
    ('R4{ 1 1 } 2 2 2 2 | 3 3 3 3 | 4 4 4 4 |', [1], None),                       # no marker of its own
    ('5 5 5 5 | R{ 1 1 1 1 | 1 1 1 } A{ 2 | 3 } 4 4 4 4 |', [3], None),           # in the middle of that bar
])
def test_bar_numbers_as_jianpu_ly_counts_them(body, starts, bars):
    text = body if body == BODY else f'1=C\n4/4\n{body}\n'
    assert line_start_bars(parse_jianpu_ly_text(text).sections, starts) == bars


class _Stub:
    def push(self, *args): pass
    def allow(self, path): pass


def test_saving_stores_the_line_starts_and_a_text_without_a_layout_drops_them(tmp_path):
    path = tmp_path / 's.jianpu.txt'
    path.write_text(BODY, encoding='utf-8')
    service = EditorService(cast(EventPusher, _Stub()), cast(FileWhitelist, _Stub()))
    service.load(str(path))
    assert service.save(BODY, [2])['ok']
    head, body = _split_header(path.read_text(encoding='utf-8'))
    assert (parse_meta_line_starts(head), body) == ([2], BODY)
    assert service.load(str(path))['body'] == BODY
    assert service.save(BODY)['ok']
    assert path.read_text(encoding='utf-8').strip() == BODY.strip()


@pytest.mark.parametrize('pages', [[], [4], None])
def test_page_starts_travel_with_the_line_starts(pages):
    after = with_meta_line_starts('# a note\n\n', [2, 4], pages)
    assert (parse_meta_line_starts(after), parse_meta_page_starts(after)) == ([2, 4], pages)
    assert with_meta_line_starts(after, [2, 4], pages) == after
    assert 'page_starts' not in with_meta_line_starts(after, [2])       # an unknown layout drops the old one
    assert '_meta_' not in with_meta_line_starts(after, None)


def test_saving_stores_the_page_starts(tmp_path):
    path = tmp_path / 's.jianpu.txt'
    path.write_text(BODY, encoding='utf-8')
    service = EditorService(cast(EventPusher, _Stub()), cast(FileWhitelist, _Stub()))
    service.load(str(path))
    assert service.save(BODY, [1, 2], [2])['ok']
    head, _ = _split_header(path.read_text(encoding='utf-8'))
    assert parse_meta_page_starts(head) == [2]
