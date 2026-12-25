# tests/test_jianpu_slurs.py — slurs from MusicXML to text, lyrics, model and drawing (stage 7.2).
import pytest
from music21 import converter

from core.notation.jianpu import build_jianpu_ly_text, build_jianpu_ly_text_from_doc
from core.notation.jianpu.doc_json import jianpu_doc_from_dict, jianpu_doc_to_dict
from core.notation.jianpu.parser import JianpuParseError, parse_jianpu_ly_text
from core.notation.jianpu.render_json import jianpu_section_to_render_json

HEAD = '1=C\n4/4\n'


def _parse(text):
    return parse_jianpu_ly_text(HEAD + text)


@pytest.mark.parametrize('line', [
    '1 ( 2 3 ) 4 | 5 ( 6 ) ( 7 ) 1 |',
    '1 2 3 4 ( | 5 ) 6 7 1 |',
    '3[ q1 ( q2 q3 ) ] 4 5 6 |',
    '1 ( \\f 0 2 ) 3 |',
])
def test_slurs_survive_the_trip_through_the_editor(line):
    doc = _parse(line)
    text = build_jianpu_ly_text_from_doc(jianpu_doc_from_dict(jianpu_doc_to_dict(doc)))
    assert line in text
    assert parse_jianpu_ly_text(text).sections[0].measures == doc.sections[0].measures


@pytest.mark.parametrize('line', [
    '1 ( 2 3 4 |',
    '1 ( 2 3 4 | NextPart 4/4 5 ) 6 7 1 |',
    '1 ( 2 3 4 | 3/4 5 ) 6 7 |',
    '1 2 ) 3 4 |',
    '1 ( ) 2 3 4 |',
    '1 ( 2 ( 3 ) 4 ) |',
    '( 1 2 ) 3 4 |',
    '0 ( 1 2 ) 3 |',
    '1 - ( 2 ) 3 |',
    '3[ ( q1 q2 ) q3 ] 4 5 6 |',
    '3[ q1 ( q2 q3 ] ) 4 5 6 |',
])
def test_what_the_model_cannot_hold_is_refused(line):
    with pytest.raises(JianpuParseError):
        _parse(line)


@pytest.mark.parametrize('mark,words', [('L:', 'a b _ d'), ('H:', '天 地 玄 黄')])
def test_a_slurred_group_takes_one_syllable(mark, words):
    doc = _parse(f'1 ( 2 ) 3 4 | 5 ( - 6 ) ( 7 ) |\n{mark} {words}\n')
    syllables = [note.lyrics[1][0] if note.lyrics else '' for m in doc.sections[0].measures for note in m]
    a, b, c, d = (w.replace('_', '') for w in words.split())
    assert syllables == [a, '', b, c, d, '', '', '']
    assert f'{mark} {words}' in build_jianpu_ly_text_from_doc(doc)
    drawn = jianpu_section_to_render_json(doc.sections[0], '1=C')['lyrics']
    assert [x['start'] for x in drawn if x['text'] in (a, d) and x.get('align') == 'left'] == [0.0, 4.0]


def test_syllables_left_over_under_a_slur_are_reported_before_an_edit_drops_them():
    from webui.editor import _writeback_losses
    for lyrics, losses in [('L: a b c d', {'syllables': 1}), ('H: 2. 天地玄黄', {'syllables': 1}), ('L: a b _ _ _', {})]:
        body = f'{HEAD}1 ( 2 ) 3 4 |\n{lyrics}\n'
        assert _writeback_losses(body, parse_jianpu_ly_text(body)) == losses


