// Where the reading is on the daf while a shiur streams live.
//
// A GitHub Actions run (live-caption-job.yml, tools/caption-sync/
// live_caption_sync.py) follows the stream's captions as it airs and sends
// the list of places here. netlify/functions/live-positions.mjs keeps the
// list and hands it to the people watching. This file is what that function
// is made of, kept apart from Netlify so Node can test it
// (tests/functions/live-positions.test.mjs).
//
// Who may write. Nobody has a password for this. GitHub gives every Actions
// run a short-lived token it has signed, saying which repository, workflow
// and branch the run belongs to. The run sends that token; this checks
// GitHub's signature and that the run is this repository's live caption
// workflow. A token is asked for one address only (its "audience"), so one
// made for a pull request preview is no use against the site.

import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { OWNER, REPO, DEPLOY_PREVIEW_ORIGIN } from './dafsync-config.mjs';

export const SCHEMA = 'dafsync-live-positions-v1';
export const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
export const GITHUB_KEYS_URL = `${GITHUB_ISSUER}/.well-known/jwks`;
// GitHub's own number for this repository. A name can be taken over after a
// rename; the number cannot.
export const REPOSITORY_ID = '1307094098';
export const WORKFLOW = `${OWNER}/${REPO}/.github/workflows/live-caption-job.yml`;
export const API_PATH = '/api/live-positions';

export const MAX_BODY_BYTES = 400 * 1024;
export const MAX_ROWS = 8000;
const CLOCK_LEEWAY_SECONDS = 60;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const DAF = /^[A-Za-z .']{2,40} \d{1,3}[ab]$/;
const SEGMENT = /^[A-Za-z .']{2,40} \d{1,3}[ab]:\d{1,3}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export const isVideoId = (value) => typeof value === 'string' && VIDEO_ID.test(value);

// Which list a request is about. The site and each pull request preview keep
// their own, so a test run against a preview can never be shown on the site.
//   -> { space, audience, preview }
export function placeOf(requestUrl) {
  const { origin } = new URL(requestUrl);
  const preview = DEPLOY_PREVIEW_ORIGIN.test(origin);
  const number = preview ? /^https:\/\/deploy-preview-(\d+)--/.exec(origin)[1] : null;
  return { space: preview ? `preview-${number}` : 'site', audience: `${origin}${API_PATH}`, preview };
}

export const storeKey = (space, videoId) => `${space}/${videoId}`;

let storeOverride = null;
export const setStoreForTests = (store) => { storeOverride = store; };
// Strong consistency: a viewer's next request must see what the reader just sent.
export const positionsStore = () => storeOverride || getStore({ name: 'live-positions', consistency: 'strong' });

// When the site last received the reader's list for a stream (ISO time), or
// null when it never has. The live poll uses this to tell a reader that is
// running from one that has stopped.
export async function readerLastHeard(store, videoId) {
  if (!isVideoId(videoId)) return null;
  const document = await store.get(storeKey('site', videoId), { type: 'json' }).catch(() => null);
  return typeof document?.receivedAt === 'string' ? document.receivedAt : null;
}

// ---- the token -------------------------------------------------------------

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

// -> { ok: true, claims } or { ok: false, reason }.
//   keys         GitHub's public keys (the "keys" array of GITHUB_KEYS_URL)
//   audience     the one address this token must have been asked for
//   requireMain  the run must be the workflow as it is on main (the site);
//                a preview also takes a run from the branch being previewed
export function verifyRunToken(token, { keys, audience, requireMain, now = Date.now() }) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof token !== 'string' || token.length > 8192) return no('no token');
  const parts = token.split('.');
  if (parts.length !== 3) return no('not a token');
  let header;
  let claims;
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    return no('not a token');
  }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return no('unexpected signature type');
  const jwk = (keys || []).find((key) => key?.kid === header.kid && key.kty === 'RSA');
  if (!jwk) return no('unknown signing key');
  let signed = false;
  try {
    signed = verifySignature(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key: jwk, format: 'jwk' }),
      Buffer.from(parts[2], 'base64url'),
    );
  } catch {
    signed = false;
  }
  if (!signed) return no('bad signature');

  const seconds = now / 1000;
  if (claims.iss !== GITHUB_ISSUER) return no('not from GitHub Actions');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) return no('made for a different address');
  if (!Number.isFinite(claims.exp) || claims.exp < seconds - CLOCK_LEEWAY_SECONDS) return no('expired');
  if (Number.isFinite(claims.nbf) && claims.nbf > seconds + CLOCK_LEEWAY_SECONDS) return no('not valid yet');
  if (claims.repository !== `${OWNER}/${REPO}` || String(claims.repository_id) !== REPOSITORY_ID) {
    return no('a different repository');
  }
  const workflowRef = String(claims.workflow_ref || '');
  // workflow_ref is the workflow that was started; job_workflow_ref is the
  // file the job itself is written in. Both must be the live caption job.
  if (!workflowRef.startsWith(`${WORKFLOW}@`) || !String(claims.job_workflow_ref || '').startsWith(`${WORKFLOW}@`)) {
    return no('a different workflow');
  }
  if (requireMain && (claims.ref !== 'refs/heads/main' || workflowRef !== `${WORKFLOW}@refs/heads/main`)) {
    return no('not the workflow on main');
  }
  return { ok: true, claims };
}

