// Once an hour: sends the caption job again for recent uploads that still
// have no alignment. Which ones, and how often, is shared/missed-syncs.mjs.
// Runs only while autoSyncNewUploads is on, the same switch that starts the
// job for a new upload. Apart from youtube-channel-sync.mjs, whose hourly run
// already uses most of the 30 seconds a scheduled function gets.

import { loadLookup, readAutoSync } from '../../shared/live-publish.mjs';
import { planRetries, unsyncedUploads } from '../../shared/missed-syncs.mjs';

const API = 'https://api.github.com/repos/mosesar9319/MDYsync';
const RECORD_PATH = 'missed-syncs.json';

export async function retryMissedSyncs({ fetchImpl, token, now = new Date() }) {
  if (!await readAutoSync(fetchImpl)) return { sent: [], reason: 'autoSyncNewUploads is off' };
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
  const readJson = async (path) => {
    const response = await fetchImpl(`${API}/contents/${path}?ref=results`, { headers });
    if (response.status === 404) return { json: null, sha: null };
    if (!response.ok) throw new Error(`GitHub contents ${path} returned ${response.status}`);
    const file = await response.json();
    return { json: JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')), sha: file.sha };
  };
  const listAligned = async () => {
    const response = await fetchImpl(`${API}/git/trees/results:by-video`, { headers });
    if (!response.ok) throw new Error(`GitHub tree by-video returned ${response.status}`);
    const listing = await response.json();
    if (listing.truncated) throw new Error('GitHub cut the by-video listing short');
    return new Set((listing.tree || []).map((item) => item.path));
  };

  const [lookup, catalog, record, aligned] = await Promise.all([
    loadLookup(fetchImpl), readJson('catalog.json'), readJson(RECORD_PATH), listAligned(),
  ]);
  const missing = unsyncedUploads({ catalog: catalog.json, aligned, lookup, now });
  const plan = planRetries({ missing, record: record.json, now });

  // Written first: if it cannot be saved nothing is sent, so a job can never
  // be sent hour after hour without anyone counting.
  if (plan.changed) {
    const response = await fetchImpl(`${API}/contents/${RECORD_PATH}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        message: `Missed syncs: ${missing.length} waiting, ${plan.send.length} sent again`,
        content: Buffer.from(`${JSON.stringify(plan.record, null, 2)}\n`, 'utf8').toString('base64'),
        branch: 'results',
        ...(record.sha ? { sha: record.sha } : {}),
      }),
    });
    if (!response.ok) throw new Error(`GitHub write ${RECORD_PATH} returned ${response.status}`);
  }

  const sent = [];
  const problems = [];
  for (const video of plan.send) {
    const response = await fetchImpl(`${API}/dispatches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event_type: 'run-ocr-job',
        client_payload: {
          driveUrl: null,
          youtubeUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
          refs: video.refs,
          jobId: crypto.randomUUID().replace(/-/g, ''),
          variant: video.variant,
          language: video.language,
        },
      }),
    });
    if (response.ok) sent.push(video.videoId);
    else problems.push({ videoId: video.videoId, status: response.status });
  }
  return { waiting: missing.length, failing: plan.failing, sent, problems };
}

export default async () => {
  const token = Netlify.env.get('GITHUB_DISPATCH_TOKEN');
  if (!token) return Response.json({ error: 'GITHUB_DISPATCH_TOKEN is not set.' }, { status: 503 });
  try {
    return Response.json(await retryMissedSyncs({ fetchImpl: fetch, token }));
  } catch (error) {
    console.error(error);
    return Response.json({ error: error.message }, { status: 502 });
  }
};

export const config = {
  schedule: '41 * * * *',
};