def test_a_slur_stays_in_its_own_voice():
    def note(voice, step, octave, length, mark=''):
        slur = f'<notations><slur type="{mark}" number="1"/></notations>' if mark else ''
        return (f'<note><pitch><step>{step}</step><octave>{octave}</octave></pitch><duration>{length}</duration>'
                f'<voice>{voice}</voice>{slur}</note>')
    back = '<backup><duration>4</duration></backup>'
    run = ''.join(note(2, *n) for n in [('C', 5, 1), ('B', 4, 1), ('A', 4, 1), ('B', 4, 1)])
    plain = note(1, 'C', 5, 4) + back + note(2, 'E', 4, 4)
    bars = [note(1, 'C', 5, 2, 'start') + note(1, 'D', 5, 2) + back + run,
            note(1, 'E', 5, 4, 'stop') + back + note(2, 'E', 5, 4), plain, plain]
    body = ''.join(f'<measure number="{i + 1}">{"<attributes><divisions>1</divisions></attributes>" if not i else ""}{b}</measure>'
                   for i, b in enumerate(bars))
    text = build_jianpu_ly_text(converter.parse(
        '<score-partwise version="3.1"><part-list><score-part id="P1"><part-name/></score-part></part-list>'
        f'<part id="P1">{body}</part></score-partwise>', format='musicxml'), 't')
    voices = text.split('NextPart')
    assert len(voices) == 2 and [v.count('(') for v in voices] == [1, 0]


def test_the_drawing_gets_where_each_slur_runs():
    render = jianpu_section_to_render_json(_parse('1 ( - 2 ) ( 3 | 4 ) 5 6 7 |').sections[0], '1=C')
    assert render['slurs'] == [{'start': 0.0, 'end': 2.0}, {'start': 2.0, 'end': 4.0}]
    assert 'slurs' not in jianpu_section_to_render_json(_parse('1 2 3 4 |').sections[0], '1=C')


def _score(*measures):
    """A one-part score; a note is 'C5', with s/e number for a slur start/end, '~' or '=' for a tie start/stop, 'w' for a word."""
    body = ''
    for number, notes in enumerate(measures, start=1):
        body += f'<measure number="{number}">'
        if number == 1:
            body += '<attributes><divisions>1</divisions><key><fifths>0</fifths><mode>major</mode></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
        for spec in notes.split():
            pitch, *marks = spec.split(':')
            ties = ''.join(f'<tie type="{t}"/>' for t in (('start',) * ('~' in marks) + ('stop',) * ('=' in marks)))
            slurs = ''.join(f'<slur type="{"start" if m[0] == "s" else "stop"}" number="{m[1]}"/>' for m in marks if m[0] in 'se')
            word = '<lyric number="1"><text>la</text></lyric>' if 'w' in marks else ''
            notations = f'<notations>{slurs}</notations>' if slurs else ''
            body += (f'<note><pitch><step>{pitch[0]}</step><octave>{pitch[1]}</octave></pitch><duration>1</duration>'
                     f'{ties}<type>quarter</type>{notations}{word}</note>')
        body += '</measure>'
    return converter.parse(
        '<?xml version="1.0"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name/></score-part>'
        f'</part-list><part id="P1">{body}</part></score-partwise>', format='musicxml')


@pytest.mark.parametrize('measures,line', [
    (['C4:s1 D4 E4:e1:s1 F4', 'G4:e1 A4 B4 C5'], '1 ( 2 3 ) ( 4 | 5 ) 6 7 1\' |'),
    (['C4:s1 D4:s2 E4:e2 F4:e1'], '1 2 ( 3 ) 4 |'),                                  # the shorter of two
    (['C4:s1 D4:w E4:e1 F4'], '1 2 3 4 |'),                                          # a syllable under it
    (['C4 D4 E4:s1 F4:~', 'F4:=:e1 G4 A4 B4'], '1 2 3 ( 4 ) | - 5 6 7 |'),           # ends on the held note
    (['C4 D4 E4 F4:~', 'F4:=:s1 G4:e1 A4 B4'], '1 2 3 4 ( | - 5 ) 6 7 |'),
    (['C4 D4 E4 F4:s1'], '1 2 3 4 |'),                                               # never ends
])
def test_slurs_are_read_from_the_score(measures, line):
    assert line in build_jianpu_ly_text(_score(*measures), 't')
