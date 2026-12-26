# tests/test_editor_export_midi.py — the editor's buffer to MIDI (stage 8.8).
import pytest
from music21 import converter, stream

from webui import editor
from webui.editor import EditorService


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setattr(editor, 'output_dir', lambda _: tmp_path)
    s = EditorService(None, None)   # type: ignore[arg-type]  # neither is used by an export
    s._current = tmp_path / 'song.jianpu.txt'
    return s


def _parts(path):
    score = converter.parse(path)
    assert isinstance(score, stream.Score)
    return list(score.parts)


def _notes(path):
    parts = _parts(path)
    return [[(float(n.offset), n.pitches[0].midi, float(n.quarterLength)) for n in p.flatten().notes] for p in parts]


def test_it_goes_to_output_under_the_name_of_the_exported_pdf(service, tmp_path):
    r = service.export_midi('1=C\n4/4\n4=90\n\n1 2 3 4 |\n')
    assert r == {'ok': True, 'dest': str(tmp_path / 'song_jianpu.mid')}
    [(_, _, mark)] = _parts(r['dest'])[0].metronomeMarkBoundaries()
    assert mark.number == 90


def test_a_tempo_that_takes_over_is_exported(service, tmp_path):
    r = service.export_midi('1=C\n4/4\n4=90\n\n1 2 3 4 |\n4=60\n1 2 3 4 |\nNextPart\n4/4\n1 2 3 4 | 1 2 3 4 |\n')
    marks = _parts(r['dest'])[0].metronomeMarkBoundaries()
    assert [(float(start), mark.number) for start, _, mark in marks] == [(0, 90), (4, 60)]


def test_the_music_after_a_time_signature_change_follows_on(service, tmp_path):
    assert service.export_midi('1=C\n4/4\n\n1 - 3 - |\n3/4\n5 6 7 |\n\nNextPart\n4/4\n1, - - - |\n3/4\n1, - - |\n')['ok']
    upper, lower = _notes(tmp_path / 'song_jianpu.mid')
    assert upper == [(0, 60, 2), (2, 64, 2), (4, 67, 1), (5, 69, 1), (6, 71, 1)]
    assert [n[:2] for n in lower] == [(0, 48), (4, 48)]


def test_a_text_that_does_not_parse_says_where(service):
    r = service.export_midi('4/4\n\n1 2 oops 4 |\n')
    assert (r['ok'], r['error'], r['line']) == (False, 'parse_error', 3)
