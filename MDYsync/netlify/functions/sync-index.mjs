// GET /api/sync-index
//   { shiurim: [{ name, refs, manual }] }
// Every shiur with a published sync, for the studio's sync dashboard
// (studio/sync/). `name` is its file under by-video/ on the results branch,
// `refs` the amudim it is the published sync of, `manual` whether words of it
// were synced by hand.
//
// GET /api/sync-index?history=<name>
//   { changes: [{ at, message }] }
// When that shiur's sync was published or changed, newest first.
//
// Both are read from GitHub's own listing, without opening a single sync (there
// are hundreds, a few hundred KB each): publish_alignment.py writes the same
// bytes to by-video/<name>.json and to by-ref/<daf>.json, so the two have the
// same blob id exactly when the daf plays that sync.

import { OWNER, REPO } from '../../shared/dafsync-config.mjs';
import { SYNC_NAME, pathsOf } from '../../sync-report.mjs';

const stem = (path) => path.slice(path.lastIndexOf('/') + 1, -'.json'.length);

export function shiurimIn(entries) {
  const files = (folder) => entries.filter((entry) => entry.type === 'blob' && entry.path.startsWith(folder) && entry.path.endsWith('.json'));
  const byBlob = new Map();
  for (const entry of files('by-ref/')) {
    if (!byBlob.has(entry.sha)) byBlob.set(entry.sha, []);
    byBlob.get(entry.sha).push(stem(entry.path));
  }
  const manual = new Set(files('manual-syncs/').map((entry) => stem(entry.path)));
  return files('by-video/').map((entry) => {
    const name = stem(entry.path);
    const prefix = name.slice(0, -11); // the rest is the recording's id
    const refs = (byBlob.get(entry.sha) || []).filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length).replace(/-/g, ' ')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    return { name, refs, manual: manual.has(name) };
  });
}

export default async (request) => {
  const token = Netlify.env.get('GITHUB_DISPATCH_TOKEN');
  if (!token) return Response.json({ error: 'Server lookup is not configured yet.' }, { status: 503 });
  const github = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return response.json();
  };

  const history = new URL(request.url).searchParams.get('history');
  if (history !== null && !SYNC_NAME.test(history)) return Response.json({ error: 'Not the name of a sync.' }, { status: 400 });
  try {
    if (history !== null) {
      const commits = await github(`commits?sha=results&per_page=15&path=${encodeURIComponent(pathsOf(history).video)}`);
      return Response.json({ changes: commits.map(({ commit }) => ({ at: commit.committer.date, message: commit.message.split('\n')[0] })) },
        { headers: { 'Cache-Control': 'public, max-age=15, s-maxage=30' } });
    }
    const tree = await github('git/trees/results?recursive=1');
    return Response.json({ shiurim: shiurimIn(tree.tree || []) },
      { headers: { 'Cache-Control': 'public, max-age=30, s-maxage=60' } });
  } catch (error) {
    return Response.json({ error: `Could not read the list of syncs: ${error.message}` }, { status: 502 });
  }
};

export const config = { path: '/api/sync-index' };
