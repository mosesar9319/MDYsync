import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { applyAll } from '../../tools/apply-manual-syncs.mjs';
import { HALACHA, NAME, alignment } from '../fixtures/sync-alignment.mjs';

const VIDEO = `by-video/${NAME}.json`;
const REF = 'by-ref/Temurah-9a.json';
const PLAIN = `manual-plain/${NAME}.json`;

// A results checkout with the files given, thrown away after the test.
function results(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'manual-syncs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, document) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), JSON.stringify(document)); };
  for (const [path, document] of Object.entries(files)) write(path, document);
  return { root, write, read: (path) => JSON.parse(readFileSync(join(root, path), 'utf8')) };
}
const run = (at, undo = false) => { const lines = []; return { changed: applyAll(at.root, { undo, log: (line) => lines.push(line) }), lines }; };
const saved = { savedAt: '2026-12-28T10:00:00.000Z', placements: [HALACHA] };

test('a shiur synced again gets its hand-synced words back, in both files', (t) => {
  const at = results(t, { [VIDEO]: alignment({ jobId: 'job-2' }), [REF]: alignment({ jobId: 'job-2' }), [`manual-syncs/${NAME}.json`]: saved });
  assert.deepEqual(run(at).changed, [NAME]);
  assert.deepEqual(at.read(PLAIN), alignment({ jobId: 'job-2' }));
  assert.deepEqual(at.read(VIDEO).manualSync, { count: 1, at: saved.savedAt });
  assert.equal(at.read(VIDEO).jobId, 'job-2');
  assert.deepEqual(at.read(REF), at.read(VIDEO));
  assert.deepEqual(run(at).changed, [], 'a second run has nothing to do');
});

test('--undo gives the engine\'s sync back, and running again puts the words in again', (t) => {
  const at = results(t, { [VIDEO]: alignment(), [REF]: alignment(), [`manual-syncs/${NAME}.json`]: saved });
  run(at);
  const withWords = at.read(VIDEO);
  assert.deepEqual(run(at, true).changed, [NAME]);
  assert.deepEqual(at.read(VIDEO), alignment());
  assert.deepEqual(at.read(REF), alignment());
  run(at);
  assert.deepEqual(at.read(VIDEO), withWords);
});

test('a daf that plays another shiur is left alone', (t) => {
  const other = alignment({ videoId: 'zzzzzzzzzzz' });
  const at = results(t, { [VIDEO]: alignment(), [REF]: other, [`manual-syncs/${NAME}.json`]: saved });
  run(at);
  assert.deepEqual(at.read(REF), other);
});

test('words whose text has changed are left out, and said so', (t) => {
  const at = results(t, { [VIDEO]: alignment(), [`manual-syncs/${NAME}.json`]: { ...saved, placements: [HALACHA, { ...HALACHA, w0: 6, w1: 6, text: 'אחרת' }] } });
  const { lines } = run(at);
  assert.equal(at.read(VIDEO).manualSync.count, 1);
  assert.match(lines.join('\n'), /words 6-6 left out\. The text of the daf has changed/);
});

test('without anything synced by hand nothing is read or written', (t) => {
  const at = results(t, { [VIDEO]: alignment() });
  assert.deepEqual(run(at).changed, []);
  assert.deepEqual(at.read(VIDEO), alignment());
});
