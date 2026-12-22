import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

function load(){
  const ctx = {};
  vm.runInNewContext(readFileSync(new URL('../dist/booth-edits.js', import.meta.url), 'utf8'), ctx);
  return ctx.FalsifyBoothEdits;
}
const R = (x, y, w = 0.02, h = 0.01) => ({x, y, w, h});

test('add, overlap replaces the older edit, update and remove', () => {
  const s = load();
  const a = s.add({pageIndex: 4, rects: [R(0.3, 0.1)], originalText: '0.95', newText: '0.50'});
  s.add({pageIndex: 4, rects: [R(0.6, 0.1)], originalText: '0.52', newText: '0.11'});
  assert.equal(s.list().length, 2);
  s.add({pageIndex: 4, rects: [R(0.29, 0.095, 0.05, 0.02)], originalText: '0.95', newText: '0.40'});
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.11', '0.40'], 'the newest wins over the overlapped edit');
  const top = s.at(4, 0.3, 0.1);
  assert.equal(top.newText, '0.40');
  s.update(top.id, '0.95');
  assert.equal(s.list().length, 1, 'back to the original text removes the edit');
  s.remove(s.list()[0].id);
  assert.equal(s.list().length, 0);
  assert.notEqual(a.id, undefined);
});

test('deletion keeps an empty newText; restore drops invalid rows', () => {
  const s = load();
  s.add({pageIndex: 4, rects: [R(0.1, 0.2, 0.4, 0.03)], originalText: 'Table 1: Agreement…', newText: ''});
  const saved = s.serialize();
  const t = load();
  assert.equal(t.restore(saved).length, 1);
  assert.equal(t.list()[0].newText, '');
  assert.equal(t.restore('[{"pageIndex":-1}]').length, 0);
  assert.throws(() => t.add({pageIndex: 0, rects: []}));
});

test('undo and redo step through add, update and remove; a new change clears redo', () => {
  const s = load();
  const seen = [];
  s.subscribe(list => seen.push(list.length));
  assert.equal(s.canUndo(), false);
  assert.equal(s.canRedo(), false);
  assert.equal(s.undo(), false, 'nothing to undo');
  assert.equal(s.redo(), false, 'nothing to redo');
  const a = s.add({pageIndex: 0, rects: [R(0.1, 0.1)], originalText: '0.95', newText: '0.50'});
  const b = s.add({pageIndex: 1, rects: [R(0.5, 0.5)], originalText: '12', newText: '21'});
  s.update(a.id, '0.40');
  s.remove(b.id);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.40']);
  assert.equal(s.canUndo(), true);

  seen.length = 0;
  assert.equal(s.undo(), true);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.40', '21'], 'undo remove');
  assert.deepEqual(seen, [2], 'undo emits once');
  assert.equal(s.undo(), true);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.50', '21'], 'undo update');
  assert.equal(s.undo(), true);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.50'], 'undo add');
  assert.equal(s.undo(), true);
  assert.equal(s.list().length, 0);
  assert.equal(s.canUndo(), false);
  assert.equal(s.undo(), false);
  assert.equal(s.canRedo(), true);

  assert.equal(s.redo(), true);
  assert.equal(s.redo(), true);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.50', '21'], 'redo replays add and add');
  assert.equal(s.list()[0].id, a.id, 'redo restores the same ids');
  assert.equal(s.canRedo(), true);

  s.add({pageIndex: 2, rects: [R(0.2, 0.2)], originalText: 'x', newText: 'y'});
  assert.equal(s.canRedo(), false, 'a new change drops the redo stack');
  assert.equal(s.redo(), false);
  assert.equal(s.undo(), true);
  assert.deepEqual([...s.list().map(e => e.newText)], ['0.50', '21']);
});

