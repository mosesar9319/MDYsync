// /api/live-positions: the list of where the reading is on the daf while a
// shiur streams, written by the live caption workflow and read by everyone
// watching. Tokens here are signed with a key made for the test, standing in
// for GitHub's, and Netlify Blobs is an in-memory map, so nothing leaves the
// machine. Run with `npm run test:functions`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';
import handler, { readPositions, writePositions } from '../../netlify/functions/live-positions.mjs';
import {
  SCHEMA, GITHUB_ISSUER, REPOSITORY_ID, WORKFLOW, placeOf, verifyRunToken, acceptDocument, mergeWithEarlier,
  githubKeys, forgetKeysForTests, GITHUB_KEYS_URL, setStoreForTests, readerLastHeard,
} from '../../shared/live-positions.mjs';

const SITE = 'https://dafsync.com';
const PREVIEW = 'https://deploy-preview-262--dafsync.netlify.app';
const NOW = Date.parse('2026-11-28T20:00:00Z');

const github = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEYS = [{ ...github.publicKey.export({ format: 'jwk' }), kid: 'github-key-1', alg: 'RS256', use: 'sig' }];

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function sign(claims, { key = github.privateKey, kid = 'github-key-1', alg = 'RS256' } = {}) {
  const head = `${b64({ alg, kid, typ: 'JWT' })}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256').update(head).sign(key).toString('base64url');
  return `${head}.${signature}`;
}
const claimsFor = (origin, ref = 'refs/heads/main', extra = {}) => ({
  iss: GITHUB_ISSUER,
  aud: `${origin}/api/live-positions`,
  exp: NOW / 1000 + 300,
  nbf: NOW / 1000 - 5,
  iat: NOW / 1000,
  repository: 'mosesar9319/MDYsync',
  repository_id: REPOSITORY_ID,
  ref,
  workflow_ref: `${WORKFLOW}@${ref}`,
  job_workflow_ref: `${WORKFLOW}@${ref}`,
  ...extra,
});

const documentFor = (extra = {}) => ({
  schema: SCHEMA,
  videoId: 'ugJu_QRAhss',
  refs: ['Arakhin 11b', 'Arakhin 12a'],
  status: 'reading',
  startedAt: '2026-11-28T19:58:20Z',
  updatedAt: '2026-11-28T19:59:10Z',
  readFrom: 1622.12,
  readTo: 1704.9,
  streamZero: 1795894315.89,
  positions: [[1622.12, 'Arakhin 12a:6', 3, 6], [1702.1, 'Arakhin 12a:6', 6, 6], [1703.0]],
  ...extra,
});

function memoryStore() {
  const data = new Map();
  return {
    data,
    get: async (key) => (data.has(key) ? structuredClone(data.get(key)) : null),
    setJSON: async (key, value) => { data.set(key, structuredClone(value)); },
  };
}
const post = (origin, token, body) => new Request(`${origin}/api/live-positions`, {
  method: 'POST',
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const get = (origin, query, headers = {}) => new Request(`${origin}/api/live-positions${query}`, { headers });
const write = (request, store) => writePositions({ request, store, keysFor: async () => KEYS, now: NOW });

// ---- who may write ----------------------------------------------------------

test('the live caption workflow on main may write to the site', async () => {
  const store = memoryStore();
  const { code, body } = await write(post(SITE, sign(claimsFor(SITE)), documentFor()), store);
  assert.equal(code, 200);
  assert.deepEqual(body, { ok: true, rows: 3 });
  const stored = store.data.get('site/ugJu_QRAhss');
  assert.equal(stored.receivedAt, '2026-11-28T20:00:00.000Z');
  assert.deepEqual(stored.positions, documentFor().positions);
});

test('a run from a branch may write to a preview, never to the site', async () => {
  const ref = 'refs/heads/claude/project-thread-zlgarp';
  const store = memoryStore();
  const preview = await write(post(PREVIEW, sign(claimsFor(PREVIEW, ref)), documentFor()), store);
  assert.equal(preview.code, 200);
  assert.deepEqual([...store.data.keys()], ['preview-262/ugJu_QRAhss']);
  const site = await write(post(SITE, sign(claimsFor(SITE, ref)), documentFor()), store);
  assert.equal(site.code, 403);
  assert.match(site.body.error, /not the workflow on main/);
  assert.equal(store.data.size, 1);
});

test('a token made for a preview is no use against the site', async () => {
  const { code, body } = await write(post(SITE, sign(claimsFor(PREVIEW)), documentFor()), memoryStore());
  assert.equal(code, 403);
  assert.match(body.error, /different address/);
});

test('nothing else may write', async () => {
  const refused = async (token, pattern) => {
    const store = memoryStore();
    const { code, body } = await write(post(SITE, token, documentFor()), store);
    assert.equal(store.data.size, 0);
    assert.equal(code, token ? 403 : 401);
    if (pattern) assert.match(body.error, pattern);
  };
  await refused(null);
  await refused('not-a-token', /not a token/);
  await refused(sign(claimsFor(SITE), { key: stranger.privateKey }), /bad signature/);
  await refused(sign(claimsFor(SITE), { kid: 'some-other-key' }), /unknown signing key/);
  await refused(sign(claimsFor(SITE), { alg: 'none' }), /signature type/);
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { iss: 'https://example.org' })), /not from GitHub/);
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { exp: NOW / 1000 - 600 })), /expired/);
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { repository: 'someone/MDYsync' })), /different repository/);
  // The same name after a rename and takeover, but not the same repository.
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { repository_id: '42' })), /different repository/);
  const other = 'mosesar9319/MDYsync/.github/workflows/ocr-job.yml@refs/heads/main';
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { workflow_ref: other, job_workflow_ref: other })), /different workflow/);
  await refused(sign(claimsFor(SITE, 'refs/heads/main', { job_workflow_ref: other })), /different workflow/);
  // A header that only claims to be unsigned.
  const [head, payload] = sign(claimsFor(SITE)).split('.');
  await refused(`${head}.${payload}.`, /bad signature/);
});

test('verifyRunToken alone: the happy path returns the claims', () => {
  const verdict = verifyRunToken(sign(claimsFor(SITE)), { keys: KEYS, audience: `${SITE}/api/live-positions`, requireMain: true, now: NOW });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.claims.repository, 'mosesar9319/MDYsync');
});

test('each place keeps its own list', () => {
  assert.deepEqual(placeOf(`${SITE}/api/live-positions?v=x`), { space: 'site', audience: `${SITE}/api/live-positions`, preview: false });
  assert.deepEqual(placeOf(`${PREVIEW}/api/live-positions`), { space: 'preview-262', audience: `${PREVIEW}/api/live-positions`, preview: true });
  // A branch deploy is not a numbered preview: it is held to the site's rule.
  assert.equal(placeOf('https://some-branch--dafsync.netlify.app/api/live-positions').preview, false);
});

test("GitHub's keys are fetched once an hour, and again for a key not in hand", async () => {
  forgetKeysForTests();
  let fetched = 0;
  const fetchImpl = async (url) => {
    assert.equal(url, GITHUB_KEYS_URL);
    fetched += 1;
    return Response.json({ keys: [{ kid: `key-${fetched}`, kty: 'RSA' }] });
  };
  await githubKeys({ fetchImpl, now: NOW, wanted: 'key-1' });
  await githubKeys({ fetchImpl, now: NOW + 5 * 60 * 1000, wanted: 'key-1' });
  assert.equal(fetched, 1);
  // A token signed with a key not in hand: look again...
  await githubKeys({ fetchImpl, now: NOW + 5 * 60 * 1000, wanted: 'key-2' });
  assert.equal(fetched, 2);
  // ...but not more than once a minute, whatever keys tokens claim.
  await githubKeys({ fetchImpl, now: NOW + 5 * 60 * 1000 + 30 * 1000, wanted: 'key-9' });
  assert.equal(fetched, 2);
  await githubKeys({ fetchImpl, now: NOW + 2 * 60 * 60 * 1000, wanted: 'key-2' });
  assert.equal(fetched, 3);
  forgetKeysForTests();
});

// ---- what may be written ----------------------------------------------------

test('a list is stored from its checked fields only', () => {
  const { document } = acceptDocument(documentFor({ extra: '<script>', positions: [[10, 'Arakhin 12a:6', 3, 6]] }));
  assert.deepEqual(Object.keys(document), ['schema', 'videoId', 'refs', 'status', 'startedAt', 'updatedAt', 'readFrom', 'readTo', 'streamZero', 'positions']);
  assert.equal(acceptDocument(documentFor({ readFrom: null, readTo: null, streamZero: null, positions: [] })).error, undefined);
});

test('a malformed list is refused', async () => {
  const bad = [
    { schema: 'something-else' },
    { videoId: 'short' },
    { status: 'paused' },
    { refs: [] },
    { refs: ['<img src=x>'] },
    { startedAt: 'yesterday' },
    { readFrom: -1 },
    { readTo: 'soon' },
    { streamZero: 'now' },
    { positions: 'none' },
    { positions: [[5, 'Arakhin 12a:6', 3, 6], [4]] },             // time running backwards
    { positions: [[5, 'Arakhin 12a:6', 6, 3]] },                  // words running backwards
    { positions: [[5, 'Arakhin 12a:6', 3.5, 6]] },
    { positions: [[5, 'Chullin 2a:1', 0, 1]] },                   // not one of the dapim being followed
    { positions: [[5, 'Arakhin 12a:6<b>', 0, 1]] },
    { positions: [[5, 'Arakhin 12a:6', 0]] },
    { positions: [['5', 'Arakhin 12a:6', 0, 1]] },
  ];
  for (const change of bad) {
    assert.ok(acceptDocument(documentFor(change)).error, JSON.stringify(change));
  }
  const store = memoryStore();
  const refused = await write(post(SITE, sign(claimsFor(SITE)), documentFor({ status: 'paused' })), store);
  assert.equal(refused.code, 400);
  const notJson = await write(post(SITE, sign(claimsFor(SITE)), '{'), store);
  assert.equal(notJson.code, 400);
  const huge = await write(post(SITE, sign(claimsFor(SITE)), 'x'.repeat(500 * 1024)), store);
  assert.equal(huge.code, 413);
  assert.equal(store.data.size, 0);
});

test('a second reader on the same stream keeps what the first one found', () => {
  const first = acceptDocument(documentFor()).document;
  // The same reader sending again: its own list replaces what was stored.
  const again = acceptDocument(documentFor({ readTo: 1800, positions: [...documentFor().positions, [1750, 'Arakhin 12a:7', 0, 2]] })).document;
  assert.deepEqual(mergeWithEarlier(first, again), again);

  // Another reader joins at 2000: the first one's rows stay in front.
  const second = acceptDocument(documentFor({
    startedAt: '2026-11-28T20:05:00Z', readFrom: 2000, readTo: 2010, positions: [[2001, 'Arakhin 12a:8', 0, 3]],
  })).document;
  const stored = { ...again };
  const merged = mergeWithEarlier(stored, second);
  assert.equal(merged.readFrom, 1622.12);
  assert.deepEqual(merged.positions, [
    ...again.positions,
    [1800],                               // nobody read 1800-2000: the highlight comes off
    [2001, 'Arakhin 12a:8', 0, 3],
  ]);
  // The second reader sending again does not add a second gap or lose the first one's rows.
  const later = { ...second, readTo: 2020, positions: [...second.positions, [2015, 'Arakhin 12a:8', 4, 6]] };
  const mergedAgain = mergeWithEarlier(merged, later);
  assert.deepEqual(mergedAgain.positions, [...again.positions, [1800], [2001, 'Arakhin 12a:8', 0, 3], [2015, 'Arakhin 12a:8', 4, 6]]);
  // A different video's list is never mixed in.
  assert.deepEqual(mergeWithEarlier({ ...stored, videoId: 'AAAAAAAAAAA' }, second), second);
});

// ---- reading ---------------------------------------------------------------

test('anyone watching may read, and gets the list for the place they are on', async () => {
  const store = memoryStore();
  await write(post(SITE, sign(claimsFor(SITE)), documentFor()), store);
  const found = await readPositions({ request: get(SITE, '?v=ugJu_QRAhss'), store });
  assert.equal(found.code, 200);
  assert.equal(found.body.status, 'reading');
  assert.equal(found.body.positions.length, 3);
  // The preview has its own list, and it is empty.
  const preview = await readPositions({ request: get(PREVIEW, '?v=ugJu_QRAhss'), store });
  assert.deepEqual(preview.body, { status: 'absent', videoId: 'ugJu_QRAhss' });
  const none = await readPositions({ request: get(SITE, '?v=AAAAAAAAAAA'), store });
  assert.deepEqual(none.body, { status: 'absent', videoId: 'AAAAAAAAAAA' });
  // What the live poll asks: when was this stream's reader last heard from?
  assert.equal(await readerLastHeard(store, 'ugJu_QRAhss'), '2026-11-28T20:00:00.000Z');
  assert.equal(await readerLastHeard(store, 'AAAAAAAAAAA'), null);
  assert.equal(await readerLastHeard(store, '../x'), null);
});

test('a bad video id or a foreign page is turned away', async () => {
  const store = memoryStore();
  assert.equal((await readPositions({ request: get(SITE, '?v=../../etc'), store })).code, 400);
  assert.equal((await readPositions({ request: get(SITE, ''), store })).code, 400);
  assert.equal((await readPositions({ request: get(SITE, '?v=ugJu_QRAhss', { Origin: 'https://example.org' }), store })).code, 403);
  assert.equal((await readPositions({ request: get(SITE, '?v=ugJu_QRAhss', { Origin: PREVIEW }), store })).code, 200);
});

test('the answer is cached at the edge for a few seconds, by video only', async () => {
  const store = memoryStore();
  setStoreForTests(store);
  try {
    const response = await handler(get(SITE, '?v=ugJu_QRAhss&anything=else'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Netlify-CDN-Cache-Control'), 'public, durable, max-age=3');
    assert.equal(response.headers.get('Netlify-Vary'), 'query=v');
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=2');
    const bad = await handler(get(SITE, ''));
    assert.equal(bad.headers.get('Cache-Control'), 'no-store');
    const unsigned = await handler(post(SITE, null, documentFor()));
    assert.equal(unsigned.status, 401);
    assert.equal((await handler(new Request(`${SITE}/api/live-positions`, { method: 'DELETE' }))).status, 405);
  } finally {
    setStoreForTests(null);
  }
});
