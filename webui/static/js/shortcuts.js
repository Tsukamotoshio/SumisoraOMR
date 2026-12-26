// shortcuts.js — the score editor's keyboard shortcuts (stage 8.3).
//
// One table read by both sides: the key handler looks a pressed key up here
// (`matchShortcut`) and runs the action of that id, and the help overlay lists
// the same rows. A key that is not in the table does nothing, so the help
// cannot fall behind the code.
//
// A row: `id` the action; `group` its section of the help; `mode` 'select' or
// 'input' when it means something only there; `keys` the values of
// KeyboardEvent.key; `ctrl` / `shift` the modifiers (`shift` left out: either
// way); `show` how the key is printed; `label` an i18n key; `differs` an i18n
// key saying what MuseScore does instead, on the keys its users would mispress.
const DIGITS = ['1', '2', '3', '4', '5', '6', '7'];

export const SHORTCUTS = [
  { id: 'pitch', group: 'select', mode: 'select', keys: DIGITS, show: '1 – 7', label: 'w.ed.key.pitch', differs: 'w.ed.key.ms_digits' },
  { id: 'rest', group: 'select', mode: 'select', keys: ['0'], show: '0', label: 'w.ed.key.rest' },
  { id: 'octave-up', group: 'select', mode: 'select', keys: ['ArrowUp'], show: '↑', label: 'w.ed.key.octave_up', differs: 'w.ed.key.ms_updown' },
  { id: 'octave-down', group: 'select', mode: 'select', keys: ['ArrowDown'], show: '↓', label: 'w.ed.key.octave_down', differs: 'w.ed.key.ms_updown' },
  { id: 'longer', group: 'select', mode: 'select', keys: ['+', '='], show: '+', label: 'w.ed.key.longer', differs: 'w.ed.key.ms_plus' },
  { id: 'shorter', group: 'select', mode: 'select', keys: ['-'], show: '-', label: 'w.ed.key.shorter', differs: 'w.ed.key.ms_minus' },
  { id: 'dot', group: 'select', mode: 'select', keys: ['.'], show: '.', label: 'w.ed.key.dot' },
  { id: 'sharp', group: 'select', mode: 'select', keys: ['#'], show: '#', label: 'w.ed.key.sharp', differs: 'w.ed.key.ms_sharp' },
  { id: 'flat', group: 'select', mode: 'select', keys: ['b'], show: 'b', label: 'w.ed.key.flat', differs: 'w.ed.key.ms_letters' },
  { id: 'natural', group: 'select', mode: 'select', keys: ['n'], show: 'n', label: 'w.ed.key.natural', differs: 'w.ed.key.ms_n' },
  { id: 'delete-note', group: 'select', mode: 'select', keys: ['Delete', 'Backspace'], show: 'Delete', label: 'w.ed.key.delete_note', differs: 'w.ed.key.ms_delete' },
  { id: 'palette', group: 'select', mode: 'select', keys: ['d', 'D'], show: 'D', label: 'w.ed.key.palette', differs: 'w.ed.key.ms_letters' },
  { id: 'lyrics', group: 'select', mode: 'select', ctrl: true, keys: ['l'], show: 'Ctrl+L', label: 'w.ed.key.lyrics' },
  { id: 'select-prev', group: 'select', mode: 'select', keys: ['ArrowLeft'], show: '←', label: 'w.ed.key.select_prev' },
  { id: 'select-next', group: 'select', mode: 'select', keys: ['ArrowRight'], show: '→', label: 'w.ed.key.select_next' },
  { id: 'select-all', group: 'select', mode: 'select', ctrl: true, keys: ['a'], show: 'Ctrl+A', label: 'w.ed.key.select_all' },
  { id: 'cut', group: 'select', mode: 'select', ctrl: true, keys: ['x'], show: 'Ctrl+X', label: 'w.ed.key.cut' },

  { id: 'input-mode', group: 'input', keys: ['N'], show: 'Shift+N', label: 'w.ed.key.input_mode', differs: 'w.ed.key.ms_input' },
  { id: 'insert-note', group: 'input', mode: 'input', keys: ['0', ...DIGITS], show: '0 – 7', label: 'w.ed.key.insert_note', differs: 'w.ed.key.ms_digits' },
  { id: 'input-octave-up', group: 'input', mode: 'input', keys: ['ArrowUp'], show: '↑', label: 'w.ed.key.input_octave_up', differs: 'w.ed.key.ms_updown' },
  { id: 'input-octave-down', group: 'input', mode: 'input', keys: ['ArrowDown'], show: '↓', label: 'w.ed.key.input_octave_down', differs: 'w.ed.key.ms_updown' },
  { id: 'input-longer', group: 'input', mode: 'input', keys: ['+', '='], show: '+', label: 'w.ed.key.input_longer', differs: 'w.ed.key.ms_plus' },
  { id: 'input-shorter', group: 'input', mode: 'input', keys: ['-'], show: '-', label: 'w.ed.key.input_shorter', differs: 'w.ed.key.ms_minus' },
  { id: 'input-dot', group: 'input', mode: 'input', keys: ['.'], show: '.', label: 'w.ed.key.input_dot' },
  { id: 'input-accidental', group: 'input', mode: 'input', keys: ['#', 'b', 'n'], show: '#  b  n', label: 'w.ed.key.input_accidental', differs: 'w.ed.key.ms_sharp' },
  { id: 'cursor-prev', group: 'input', mode: 'input', keys: ['ArrowLeft'], show: '←', label: 'w.ed.key.cursor_prev' },
  { id: 'cursor-next', group: 'input', mode: 'input', keys: ['ArrowRight'], show: '→', label: 'w.ed.key.cursor_next' },
  { id: 'take-back', group: 'input', mode: 'input', keys: ['Backspace'], show: 'Backspace', label: 'w.ed.key.take_back' },

  { id: 'measure-prev', group: 'measure', ctrl: true, keys: ['ArrowLeft'], show: 'Ctrl+←', label: 'w.ed.key.measure_prev' },
  { id: 'measure-next', group: 'measure', ctrl: true, keys: ['ArrowRight'], show: 'Ctrl+→', label: 'w.ed.key.measure_next' },
  { id: 'to-start', group: 'measure', keys: ['Home'], show: 'Home', label: 'w.ed.key.to_start' },
  { id: 'to-end', group: 'measure', keys: ['End'], show: 'End', label: 'w.ed.key.to_end' },
  { id: 'insert-measure', group: 'measure', keys: ['Enter'], show: 'Enter', label: 'w.ed.key.insert_measure', differs: 'w.ed.key.ms_enter' },
  { id: 'delete-measure', group: 'measure', ctrl: true, keys: ['Delete', 'Backspace'], show: 'Ctrl+Delete', label: 'w.ed.key.delete_measure' },
  { id: 'copy', group: 'measure', ctrl: true, keys: ['c'], show: 'Ctrl+C', label: 'w.ed.key.copy' },
  { id: 'paste', group: 'measure', ctrl: true, keys: ['v'], show: 'Ctrl+V', label: 'w.ed.key.paste' },

  { id: 'play', group: 'general', keys: [' '], show: 'Space', label: 'w.ed.key.play' },
  { id: 'undo', group: 'general', ctrl: true, shift: false, keys: ['z'], show: 'Ctrl+Z', label: 'w.ed.key.undo' },
  { id: 'redo', group: 'general', ctrl: true, keys: ['y'], show: 'Ctrl+Y', label: 'w.ed.key.redo' },
  { id: 'redo', group: 'general', ctrl: true, shift: true, keys: ['z'], show: 'Ctrl+Shift+Z', label: 'w.ed.key.redo' },
  { id: 'save', group: 'general', ctrl: true, keys: ['s'], show: 'Ctrl+S', label: 'w.ed.key.save' },
  { id: 'zoom-in', group: 'general', ctrl: true, keys: ['=', '+'], show: 'Ctrl++', label: 'w.ed.key.zoom_in' },
  { id: 'zoom-out', group: 'general', ctrl: true, keys: ['-', '_'], show: 'Ctrl+-', label: 'w.ed.key.zoom_out' },
  { id: 'zoom-reset', group: 'general', ctrl: true, keys: ['0'], show: 'Ctrl+0', label: 'w.ed.key.zoom_reset' },
  { id: 'escape', group: 'general', keys: ['Escape'], show: 'Esc', label: 'w.ed.key.escape' },
  { id: 'help', group: 'general', keys: ['?', '？'], show: '?', label: 'w.ed.key.help' },
];

