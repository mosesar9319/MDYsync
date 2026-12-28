import assert from 'node:assert/strict';
import test from 'node:test';
import handler from '../../netlify/functions/save-manual-syncs.mjs';
import { HALACHA, NAME, alignment } from '../fixtures/sync-alignment.mjs';

const VIDEO = `by-video/${NAME}.json`;
const REF = 'by-ref/Temurah-9a.json';
const MANUAL = `manual-syncs/${NAME}.json`;
const PLAIN = `manual-plain/${NAME}.json`;

// Supabase and GitHub, standing in: `files` is the results branch.
function world(t, { files, admin = true, busy = 0 } = {}) {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.Netlify = { env: { get: () => 'github-token' } };
  const state = { files: { ...files }, commits: [], refused: busy, tree: null };
  globalThis.fetch = async (input, { method = 'GET', headers = {}, body } = {}) => {
    const url = new URL(String(input));
    const sent = body ? JSON.parse(body) : null;
    if (url.hostname.endsWith('.supabase.co')) {
      if (headers.Authorization !== 'Bearer reader') return new Response('no', { status: 401 });
      if (url.pathname === '/auth/v1/user') return Response.json({ id: 'user-1' });
      assert.equal(url.searchParams.get('id'), 'eq.user-1');
      return Response.json([{ is_admin: admin }]);
    }
    assert.equal(url.hostname, 'api.github.com');
    assert.equal(headers.Authorization, 'Bearer github-token');
    const path = url.pathname.replace('/repos/mosesar9319/mdysync/', '').replace('/repos/mosesar9319/MDYsync/', '');
    if (path === 'git/ref/heads/results') return Response.json({ object: { sha: `head-${state.commits.length}` } });
    if (path.startsWith('contents/')) {
      const file = state.files[path.slice('contents/'.length)];
      return file ? Response.json(file) : new Response('none', { status: 404 });
    }
    if (method === 'POST' && path === 'git/trees') { state.tree = sent.tree; return Response.json({ sha: 'tree' }); }
    if (method === 'POST' && path === 'git/commits') { state.message = sent.message; return Response.json({ sha: 'commit' }); }
    if (path.startsWith('git/commits/')) return Response.json({ tree: { sha: 'base' } });
    if (method === 'PATCH' && path === 'git/refs/heads/results') {
      assert.equal(sent.force, false);
      if (state.refused > 0) { state.refused -= 1; return new Response('moved', { status: 422 }); }
      for (const { path: name, content } of state.tree) state.files[name] = JSON.parse(content);
      state.commits.push(state.message);
      return Response.json({});
    }
    throw new Error(`Not expected: ${method} ${url}`);
  };
  return state;
}

const send = (body, { origin = 'https://dafsync.com', token = 'reader' } = {}) => handler(new Request('https://dafsync.com/api/save-manual-syncs', {
  method: 'POST', headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ name: NAME, jobId: 'job-1', base: null, placements: [HALACHA], ...body }),
}));
const published = () => ({ [VIDEO]: alignment(), [REF]: alignment() });

test('an admin\'s changes go out in one commit: the list, the sync from before, and what viewers get', async (t) => {
  const state = world(t, { files: published() });
  const answer = await send({});
  assert.equal(answer.status, 200);
  const { savedAt, files } = await answer.json();
  assert.deepEqual(files, [MANUAL, PLAIN, VIDEO, REF]);
  assert.deepEqual(state.commits, [`Synced by hand: ${NAME} (1 phrase)`]);
  assert.deepEqual([state.files[MANUAL].savedAt, state.files[MANUAL].placements], [savedAt, [HALACHA]]);
  assert.deepEqual(state.files[PLAIN], alignment());
  assert.deepEqual(state.files[VIDEO].manualSync, { count: 1, at: savedAt });
  assert.deepEqual(state.files[REF], state.files[VIDEO]);
});

test('taking everything out again gives viewers the engine\'s own sync back', async (t) => {
  const state = world(t, { files: published() });
  const { savedAt } = await (await send({})).json();
  assert.equal((await send({ base: savedAt, placements: [] })).status, 200);
  assert.deepEqual(state.files[VIDEO], alignment());
  assert.deepEqual(state.files[REF], alignment());
});

test('a second change starts from the engine\'s sync, not from the first change', async (t) => {
  const state = world(t, { files: published() });
  const { savedAt } = await (await send({})).json();
  await send({ base: savedAt, placements: [{ ...HALACHA, start: 30, end: 33 }] });
  assert.deepEqual(state.files[VIDEO].segments.filter((s) => s.manual).map((s) => s.start), [30]);
  assert.deepEqual(state.files[PLAIN], alignment());
});

test('no one but an admin can publish', async (t) => {
  const state = world(t, { files: published(), admin: false });
  assert.equal((await send({})).status, 403);
  assert.equal((await send({}, { token: 'someone-else' })).status, 403);
  assert.equal((await send({}, { token: null })).status, 403);
  assert.deepEqual(state.commits, []);
});

test('a preview of the site publishes nothing', async (t) => {
  const state = world(t, { files: published() });
  const answer = await send({}, { origin: 'https://deploy-preview-1--dafsync.netlify.app' });
  assert.equal(answer.status, 403);
  assert.match((await answer.json()).error, /not from a preview/);
  assert.deepEqual(state.commits, []);
});

test('nothing is written over a sync, or a list, that changed since the page was opened', async (t) => {
  const state = world(t, { files: published() });
  assert.equal((await send({ jobId: 'job-0' })).status, 409);
  await send({});
  assert.equal((await send({ base: null })).status, 409);
  assert.equal(state.commits.length, 1);
});

test('a sync job that publishes at the same moment only makes it try again', async (t) => {
  const state = world(t, { files: published(), busy: 2 });
  assert.equal((await send({})).status, 200);
  assert.equal(state.commits.length, 1);
});

test('when the branch never holds still, it says so and nothing is changed', async (t) => {
  const state = world(t, { files: published(), busy: 99 });
  assert.equal((await send({})).status, 503);
  assert.deepEqual(state.files, published());
});

test('a daf that plays another shiur keeps it', async (t) => {
  const other = alignment({ videoId: 'zzzzzzzzzzz' });
  const state = world(t, { files: { ...published(), [REF]: other } });
  assert.deepEqual((await (await send({})).json()).files, [MANUAL, PLAIN, VIDEO]);
  assert.deepEqual(state.files[REF], other);
});

test('what does not fit the daf is refused', async (t) => {
  const state = world(t, { files: published() });
  assert.equal((await send({ placements: [{ ...HALACHA, end: 5 }] })).status, 400);
  assert.equal((await send({ placements: 'all' })).status, 400);
  assert.equal((await send({ name: '../by-ref/Temurah-9a' })).status, 400);
  assert.equal((await send({ name: 'zzzzzzzzzzz' })).status, 404);
  assert.deepEqual(state.commits, []);
});

test('words joined to the ones beside them are published and kept as joined', async (t) => {
  const state = world(t, { files: published() });
  const join = { ...HALACHA, start: 10, end: 16, join: 'before' };
  assert.equal((await send({ placements: [join] })).status, 200);
  assert.deepEqual(state.files[MANUAL].placements, [join]);
  assert.deepEqual([state.files[VIDEO].segments[0].w1, state.files[VIDEO].segments[0].start], [5, 10]);
});
