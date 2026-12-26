"""gui/settings.py: the graphical-editor switch."""
import pytest

from gui import settings


@pytest.fixture(autouse=True)
def _in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'app_base_dir', lambda: tmp_path)


def test_graphical_editor_is_off_until_chosen():
    assert settings.get_graphical_editor() is False


def test_the_switch_is_kept_beside_the_language():
    settings.set_saved_language('en')
    settings.set_graphical_editor(True)
    assert settings.get_graphical_editor() is True
    assert settings.get_saved_language() == 'en'
    settings.set_graphical_editor(False)
    assert settings.get_graphical_editor() is False