test('history records only changes that alter the list', () => {
  const s = load();
  const a = s.add({pageIndex: 0, rects: [R(0.1, 0.1)], originalText: '0.95', newText: '0.50'});
  assert.equal(s.undo(), true);
  assert.equal(s.redo(), true);
  assert.equal(s.canRedo(), false);
  s.update(a.id, '0.50');
  s.update('missing', 'z');
  s.remove('missing');
  s.add({pageIndex: 3, rects: [R(0.7, 0.7)], originalText: 'same', newText: 'same'});
  assert.equal(s.undo(), true, 'one real step');
  assert.equal(s.canUndo(), false, 'no-op update, unknown ids and a no-op add left no history');

  assert.equal(s.redo(), true);
  s.update(a.id, '0.95');
  assert.equal(s.list().length, 0, 'back to the original removes the edit');
  assert.equal(s.undo(), true, 'that removal is one undo step');
  assert.equal(s.list()[0].newText, '0.50');

  const c = s.add({pageIndex: 0, rects: [R(0.09, 0.09, 0.05, 0.03)], originalText: '0.95', newText: '0.10'});
  assert.deepEqual([...s.list().map(e => e.id)], [c.id], 'the newer overlapping edit replaced the older one');
  assert.equal(s.undo(), true, 'replacement is one step');
  assert.deepEqual([...s.list().map(e => e.id)], [a.id]);
});

test('snapshots are deep copies: callers mutating list() or an assist object never change history', () => {
  const s = load();
  const assist = {kind: 'my-ai', reason: 'why'};
  const a = s.add({pageIndex: 0, rects: [R(0.1, 0.1)], originalText: '1', newText: '2', assist});
  s.update(a.id, '3');
  assert.equal(s.list()[0].assist.reason, '', 'a changed text clears the stored reason');
  const leaked = s.list();
  leaked[0].rects[0].x = 0.9;
  leaked[0].assist.kind = 'tampered';
  assist.reason = 'tampered';
  assert.equal(s.undo(), true);
  const back = s.list()[0];
  assert.equal(back.newText, '2');
  assert.equal(back.rects[0].x, 0.1);
  assert.deepEqual({...back.assist}, {kind: 'my-ai', reason: 'why'});
  assert.equal(s.redo(), true);
  assert.equal(s.list()[0].rects[0].x, 0.1);
  assert.equal(s.list()[0].assist.kind, 'my-ai');
});

test('clear and restore start a fresh history', () => {
  const s = load();
  s.add({pageIndex: 0, rects: [R(0.1, 0.1)], originalText: '1', newText: '2'});
  s.add({pageIndex: 0, rects: [R(0.5, 0.5)], originalText: '3', newText: '4'});
  s.undo();
  assert.equal(s.canUndo() && s.canRedo(), true);
  s.clear();
  assert.equal(s.canUndo(), false);
  assert.equal(s.canRedo(), false);
  assert.equal(s.list().length, 0);
  s.clear();
  assert.equal(s.canUndo(), false, 'clearing an empty list records nothing');

  s.add({pageIndex: 0, rects: [R(0.1, 0.1)], originalText: '1', newText: '2'});
  const saved = s.serialize();
  s.add({pageIndex: 0, rects: [R(0.5, 0.5)], originalText: '3', newText: '4'});
  s.undo();
  assert.equal(s.restore(saved).length, 1);
  assert.equal(s.canUndo(), false);
  assert.equal(s.canRedo(), false);
  assert.equal(s.undo(), false);
  assert.equal(s.list().length, 1);
});

test('paragraph contextBefore/contextAfter survive add, update and restore, empty strings included', () => {
  const s = load();
  const a = s.add({pageIndex: 2, rects: [R(0.1, 0.5)], originalText: 'good', newText: '', source: 'paragraph', contextBefore: '', contextAfter: ' and'});
  assert.equal(a.contextBefore, '');
  assert.equal(a.contextAfter, ' and');
  s.update(a.id, 'great');
  assert.deepEqual({...s.list()[0]}.contextAfter, ' and');
  const t = load();
  const [restored] = t.restore(s.serialize());
  assert.equal(restored.contextBefore, '');
  assert.equal(restored.contextAfter, ' and');
  assert.equal(restored.newText, 'great');
  const tap = s.add({pageIndex: 3, rects: [R(0.1, 0.5)], originalText: '1', newText: '2', contextBefore: 7});
  assert.equal('contextBefore' in tap, false, 'only strings are kept');
});