/** The sections of the help, in order. */
export const SHORTCUT_GROUPS = ['select', 'input', 'measure', 'general'];

/**
 * The score's context menu (stage 8.4): groups of the actions above, so an item and its key cannot differ.
 * `note`: on a selectable note; `measure`: on a rest or a dash, or while entering notes. `label` where the
 * help's wording is too long for a menu, or there is no key (`change`).
 */
export const CONTEXT_MENU = {
  note: [
    [{ id: 'longer' }, { id: 'shorter' }, { id: 'dot' }],
    [{ id: 'sharp' }, { id: 'flat' }, { id: 'natural' }, { id: 'octave-up' }, { id: 'octave-down' }],
    [{ id: 'palette', label: 'w.ed.menu.marks' }, { id: 'lyrics', label: 'w.ed.menu.lyrics' }],
    [{ id: 'cut', label: 'w.ed.menu.cut' }, { id: 'copy', label: 'w.ed.menu.copy' }, { id: 'paste', label: 'w.ed.menu.paste' }, { id: 'delete-note' }],
    [{ id: 'insert-measure' }, { id: 'delete-measure' }, { id: 'change', label: 'w.ed.menu.change' }],
  ],
  measure: [
    [{ id: 'paste', label: 'w.ed.menu.paste' }],
    [{ id: 'insert-measure' }, { id: 'delete-measure' }, { id: 'change', label: 'w.ed.menu.change' }],
  ],
};

/** What the pressed key does in this mode ('select' or 'input'): the id of an action, or null. */
export function matchShortcut(e, mode) {
  if (e.altKey) return null;
  const ctrl = !!(e.ctrlKey || e.metaKey);
  // 带 Ctrl 的字母不分大小写：大写锁定开着时 Ctrl+Z 送来的是 'Z'。不带 Ctrl 时要分——n 是还原号，N 是录入模式
  const key = ctrl && e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const row = SHORTCUTS.find((s) => (!s.mode || s.mode === mode) && !!s.ctrl === ctrl
    && (s.shift === undefined || s.shift === !!e.shiftKey) && s.keys.includes(key));
  return row ? row.id : null;
}
