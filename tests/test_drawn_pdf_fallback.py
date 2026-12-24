# The batch conversion's fallback that prints the editor's drawing with headless Edge (stage V5b).
# No browser is started here: Edge is absent on CI, and so is the drawing library's submodule.
import os
import subprocess
import sys
from pathlib import Path

import pytest
from music21 import note, stream

from core.render import drawn_pdf, renderer

_TEXT = 'title=T\n1=C\n4/4\n1 2 3 4 |\n'


@pytest.fixture()
def printed(monkeypatch):
    """Edge "found", and what it is asked to print."""
    pages: list[str] = []

    def _print(_edge: Path, page: Path, pdf: Path) -> bool:
        pages.append(page.read_text(encoding='utf-8'))
        pdf.write_bytes(b'%PDF')
        return True

    monkeypatch.setattr(drawn_pdf, 'find_edge', lambda: Path('msedge.exe'))
    monkeypatch.setattr(drawn_pdf, '_score_page', lambda renders, title: f'{title} {len(renders)}')
    monkeypatch.setattr(drawn_pdf, '_print_with_edge', _print)
    monkeypatch.setattr(drawn_pdf, '_has_text', lambda _pdf: True)
    return pages


def test_the_drawing_is_printed_to_the_output(printed, tmp_path):
    out = tmp_path / 'out.pdf'
    assert drawn_pdf.render_drawn_pdf(_TEXT, 'T', out, tmp_path)
    assert out.read_bytes() == b'%PDF' and printed == ['T 1']


@pytest.mark.parametrize('text', [
    '1=C\n4/4\n1 2 3 4 |\n3/4 1 2 3 |\n',   # a section that goes on where the last one ended
    '1=C\n4/4\n1 2 ?? 4 |\n',
])
def test_what_cannot_be_paged_or_read_is_left_to_the_next_fallback(printed, tmp_path, text):
    out = tmp_path / 'out.pdf'
    assert not drawn_pdf.render_drawn_pdf(text, 'T', out, tmp_path)
    assert not out.exists() and printed == []


def test_a_blank_print_does_not_count(printed, monkeypatch, tmp_path):
    monkeypatch.setattr(drawn_pdf, '_has_text', lambda _pdf: False)
    assert not drawn_pdf.render_drawn_pdf(_TEXT, 'T', tmp_path / 'out.pdf', tmp_path)
    assert not (tmp_path / 'out.pdf').exists()


def test_the_page_holds_its_fonts_and_survives_a_script_tag_in_a_lyric(monkeypatch, tmp_path):
    for name, text in {'app.css': "@font-face { font-family: 'F'; src: url('fonts/a.otf'); }\n.x { color: red; }",
                       'fonts/a.otf': 'font', 'js/scorepage.js': '// layout',
                       'vendor/jianpu-render/dist/jianpurender.js': '// library'}.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text(text, encoding='utf-8')
    monkeypatch.setattr(drawn_pdf, '_static_dir', lambda: tmp_path)
    page = drawn_pdf._score_page([{'lyric': '</script>'}], '<T>')
    assert "url('data:font/otf;base64,Zm9udA==')" in page and '.x {' not in page
    assert page.count('</script>') == 2 and '<title>&lt;T&gt;</title>' in page


def test_profiles_left_by_a_killed_conversion_are_swept(monkeypatch, tmp_path):
    monkeypatch.setattr(drawn_pdf.tempfile, 'gettempdir', lambda: str(tmp_path))
    for name in ('sumisora-edge-old', 'sumisora-edge-new', 'other'):
        (tmp_path / name).mkdir()
    for name in ('sumisora-edge-old', 'other'):
        os.utime(tmp_path / name, (0, 0))
    drawn_pdf.sweep_profiles()
    assert sorted(p.name for p in tmp_path.iterdir()) == ['other', 'sumisora-edge-new']


def test_a_browser_that_hangs_is_ended_and_not_asked_again(monkeypatch, tmp_path):
    """The stand-in browser holds a file of its profile open, as Edge does, and never prints."""
    script = tmp_path / 'hang.py'
    script.write_text('import sys, time\nprofile = next(a for a in sys.argv if "user-data-dir" in a).split("=", 1)[1]\n'
                      'held = open(profile + "/held", "w")\ntime.sleep(60)\n', encoding='utf-8')
    started: list[subprocess.Popen] = []
    popen = subprocess.Popen

    def _start(cmd, **kwargs):
        started.append(popen([sys.executable, str(script), *cmd[1:]], **kwargs))
        return started[-1]

    monkeypatch.setattr(drawn_pdf.subprocess, 'Popen', _start)
    monkeypatch.setattr(drawn_pdf, '_TIMEOUT_S', 1.5)
    monkeypatch.setattr(drawn_pdf, '_edge_hung', False)
    monkeypatch.setattr(drawn_pdf.tempfile, 'tempdir', str(tmp_path))
    monkeypatch.setattr(drawn_pdf, 'find_edge', lambda: Path('msedge.exe'))
    monkeypatch.setattr(drawn_pdf, '_score_page', lambda _renders, _title: '')
    for _ in range(2):
        assert not drawn_pdf.render_drawn_pdf(_TEXT, 'T', tmp_path / 'out.pdf', tmp_path)
    assert len(started) == 1 and started[0].poll() is not None
    assert not list(tmp_path.glob('sumisora-edge-*'))


def _convert(tmp_path: Path):
    score = stream.Score([stream.Part([note.Note('C4') for _ in range(4)])])
    out, txt = tmp_path / 'out.pdf', tmp_path / 's.txt'
    return renderer.render_score_to_jianpu_pdf(score, 'T', out, tmp_path, txt, tmp_path / 's.ly'), out, txt


def test_when_lilypond_fails_the_text_kept_is_the_one_drawn(monkeypatch, tmp_path):
    drawn: list[str] = []
    monkeypatch.setattr(renderer, 'render_jianpu_ly', lambda *_a: False)
    monkeypatch.setattr(renderer, 'render_drawn_pdf', lambda text, *_a: bool(drawn.append(text)) or True)
    (ok, *_rest), _out, txt = _convert(tmp_path)
    assert ok and txt.read_text(encoding='utf-8') == drawn[0]


def test_without_edge_the_plain_pdf_is_still_made(monkeypatch, tmp_path):
    monkeypatch.setattr(renderer, 'render_jianpu_ly', lambda *_a: False)
    monkeypatch.setattr(drawn_pdf, 'find_edge', lambda: None)
    (ok, *_rest), out, _txt = _convert(tmp_path)
    assert ok and out.read_bytes().startswith(b'%PDF')
