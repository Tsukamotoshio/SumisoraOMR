import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONTEXT_MENU, SHORTCUTS, SHORTCUT_GROUPS, matchShortcut } from './shortcuts.js';

const press = (key, mods = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

test('no two rows answer to the same key in the same mode', () => {
  for (const mode of ['select', 'input']) {
    const seen = new Map();
    for (const row of SHORTCUTS.filter((s) => !s.mode || s.mode === mode)) {
      for (const key of row.keys) {
        for (const shift of row.shift === undefined ? [true, false] : [row.shift]) {
          const combo = `${row.ctrl ? 'Ctrl+' : ''}${shift ? 'Shift+' : ''}${key}`;
          assert.ok(!seen.has(combo), `${mode}: ${combo} is both ${seen.get(combo)} and ${row.id}`);
          seen.set(combo, row.id);
          assert.equal(matchShortcut(press(key, { ctrlKey: !!row.ctrl, shiftKey: shift }), mode), row.id, combo);
        }
      }
    }
  }
});

const MENU_ONLY = ['change'];      // no key: in the context menu alone

test('the editor has an action for every row, and no action without a row', () => {
  const src = readFileSync(new URL('./editor-keys.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const block = /const ED_ACTIONS = \{\n([\s\S]*?)\n\};/.exec(src);
  assert.ok(block, 'ED_ACTIONS not found in editor-keys.js -- renamed? update this test');
  const actions = [...block[1].matchAll(/^ {2}'?([a-z-]+)'?:/gm)].map((m) => m[1]);
  assert.deepEqual([...actions].sort(), [...new Set([...SHORTCUTS.map((s) => s.id), ...MENU_ONLY])].sort());
});

test('every row can be listed in the help', () => {
  for (const row of SHORTCUTS) {
    assert.ok(row.show && row.label, row.id);
    assert.ok(SHORTCUT_GROUPS.includes(row.group), row.id);
  }
});

test('every menu item is an action that needs no key of its own', () => {
  for (const [kind, groups] of Object.entries(CONTEXT_MENU)) {
    const ids = groups.flat().map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length, kind);
    for (const id of ids.filter((i) => !MENU_ONLY.includes(i))) {
      const row = SHORTCUTS.find((s) => s.id === id);
      assert.ok(row, id);
      assert.ok(!['pitch', 'insert-note', 'input-accidental'].includes(id), `${id} reads the pressed key`);
      if (kind === 'measure') assert.ok(!row.mode, `${id} does nothing while entering notes`);
    }
  }
});

test('a digit edits in one mode and inserts in the other', () => {
  assert.equal(matchShortcut(press('5'), 'select'), 'pitch');
  assert.equal(matchShortcut(press('5'), 'input'), 'insert-note');
});

test('modifiers: caps lock does not break Ctrl keys, Alt is never ours', () => {
  assert.equal(matchShortcut(press('Z', { ctrlKey: true }), 'select'), 'undo');
  assert.equal(matchShortcut(press('Z', { ctrlKey: true, shiftKey: true }), 'select'), 'redo');
  assert.equal(matchShortcut(press('z', { metaKey: true }), 'select'), 'undo');
  assert.equal(matchShortcut(press('n'), 'select'), 'natural');
  assert.equal(matchShortcut(press('N', { shiftKey: true }), 'select'), 'input-mode');
  assert.equal(matchShortcut(press('5', { altKey: true }), 'select'), null);
  assert.equal(matchShortcut(press('5', { ctrlKey: true }), 'select'), null);
  assert.equal(matchShortcut(press('q'), 'select'), null);
});
