// Where the reading is on the daf while a shiur streams live.
//
//   GET  /api/live-positions?v=<video id>
//        What the live caption reader has found so far for that stream:
//        { schema, videoId, refs, status: 'reading' | 'ended', readFrom,
//          readTo, streamZero, positions: [[t, ref, w0, w1] | [t], ...] }
//        t is in the stream's own seconds, the number the embedded player
//        reports as getCurrentTime(). { status: 'absent' } when no reader
//        has followed that stream.
//
//   POST /api/live-positions
//        The reader's whole list so far. Only this repository's live
//        caption workflow may send it (see shared/live-positions.mjs for
//        how that is known without a stored secret).
//
// Every viewer of a live shiur asks for the same short list every few
// seconds. The answer is the same for all of them, so it is cached at
// Netlify's edge for three seconds: the number of people watching does not
// change how often this function runs.

import { getStore } from '@netlify/blobs';
import {
  placeOf, storeKey, isVideoId, verifyRunToken, githubKeys, tokenKeyId,
  acceptDocument, mergeWithEarlier, MAX_BODY_BYTES,
} from '../../shared/live-positions.mjs';
import { isAllowedOrigin } from '../../shared/dafsync-config.mjs';

let storeOverride = null;
export const setStoreForTests = (store) => { storeOverride = store; };
// Strong consistency: a viewer's next request must see what the reader just sent.
const positionsStore = () => storeOverride || getStore({ name: 'live-positions', consistency: 'strong' });

export async function readPositions({ request, store }) {
  const origin = request.headers.get('Origin');
  if (origin && !isAllowedOrigin(origin)) return { code: 403, body: { error: 'Origin not permitted.' } };
  const url = new URL(request.url);
  const videoId = url.searchParams.get('v');
  if (!isVideoId(videoId)) return { code: 400, body: { error: 'Which video? Use ?v=<YouTube video id>.' } };
  const { space } = placeOf(request.url);
  const document = await store.get(storeKey(space, videoId), { type: 'json' }).catch(() => null);
  return { code: 200, body: document || { status: 'absent', videoId } };
}

export async function writePositions({ request, store, keysFor = (wanted) => githubKeys({ wanted }), now = Date.now() }) {
  const { space, audience, preview } = placeOf(request.url);
  const token = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  if (!token) return { code: 401, body: { error: 'No run token.' } };
  let keys;
  try {
    keys = await keysFor(tokenKeyId(token));
  } catch (error) {
    return { code: 503, body: { error: error.message } };
  }
  const verdict = verifyRunToken(token, { keys, audience, requireMain: !preview, now });
  if (!verdict.ok) return { code: 403, body: { error: `Not accepted: ${verdict.reason}.` } };

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { code: 413, body: { error: 'Too large.' } };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { code: 400, body: { error: 'Not JSON.' } };
  }
  const { document, error } = acceptDocument(body);
  if (error) return { code: 400, body: { error } };

  const key = storeKey(space, document.videoId);
  const stored = await store.get(key, { type: 'json' }).catch(() => null);
  const merged = mergeWithEarlier(stored, document);
  await store.setJSON(key, { ...merged, receivedAt: new Date(now).toISOString() });
  return { code: 200, body: { ok: true, rows: merged.positions.length } };
}

export default async (request) => {
  if (request.method === 'GET') {
    const { code, body } = await readPositions({ request, store: positionsStore() });
    return Response.json(body, {
      status: code,
      headers: code === 200 ? {
        'Cache-Control': 'public, max-age=2',
        'Netlify-CDN-Cache-Control': 'public, durable, max-age=3',
        // Only ?v= tells two answers apart. Anything else tacked onto the
        // address gets the same cached answer and does not run the function.
        'Netlify-Vary': 'query=v',
      } : { 'Cache-Control': 'no-store' },
    });
  }
  if (request.method === 'POST') {
    const { code, body } = await writePositions({ request, store: positionsStore() });
    return Response.json(body, { status: code, headers: { 'Cache-Control': 'no-store' } });
  }
  return Response.json({ error: 'Method not allowed' }, { status: 405 });
};

export const config = { path: '/api/live-positions' };
