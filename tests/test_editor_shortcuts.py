"""The editor's shortcut help (webui/static/js/shortcuts.js) is worded in both languages."""
import re
from pathlib import Path

from webui.i18n import WEBUI_STRINGS

JS = Path(__file__).resolve().parent.parent / 'webui' / 'static' / 'js' / 'shortcuts.js'


def test_the_table_and_the_catalog_name_the_same_strings():
    src = JS.read_text(encoding='utf-8')
    used = set(re.findall(r"'(w\.ed\.(?:key|menu)\.\w+)'", src))
    groups = re.search(r'SHORTCUT_GROUPS = \[(.*?)\]', src)
    assert groups and len(used) > 30
    used |= {f'w.ed.key.group_{g}' for g in re.findall(r"'(\w+)'", groups.group(1))}
    used |= {'w.ed.key.btn', 'w.ed.key.tip', 'w.ed.key.title'}   # index.html
    assert used == {k for k in WEBUI_STRINGS if k.startswith(('w.ed.key.', 'w.ed.menu.'))}
    for key in used:
        assert WEBUI_STRINGS[key]['zh'] and WEBUI_STRINGS[key]['en'], key
