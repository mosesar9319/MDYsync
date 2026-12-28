// POST /api/save-manual-syncs
//   { name, jobId, base, placements: [{ ref, w0, w1, start, end, text, was? }] }
// Publishes what an admin synced by hand on the sync dashboard (studio/sync/).
//
// `placements` is everything synced by hand on that shiur, not only what is new,
// so taking one away is sending the list without it. `jobId` and `base` say what
// the dashboard had open: the sync, and the list saved before (its savedAt, or
// null). If either has changed since, nothing is written and the answer is 409.
//
// Written to the results branch in one commit:
//   manual-syncs/<name>.json   the list; the sync workflows read it, so that it
//                              outlives the shiur being synced again
//                              (tools/apply-manual-syncs.mjs)
//   manual-plain/<name>.json   the sync as its engine made it, kept so that
//                              everything done by hand can be taken away again
//   by-video/<name>.json       that sync with the list put in, which viewers get
//   by-ref/<daf>.json          the same, where that daf plays this shiur
//
// Admins only. The page hides itself from everyone else, but it is this function
// that decides: it asks Supabase whose the token is, and reads that account's own
// is_admin with that same token.

import { ALLOWED_ORIGINS, OWNER, REPO } from '../../shared/dafsync-config.mjs';
import { MANUAL_SCHEMA, SYNC_NAME, applyPlacements, dafCopies, pathsOf, placementProblem, sameSync } from '../../sync-report.mjs';

// Both are public: auth.js sends them to every browser.
const SUPABASE_URL = 'https://cyexvsymuivvvhvpeber.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_EMHmjaU6PAGdmhiyA2b6dg_HNUgyW1J';
const MAX_PLACEMENTS = 3000;
const PUSH_ATTEMPTS = 4;

const refuse = (status, error, extra = {}) => Response.json({ error, ...extra }, { status, headers: { 'Cache-Control': 'no-store' } });

export async function adminOf(token, fetchImpl = fetch) {
  if (!token) return null;
  const headers = { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}` };
  const who = await fetchImpl(`${SUPABASE_URL}/auth/v1/user`, { headers });
  if (!who.ok) return null;
  const user = await who.json().catch(() => null);
  if (!user?.id) return null;
  const answer = await fetchImpl(`${SUPABASE_URL}/rest/v1/profiles?select=is_admin&id=eq.${encodeURIComponent(user.id)}`, { headers });
  if (!answer.ok) return null;
  const rows = await answer.json().catch(() => null);
  return rows?.[0]?.is_admin === true ? user : null;
}

function repository(token) {
  const call = async (path, { method = 'GET', body, raw = false } = {}) => fetch(`https://api.github.com/repos/${OWNER}/${REPO}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = async (path, options) => {
    const response = await call(path, options);
    if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  };
  return {
    call,
    json,
    // A file as it is in one commit, or null when that commit has none.
    async file(path, commit) {
      const response = await call(`contents/${path}?ref=${commit}`, { raw: true });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${path}`);
      return JSON.parse(await response.text());
    },
  };
}

const written = (document) => `${JSON.stringify(document, null, 2)}\n`;

async function publish(repo, { name, jobId, base, placements }) {
  const paths = pathsOf(name);
  const head = (await repo.json('git/ref/heads/results')).object.sha;
  const [published, saved, kept] = await Promise.all([paths.video, paths.manual, paths.plain].map((path) => repo.file(path, head)));
  if (!published) return refuse(404, 'That shiur has no published sync.');
  if ((published.jobId ?? null) !== (jobId ?? null)) return refuse(409, 'This shiur was synced again since you opened it. Reload it and look over your changes.');
  if ((saved?.savedAt ?? null) !== (base ?? null)) return refuse(409, 'This shiur was changed by hand somewhere else since you opened it. Reload it and look over your changes.');

  const plain = published.manualSync ? kept : published;
  if (!plain) return refuse(500, 'The sync from before the first change by hand was not kept, so this cannot be published.');
  const wrong = placements.map((placement) => ({ placement, why: placementProblem(plain, placement) })).filter((entry) => entry.why);
  if (wrong.length) return refuse(400, `${wrong[0].placement?.ref || 'A change'}: ${wrong[0].why}`, { refused: wrong });

  const savedAt = new Date().toISOString();
  const { alignment } = applyPlacements(plain, placements, savedAt);
  const copies = await Promise.all(dafCopies(name, published).map(async (path) => ({ path, there: await repo.file(path, head) })));
  const list = {
    schema: MANUAL_SCHEMA, name, videoId: plain.videoId, savedAt,
    placements: placements.map(({ ref, w0, w1, start, end, text, was }) => ({ ref, w0, w1, start, end, text, ...(Number.isFinite(was) ? { was } : {}) })),
  };
  const files = [
    [paths.manual, list],
    [paths.plain, plain],
    [paths.video, alignment],
    ...copies.filter(({ there }) => sameSync(there, published)).map(({ path }) => [path, alignment]),
  ];
  const tree = await repo.json('git/trees', {
    method: 'POST',
    body: {
      base_tree: (await repo.json(`git/commits/${head}`)).tree.sha,
      tree: files.map(([path, document]) => ({ path, mode: '100644', type: 'blob', content: written(document) })),
    },
  });
  const count = placements.length;
  const commit = await repo.json('git/commits', {
    method: 'POST',
    body: { message: `Synced by hand: ${name} (${count} ${count === 1 ? 'phrase' : 'phrases'})`, tree: tree.sha, parents: [head] },
  });
  const moved = await repo.call('git/refs/heads/results', { method: 'PATCH', body: { sha: commit.sha, force: false } });
  if (moved.status === 422 || moved.status === 409) return null; // a sync job got in first: once more, from its commit
  if (!moved.ok) throw new Error(`GitHub returned ${moved.status} for the results branch`);
  return Response.json({ ok: true, savedAt, files: files.map(([path]) => path) }, { headers: { 'Cache-Control': 'no-store' } });
}

export default async (request) => {
  if (request.method !== 'POST') return refuse(405, 'Method not allowed');
  if (!ALLOWED_ORIGINS.has(request.headers.get('Origin') || '')) {
    return refuse(403, 'Changes can be published from dafsync.com only, not from a preview of the site.');
  }
  const token = Netlify.env.get('GITHUB_DISPATCH_TOKEN');
  if (!token) return refuse(503, 'Publishing is not configured on the server.');

  let body;
  try { body = await request.json(); } catch { return refuse(400, 'Invalid JSON body.'); }
  const { name, placements } = body || {};
  if (typeof name !== 'string' || !SYNC_NAME.test(name)) return refuse(400, 'Not the name of a sync.');
  if (!Array.isArray(placements) || placements.length > MAX_PLACEMENTS) return refuse(400, 'placements must be a list.');

  try {
    const bearer = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') || '')?.[1];
    if (!await adminOf(bearer)) return refuse(403, 'Only an admin can publish changes. Sign in again and try once more.');
    const repo = repository(token);
    for (let attempt = 0; attempt < PUSH_ATTEMPTS; attempt += 1) {
      const answer = await publish(repo, body);
      if (answer) return answer;
    }
    return refuse(503, 'Other syncs are being published right now. Nothing was changed; try again in a minute.');
  } catch (error) {
    return refuse(502, `Could not publish: ${error.message}`);
  }
};

export const config = { path: '/api/save-manual-syncs' };
