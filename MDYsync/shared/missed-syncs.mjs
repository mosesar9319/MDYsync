// Uploads whose words were never synced, and when to try them again.
//
// A caption job is started once, when an upload is linked. If that job fails
// there was nothing to start another: when YouTube refused the job's sign-in
// for a week in December 2026, every shiur of that week stayed without a
// highlight even after the sign-in was fixed. This decides, once an hour,
// which of the recent ones to send again. Pure functions only; the Netlify
// function that uses them is retry-missed-syncs.mjs.
//
// What has been tried is kept in results/missed-syncs.json:
//   { videos: { <videoId>: { lastAt, tries } } }
// tries is 0 for one that has only been noticed: its first job may still be
// running, so it is not sent again until FIRST_WAIT_MS has passed.

import { parseChannelTitle, plainRef, readingsForVideo } from './mdy-channel.mjs';
import { byVideoAlignmentPath } from './live-edit-swap.mjs';
import { CYCLE, CYCLE_LENGTH, CYCLE_START } from './daf-yomi.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const FIRST_WAIT_MS = 4 * HOUR;    // longer than a job may run
export const RETRY_WAIT_MS = 12 * HOUR;
export const MAX_TRIES = 12;
export const JOBS_PER_RUN = 3;
// The daf's own day decides what is recent: many links carry no upload date.
export const DAYS_BACK = 21;
export const DAYS_AHEAD = 10;

const COMBOS = {
  regularEn: { variant: 'regular', language: 'en' },
  regularHe: { variant: 'regular', language: 'he' },
  chazarahEn: { variant: 'chazarah', language: 'en' },
  chazarahHe: { variant: 'chazarah', language: 'he' },
};

// Days from `now` to the day this daf is learned in the present cycle
// (negative once it has passed), or null for a masechta not in the cycle.
export function daysUntilDaf(tractate, daf, now) {
  const masechta = CYCLE.find((item) => item.name === tractate);
  if (!masechta) return null;
  const today = Math.floor(now.getTime() / DAY);
  const cycleStart = CYCLE_START.day + Math.floor((today - CYCLE_START.day) / CYCLE_LENGTH) * CYCLE_LENGTH;
  return cycleStart + masechta.first + (daf - masechta.startDaf) - today;
}

// Recent linked uploads with no alignment of their own.
//   aligned  Set of file names in results/by-video/
// A livestream's recording is not one of them: the live poll looks after it.
export function unsyncedUploads({ catalog, aligned, lookup, now }) {
  const found = [];
  for (const [tractate, rows] of Object.entries(catalog?.tractates || {})) {
    for (const row of Array.isArray(rows) ? rows : []) {
      const days = daysUntilDaf(tractate, row.daf, now);
      if (days === null || days < -DAYS_BACK || days > DAYS_AHEAD) continue;
      for (const [key, combo] of Object.entries(COMBOS)) {
        const video = row[key];
        if (!video?.videoId || video.liveBroadcast) continue;
        if (aligned.has(byVideoAlignmentPath(video.videoId, combo).slice('by-video/'.length))) continue;
        // The refs come from the title, as they do when an upload is first
        // linked. A title that does not name this daf was linked by hand.
        const parsed = parseChannelTitle(video.label || '', lookup);
        if (!parsed || parsed.tractate !== tractate || parsed.daf !== row.daf
          || (parsed.variant || 'regular') !== combo.variant || (parsed.language || 'en') !== combo.language) continue;
        found.push({
          videoId: video.videoId, ...combo, refs: readingsForVideo(parsed, lookup).map((reading) => plainRef(reading)),
        });
      }
    }
  }
  return found;
}

// Which to send now, and the record to keep.
//
// If what was sent in the last hours all came to nothing, the job itself is
// probably broken (a sign-in that expired), so only one is sent, a different
// one each hour, until one gets through.
export function planRetries({ missing, record, now }) {
  const before = record?.videos || {};
  const at = now.toISOString();
  const age = (entry) => now.getTime() - Date.parse(entry.lastAt);
  const stillMissing = new Set(missing.map((video) => video.videoId));
  const sentLately = Object.entries(before)
    .filter(([, entry]) => entry.tries > 0 && age(entry) >= 2 * HOUR && age(entry) < RETRY_WAIT_MS);
  const failing = sentLately.length > 0 && sentLately.every(([id]) => stillMissing.has(id));

  // Synced ones stay until RETRY_WAIT_MS has passed, as the sign that jobs
  // are getting through; then they are dropped.
  const videos = {};
  for (const [id, entry] of Object.entries(before)) {
    if (stillMissing.has(id) || (entry.tries > 0 && age(entry) < RETRY_WAIT_MS)) videos[id] = entry;
  }
  for (const video of missing) {
    if (!videos[video.videoId]) videos[video.videoId] = { lastAt: at, tries: 0 };
  }
  const send = missing
    .filter(({ videoId }) => {
      const entry = videos[videoId];
      return entry.tries < MAX_TRIES && age(entry) >= (entry.tries ? RETRY_WAIT_MS : FIRST_WAIT_MS);
    })
    .sort((a, b) => videos[a.videoId].tries - videos[b.videoId].tries
      || videos[a.videoId].lastAt.localeCompare(videos[b.videoId].lastAt))
    .slice(0, failing ? 1 : JOBS_PER_RUN);
  for (const { videoId } of send) videos[videoId] = { lastAt: at, tries: videos[videoId].tries + 1 };
  return { send, failing, record: { videos }, changed: JSON.stringify(videos) !== JSON.stringify(before) };
}
