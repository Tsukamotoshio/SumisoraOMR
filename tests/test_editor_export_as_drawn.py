# "Export as laid out here" (stage V5a): the service side, with the printing itself faked.
from pathlib import Path

import pytest

from webui import editor as editor_module
from webui.editor import EditorService
from webui.events import EventPusher
from webui.print_pdf import print_window_to_pdf
from webui.server import FileWhitelist


@pytest.fixture()
def service(tmp_path, monkeypatch):
    for name in ('build', 'out'):
        (tmp_path / name).mkdir()
    monkeypatch.setattr(editor_module, 'build_dir', lambda: tmp_path / 'build')
    monkeypatch.setattr(editor_module, 'output_dir', lambda _arg: tmp_path / 'out')
    score = tmp_path / '谱.jianpu.txt'
    score.write_text('title=T\n1=C\n4/4\n1 2 3 4 |\n', encoding='utf-8')
    svc = EditorService(EventPusher(), FileWhitelist())
    assert svc.load(str(score))['ok']
    return svc


def _print(dest: Path) -> None:
    dest.write_bytes(b'%PDF new')


def test_the_printed_pdf_goes_where_the_other_export_puts_it(service, tmp_path):
    result = service.export_as_drawn(str(tmp_path / '谱.jianpu.txt'), _print)
    dest = tmp_path / 'out' / '谱_jianpu.pdf'
    assert result == {'ok': True, 'dest': str(dest)}
    assert dest.read_bytes() == b'%PDF new'
    assert list((tmp_path / 'build').iterdir()) == []


@pytest.mark.parametrize('failing', [lambda dest: 'timeout', lambda dest: None])
def test_a_failed_print_leaves_the_earlier_pdf_alone(service, tmp_path, failing):
    dest = tmp_path / 'out' / '谱_jianpu.pdf'
    dest.write_bytes(b'%PDF old')
    result = service.export_as_drawn(str(tmp_path / '谱.jianpu.txt'), failing)
    assert not result['ok'] and result['error']
    assert dest.read_bytes() == b'%PDF old'


def test_nothing_is_printed_without_a_file():
    svc = EditorService(EventPusher(), FileWhitelist())
    assert svc.export_as_drawn('x', _print) == {'ok': False, 'error': 'no_file'}


def test_sheets_drawn_from_another_file_are_refused(service, tmp_path):
    result = service.export_as_drawn(str(tmp_path / '先前.jianpu.txt'), _print)
    assert not result['ok']
    assert list((tmp_path / 'out').iterdir()) == []


def test_a_plain_txt_is_named_as_the_other_export_names_it(service, tmp_path):
    plain = tmp_path / 'song.txt'
    plain.write_text('1=C\n4/4\n1 2 3 4 |\n', encoding='utf-8')
    assert service.load(str(plain))['ok']
    assert service.export_as_drawn(str(plain), _print)['dest'].endswith('song_jianpu.pdf')


def test_a_window_without_a_native_form_is_a_reason_not_a_crash(tmp_path):
    assert print_window_to_pdf(object(), tmp_path / 'x.pdf')
