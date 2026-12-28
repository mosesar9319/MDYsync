import assert from 'node:assert/strict';
import test from 'node:test';
import handler, { shiurimIn } from '../../netlify/functions/sync-index.mjs';

const blob = (path, sha) => ({ type: 'blob', path, sha });

test('a shiur is listed under the dapim that play its sync, by equal blobs', () => {
  assert.deepEqual(shiurimIn([
    blob('by-video/aaaaaaaaaaa.json', '1'), blob('by-ref/Bava-Metzia-10a.json', '1'), blob('by-ref/Bava-Metzia-9b.json', '1'),
    blob('by-video/Hebrew-bbbbbbbbbbb.json', '2'), blob('by-ref/Hebrew-Bava-Metzia-10a.json', '2'),
    blob('by-video/ccccccccccc.json', '3'), // replaced since by another recording
    blob('manual-syncs/Hebrew-bbbbbbbbbbb.json', '4'), blob('manual-plain/Hebrew-bbbbbbbbbbb.json', '5'),
    { type: 'tree', path: 'by-video', sha: '6' },
  ]), [
    { name: 'aaaaaaaaaaa', refs: ['Bava Metzia 9b', 'Bava Metzia 10a'], manual: false },
    { name: 'Hebrew-bbbbbbbbbbb', refs: ['Bava Metzia 10a'], manual: true },
    { name: 'ccccccccccc', refs: [], manual: false },
  ]);
});

test('the history of one shiur; a name that is no sync is refused without asking GitHub', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.Netlify = { env: { get: () => 'token' } };
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return Response.json([{ commit: { committer: { date: '2026-12-27T18:00:00Z' }, message: 'Add OCR result\n\nmore' } }]);
  };
  const answer = await handler(new Request('https://dafsync.com/api/sync-index?history=Hebrew-bbbbbbbbbbb'));
  assert.deepEqual(await answer.json(), { changes: [{ at: '2026-12-27T18:00:00Z', message: 'Add OCR result' }] });
  assert.match(asked[0], /commits\?sha=results&per_page=15&path=by-video%2FHebrew-bbbbbbbbbbb\.json$/);
  assert.equal((await handler(new Request('https://dafsync.com/api/sync-index?history=../secrets'))).status, 400);
  assert.equal(asked.length, 1);
});
