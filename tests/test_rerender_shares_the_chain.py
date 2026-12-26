# tests/test_rerender_shares_the_chain.py — every re-render of an editor file
# replays what its meta line carries. The preview page's own re-render used to
# skip it and overwrote Output/ with staves unmerged and repeats gone.
import pytest

import core.render.renderer as renderer
from core.render.renderer import render_editor_txt_to_pdf

META = ('#__jianpu_meta__: {"voice_groups":[[0,1]],"repeat_barlines":{"1":{"start":false,"end":true}},'
        '"volta_brackets":[{"number":"1","first":1,"last":1}],"line_starts":[1,2],"page_starts":[2]}\n\n')
BODY = 'title=T\ncomposer=J. "B" X\n1=C\n4/4\n1 1 1 1 | 2 2 2 2 | 3 3 3 3 |\n'


@pytest.fixture
def calls(monkeypatch):
    seen: dict = {}

    def fake_ly(txt, ly):
        ly.write_text('', encoding='utf-8')
        return True

    def fake_pdf(ly):
        pdf = ly.with_suffix('.pdf')
        pdf.write_bytes(b'')
        return pdf

    monkeypatch.setattr(renderer, 'render_jianpu_ly', fake_ly)
    monkeypatch.setattr(renderer, 'render_lilypond_pdf', fake_pdf)
    monkeypatch.setattr(renderer, 'sanitize_generated_lilypond_file', lambda ly, title, composer: seen.update(title=title, composer=composer))
    for name in ('merge_polyphonic_jianpu_staves', 'inject_repeat_barlines_to_ly',
                 'inject_volta_brackets_to_ly', 'inject_line_breaks_to_ly'):
        monkeypatch.setattr(renderer, name, lambda ly, *args, name=name: seen.update({name: args}))
    return seen


def test_the_meta_line_is_replayed(tmp_path, calls):
    txt = tmp_path / 's.jianpu.txt'
    txt.write_text(META + BODY, encoding='utf-8')
    pdf, error = render_editor_txt_to_pdf(txt, tmp_path)
    assert error is None and pdf is not None and pdf.exists()
    assert calls == {
        'title': 'T', 'composer': 'J. "B" X',
        'merge_polyphonic_jianpu_staves': ([[0, 1]],),
        'inject_repeat_barlines_to_ly': ({1: {'start': False, 'end': True}},),
        'inject_volta_brackets_to_ly': ([{'number': '1', 'first': 1, 'last': 1}],),
        'inject_line_breaks_to_ly': ([2, 3], None),     # merged staves: the editor's pages are not the PDF's
    }


def test_a_body_the_parser_rejects_still_renders(tmp_path, calls):
    txt = tmp_path / 's.jianpu.txt'
    txt.write_text(META + BODY + 'R{ R{\n', encoding='utf-8')
    assert render_editor_txt_to_pdf(txt, tmp_path)[1] is None
    assert calls['inject_line_breaks_to_ly'] == ([], None)


@pytest.mark.parametrize('pages', ['', ',"page_starts":[1]'])
def test_page_starts_missing_or_not_on_a_line_start_are_left_to_lilypond(tmp_path, calls, pages):
    txt = tmp_path / 's.jianpu.txt'
    txt.write_text('#__jianpu_meta__: {"line_starts":[2]' + pages + '}\n\n' + BODY, encoding='utf-8')
    assert render_editor_txt_to_pdf(txt, tmp_path)[1] is None
    assert calls['inject_line_breaks_to_ly'] == ([3], None)


def test_page_starts_are_replayed(tmp_path, calls):
    txt = tmp_path / 's.jianpu.txt'
    txt.write_text(META.replace('[[0,1]]', '[[0],[1]]') + BODY, encoding='utf-8')
    assert render_editor_txt_to_pdf(txt, tmp_path)[1] is None
    assert calls['inject_line_breaks_to_ly'] == ([2, 3], [3])