// GitHub's keys change rarely. One fetch serves an hour of requests; a token
// signed with a key not in hand is the one reason to look again sooner.
const KEYS_FRESH_MS = 60 * 60 * 1000;
const KEYS_RETRY_MS = 60 * 1000;
let keyCache = { keys: null, at: 0 };
export const forgetKeysForTests = () => { keyCache = { keys: null, at: 0 }; };

export async function githubKeys({ fetchImpl = fetch, now = Date.now(), wanted = null } = {}) {
  const have = keyCache.keys;
  const age = now - keyCache.at;
  const missing = wanted && have && !have.some((key) => key.kid === wanted);
  if (have && age < KEYS_FRESH_MS && !(missing && age > KEYS_RETRY_MS)) return have;
  const response = await fetchImpl(GITHUB_KEYS_URL, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    if (have) return have;
    throw new Error(`GitHub's signing keys could not be read (${response.status}).`);
  }
  const body = await response.json();
  keyCache = { keys: Array.isArray(body?.keys) ? body.keys : [], at: now };
  return keyCache.keys;
}

export function tokenKeyId(token) {
  try {
    return decodePart(String(token).split('.')[0]).kid || null;
  } catch {
    return null;
  }
}

// ---- the list --------------------------------------------------------------

const isSecond = (value) => Number.isFinite(value) && value >= 0 && value <= 86400;
const secondOrNull = (value) => (value === null || value === undefined ? null : (isSecond(value) ? value : NaN));

// What the reader sent, checked field by field and rebuilt from the checked
// values only: this is stored and then served to every viewer.
//   -> { document } or { error }
export function acceptDocument(body) {
  const bad = (error) => ({ error });
  if (!body || typeof body !== 'object' || body.schema !== SCHEMA) return bad('Not a live positions list.');
  if (!isVideoId(body.videoId)) return bad('No video id.');
  if (body.status !== 'reading' && body.status !== 'ended') return bad('Unknown status.');
  if (!Array.isArray(body.refs) || !body.refs.length || body.refs.length > 8
      || !body.refs.every((ref) => typeof ref === 'string' && DAF.test(ref))) return bad('Bad refs.');
  if (![body.startedAt, body.updatedAt].every((time) => typeof time === 'string' && ISO_TIME.test(time))) {
    return bad('Bad times.');
  }
  const readFrom = secondOrNull(body.readFrom);
  const readTo = secondOrNull(body.readTo);
  if (Number.isNaN(readFrom) || Number.isNaN(readTo)) return bad('Bad read range.');
  const streamZero = body.streamZero === null || body.streamZero === undefined ? null : body.streamZero;
  if (streamZero !== null && !(Number.isFinite(streamZero) && streamZero > 0)) return bad('Bad stream start.');
  if (!Array.isArray(body.positions) || body.positions.length > MAX_ROWS) return bad('Bad positions.');
  const dapim = new Set(body.refs);
  const positions = [];
  let last = 0;
  for (const row of body.positions) {
    if (!Array.isArray(row) || !isSecond(row[0]) || row[0] < last) return bad('Bad position row.');
    last = row[0];
    if (row.length === 1) {
      positions.push([row[0]]);
      continue;
    }
    const [t, ref, w0, w1] = row;
    if (row.length !== 4 || typeof ref !== 'string' || !SEGMENT.test(ref) || !dapim.has(ref.slice(0, ref.lastIndexOf(':')))
        || !Number.isInteger(w0) || !Number.isInteger(w1) || w0 < 0 || w1 < w0 || w1 > 5000) {
      return bad('Bad position row.');
    }
    positions.push([t, ref, w0, w1]);
  }
  return {
    document: {
      schema: SCHEMA,
      videoId: body.videoId,
      refs: [...body.refs],
      status: body.status,
      startedAt: body.startedAt,
      updatedAt: body.updatedAt,
      readFrom,
      readTo,
      streamZero,
      positions,
    },
  };
}

// A reader that joins a stream another reader already followed for a while
// (the first one died, or was started again) sends only what it has seen
// itself. What the earlier one found before this one joined is kept in
// front of it, with the highlight taken off across the stretch nobody read.
export function mergeWithEarlier(stored, incoming) {
  if (!stored || stored.videoId !== incoming.videoId || !Array.isArray(stored.positions)
      || incoming.readFrom === null || stored.readFrom === null || stored.readFrom >= incoming.readFrom) {
    return incoming;
  }
  const earlier = stored.positions.filter((row) => row[0] < incoming.readFrom);
  if (!earlier.length) return { ...incoming, readFrom: stored.readFrom };
  const handover = stored.startedAt !== incoming.startedAt;
  const lastRow = earlier[earlier.length - 1];
  if (handover && lastRow.length > 1 && stored.readTo !== null && stored.readTo < incoming.readFrom) {
    earlier.push([Math.max(lastRow[0], stored.readTo)]);
  }
  return { ...incoming, readFrom: stored.readFrom, positions: [...earlier, ...incoming.positions].slice(-MAX_ROWS) };
}
