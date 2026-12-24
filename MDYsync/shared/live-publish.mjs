// Turns verified livestreams into video-links and a catalog row.
// Writes only the daf the title names (not the previous daf's tail).
// Never dispatches OCR. Never overwrites a link that is not itself a
// livestream. An edited upload the hourly Videos-tab sync has seen but not
// yet swapped in is swapped in from here (swapPendingEdits).

import {
  buildTalmudLookup,
  parseChannelTitle,
  amudimForDaf,
  readingsForVideo,
  refKeyFor,
  refDisplay,
  plainRef,
} from './mdy-channel.mjs';
import { MDY_CHANNEL_ID } from './youtube-broadcast.mjs';
import {
  describeLiveVideo,
  feedEntryIsRecent,
  isWithinLookback,
  selectRecording,
  shouldDispatchLiveAlignment,
  shouldDispatchLiveCaptions,
  advanceLengthCheck,
  videosListUrl,
  parseFeedEntries,
  liveTabFeed,
  linkedLiveEntries,
  newestUploadsUrl,
  uploadEntries,
  WEBSUB_HUB,
  WEBSUB_TOPIC,
  leaseRenewalDue,
} from './live-broadcast.mjs';
import {
  byVideoAlignmentPath,
  editedLinkFrom,
  editMayReplaceLive,
  pendingSince,
  unavailableVideoIds,
  videoIsPrivate,
} from './live-edit-swap.mjs';

const OWNER = 'mosesar9319';
const REPO = 'MDYsync';
const TALMUD_INDEX_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/MDYsync/talmud_index.json`;
const SETTINGS_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/results/settings.json`;

function comboKeyFor(language) {
  return language === 'he' ? 'regularHe' : 'regularEn';
}

export function primaryReadings(parsed, lookup) {
  if (!parsed || parsed.variant !== 'regular') return [];
  const entry = lookup.byName.get(parsed.tractate.toLowerCase());
  if (!entry) return [];
  return amudimForDaf(entry, parsed.daf).map((amud) => ({
    tractate: parsed.tractate,
    daf: parsed.daf,
    amud,
    variant: 'regular',
    language: parsed.language,
  }));
}

export function liveVideoSource(video, readings) {
  return {
    type: 'youtube',
    url: `https://www.youtube.com/watch?v=${video.videoId}`,
    videoId: video.videoId,
    label: String(video.title || video.label || '').slice(0, 100),
    coveredRefs: readings.map((reading) => plainRef(reading)),
    source: 'live-auto',
    liveBroadcast: true,
    liveStatus: video.liveStatus,
    durationSeconds: Number(video.durationSeconds) || null,
    // Phase 2 reads these when it decides the processed file has settled.
    actualStartTime: video.actualStartTime || null,
    actualEndTime: video.actualEndTime || null,
    locked: false,
  };
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
}

async function readJsonFile(fetchImpl, token, path) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=results`,
    { headers: githubHeaders(token) }
  );
  if (response.status === 404) return { file: null, sha: null };
  if (!response.ok) throw new Error(`GitHub contents ${path} returned ${response.status}`);
  const body = await response.json();
  const json = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
  return { file: json, sha: body.sha };
}

async function writeJsonFile(fetchImpl, token, path, json, message, sha) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`,
    {
      method: 'PUT',
      headers: githubHeaders(token),
      body: JSON.stringify({
        message,
        content: Buffer.from(JSON.stringify(json, null, 2) + '\n', 'utf8').toString('base64'),
        branch: 'results',
        ...(sha ? { sha } : {}),
      }),
    }
  );
  if (!response.ok) throw new Error(`GitHub write ${path} returned ${response.status}`);
}

function groupKey(parsed) {
  return `${parsed.language}:${parsed.tractate}:${parsed.daf}`;
}

export function planGroups(described, lookup) {
  const groups = new Map();
  for (const video of described) {
    if (!video || video.liveStatus === 'upcoming') continue;
    if (video.channelId && video.channelId !== MDY_CHANNEL_ID) continue;
    const parsed = parseChannelTitle(video.title, lookup);
    // Chazarah is not streamed. A title that is not the main shiur is ignored.
    if (!parsed || parsed.variant !== 'regular') continue;
    const readings = primaryReadings(parsed, lookup);
    if (!readings.length) continue;
    const key = groupKey(parsed);
    if (!groups.has(key)) groups.set(key, { parsed, readings, videos: [] });
    groups.get(key).videos.push(video);
  }
  return [...groups.values()];
}

async function applyCatalog(fetchImpl, token, reading, video, label) {
  const path = 'catalog.json';
  const { file, sha } = await readJsonFile(fetchImpl, token, path);
  const catalog = file && typeof file === 'object' ? file : { tractates: {} };
  if (!catalog.tractates) catalog.tractates = {};
  const rows = catalog.tractates[reading.tractate] || (catalog.tractates[reading.tractate] = []);
  let row = rows.find((item) => item.daf === reading.daf);
  if (!row) {
    row = { daf: reading.daf };
    rows.push(row);
    rows.sort((a, b) => a.daf - b.daf);
  }
  const combo = comboKeyFor(reading.language);
  const existing = row[combo];
  if (existing?.videoId && !existing.liveBroadcast) return 'catalog kept the edited upload';
  row[combo] = {
    videoId: video.videoId,
    label: label.slice(0, 100),
    amud: reading.amud,
    liveBroadcast: true,
    liveStatus: video.liveStatus,
    ...(Number(video.durationSeconds) ? { durationSeconds: Number(video.durationSeconds) } : {}),
  };
  catalog.generatedAt = new Date().toISOString();
  await writeJsonFile(fetchImpl, token, path, catalog, `Update video catalog for live ${video.videoId}`, sha);
  return 'catalog updated';
}

// The edited upload's catalog row. liveBroadcast is omitted on purpose:
// once this is written, a later live id must not be what the home page offers.
async function applyEditedCatalog(fetchImpl, token, reading, { videoId, label, published }) {
  const path = 'catalog.json';
  const { file, sha } = await readJsonFile(fetchImpl, token, path);
  const catalog = file && typeof file === 'object' ? file : { tractates: {} };
  if (!catalog.tractates) catalog.tractates = {};
  const rows = catalog.tractates[reading.tractate] || (catalog.tractates[reading.tractate] = []);
  let row = rows.find((item) => item.daf === reading.daf);
  if (!row) {
    row = { daf: reading.daf };
    rows.push(row);
    rows.sort((a, b) => a.daf - b.daf);
  }
  row[comboKeyFor(reading.language)] = {
    videoId,
    label: String(label || '').slice(0, 100),
    amud: reading.amud,
    ...(published ? { published } : {}),
  };
  catalog.generatedAt = new Date().toISOString();
  await writeJsonFile(fetchImpl, token, path, catalog, `Swap catalog to edited ${videoId}`, sha);
}

function byVideoPath(language, videoId) {
  return byVideoAlignmentPath(videoId, { language, variant: 'regular' });
}

async function existsOnResults(fetchImpl, token, path) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=results`,
    { headers: githubHeaders(token) }
  );
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`GitHub contents ${path} returned ${response.status}`);
  return true;
}

// May the edit remembered on this live link take its place now?
async function pendingEditMayReplace(fetchImpl, token, link, language, now) {
  const aligned = await existsOnResults(fetchImpl, token, byVideoPath(language, link.pendingEdit.videoId));
  const liveAligned = !aligned && await existsOnResults(fetchImpl, token, byVideoPath(language, link.videoId));
  return editMayReplaceLive({ link, aligned, liveAligned, waitingSince: pendingSince(link.pendingEdit), now });
}

// Points a daf's links and its catalog row at the edited upload. Links that
// are not a livestream (any more) are left as they are.
async function writeSwap(fetchImpl, token, { anchor, items, source }) {
  for (const item of items) {
    if (item.file?.videoId && !item.file.liveBroadcast) continue;
    await writeJsonFile(
      fetchImpl, token, item.path, source,
      `Swap ${refDisplay(item.reading)} to edited ${source.videoId}`,
      item.sha,
    );
  }
  await applyEditedCatalog(fetchImpl, token, anchor, source);
}

// Every daf the catalog still shows as a livestream, however old: once its
// edit is known and may take over, swap it in. Not limited to what is in a
// YouTube feed. The hourly sync only sees the newest 15 uploads and the
// recordings below only the last day and a half, so a daf that was still
// waiting when it left both used to stay on its live recording for good.
export async function swapPendingEdits(entries, { fetchImpl, token, lookup, now = new Date() }) {
  const swapped = [];
  const problems = [];
  if (!token) return { swapped, problems };
  for (const entry of entries) {
    const parsed = parseChannelTitle(entry.title, lookup);
    const readings = primaryReadings(parsed, lookup);
    const anchor = readings.find((reading) => reading.amud === 'a') || readings[0];
    if (!anchor) continue;
    try {
      const path = (reading) => `video-links/${refKeyFor(reading)}.json`;
      const first = { reading: anchor, path: path(anchor), ...await readJsonFile(fetchImpl, token, path(anchor)) };
      const link = first.file;
      let source;
      if (link?.videoId && !link.liveBroadcast) {
        // The link has moved on but the catalog has not: an earlier swap
        // stopped half way. Finish it.
        source = link;
      } else {
        if (!link?.pendingEdit?.videoId || link.locked) continue;
        if (!await pendingEditMayReplace(fetchImpl, token, link, anchor.language, now)) continue;
        source = editedLinkFrom(link);
      }
      const items = [first];
      for (const reading of readings) {
        if (reading === anchor) continue;
        items.push({ reading, path: path(reading), ...await readJsonFile(fetchImpl, token, path(reading)) });
      }
      await writeSwap(fetchImpl, token, { anchor, items, source });
      swapped.push({ ref: refDisplay(anchor), videoId: entry.videoId, editId: source.videoId });
    } catch (error) {
      problems.push({ ref: refDisplay(anchor), videoId: entry.videoId, reason: error.message });
    }
  }
  return { swapped, problems };
}

async function dispatchLiveOcr(fetchImpl, token, { video, refs, expectedDurationSeconds }) {
  const jobId = crypto.randomUUID().replace(/-/g, '');
  const response = await fetchImpl(
    `https://api.github.com/repos/${OWNER}/${REPO}/dispatches`,
    {
      method: 'POST',
      headers: githubHeaders(token),
      body: JSON.stringify({
        event_type: 'run-ocr-job',
        client_payload: {
          driveUrl: null,
          youtubeUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
          refs,
          jobId,
          variant: 'regular',
          language: video.language,
          liveRecording: true,
          expectedDurationSeconds,
        },
      }),
    }
  );
  if (!(response.ok || response.status === 204)) {
    throw new Error(`alignment dispatch returned ${response.status}`);
  }
  return jobId;
}

// Starts the reader that follows a stream's captions while it is on the air
// (.github/workflows/live-caption-job.yml). It publishes nothing to the
// results branch; what it finds goes to /api/live-positions.
async function dispatchLiveCaptions(fetchImpl, token, { videoId, refs }) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${OWNER}/${REPO}/dispatches`,
    {
      method: 'POST',
      headers: githubHeaders(token),
      body: JSON.stringify({ event_type: 'run-live-caption-job', client_payload: { videoId, refs } }),
    }
  );
  if (!(response.ok || response.status === 204)) {
    throw new Error(`live caption dispatch returned ${response.status}`);
  }
}

// liveReaderHeardAt: async (videoId) => when the site last received that
// stream's live positions (ISO time or null). Left out where that cannot be
// looked up; a reader is then started once per stream and never again.
export async function publishGroups({ groups, fetchImpl, token, lookup, autoSync = false, now = new Date(), liveReaderHeardAt = null }) {
  const published = [];
  const skipped = [];
  const dispatched = [];
  for (const group of groups) {
    const amudA = group.readings.find((reading) => reading.amud === 'a') || group.readings[0];
    let reads;
    try {
      reads = [];
      for (const reading of group.readings) {
        const path = `video-links/${refKeyFor(reading)}.json`;
        const current = await readJsonFile(fetchImpl, token, path);
        reads.push({ reading, path, ...current });
      }
    } catch (error) {
      skipped.push({ videoId: group.videos[0]?.videoId, reason: error.message });
      continue;
    }
    if (reads.some((item) => item.file?.videoId && !item.file.liveBroadcast)) {
      skipped.push({ ref: refDisplay(amudA), videoId: group.videos.map((video) => video.videoId).join(','), reason: 'edited upload stays' });
      continue;
    }
    const anchor = reads.find((item) => item.reading.amud === 'a') || reads[0];
    const decision = selectRecording(anchor.file, group.videos);
    // 'keep' with a video still needs the length check: the id did not
    // change, and the second stable reading is what starts alignment.
    if (!decision.video) {
      skipped.push({
        ref: refDisplay(amudA),
        videoId: group.videos.map((video) => video.videoId).join(','),
        reason: decision.reason,
      });
      continue;
    }
    const chosen = decision.video;
    if (anchor.file?.pendingEdit?.videoId) {
      const editId = anchor.file.pendingEdit.videoId;
      let ready = false;
      try {
        ready = await pendingEditMayReplace(fetchImpl, token, anchor.file, amudA.language, now);
      } catch (error) {
        skipped.push({ ref: refDisplay(amudA), videoId: editId, reason: error.message });
        continue;
      }
      if (ready) {
        const source = editedLinkFrom(anchor.file);
        try {
          await writeSwap(fetchImpl, token, { anchor: anchor.reading, items: reads, source });
          for (const item of reads) published.push({ ref: refDisplay(item.reading), videoId: editId, action: 'swap' });
        } catch (error) {
          skipped.push({ ref: refDisplay(amudA), videoId: editId, reason: error.message });
        }
        continue;
      }
    }
    const same = anchor.file?.videoId === chosen.videoId;
    const priorCheck = same ? anchor.file?.lengthCheck : null;
    let lengthCheck = priorCheck || null;
    let stable = false;
    if (chosen.liveStatus === 'finished' && Number(chosen.durationSeconds) > 0) {
      const advanced = advanceLengthCheck(priorCheck, chosen.durationSeconds, now);
      lengthCheck = advanced.lengthCheck;
      stable = advanced.stable;
    }
    let outcome = same ? anchor.file?.alignmentOutcome || null : null;
    let alreadyAligned = false;
    let dispatchedAt = same ? anchor.file?.alignmentDispatchedAt || null : null;
    if (chosen.liveStatus === 'finished') {
      try {
        if (!outcome && await existsOnResults(fetchImpl, token, `live-outcomes/${chosen.videoId}.json`)) {
          outcome = 'recorded';
        }
        alreadyAligned = await existsOnResults(fetchImpl, token, byVideoPath(amudA.language, chosen.videoId));
      } catch (error) {
        skipped.push({ ref: refDisplay(amudA), videoId: chosen.videoId, reason: error.message });
        continue;
      }
    }
    const dispatch = shouldDispatchLiveAlignment({
      autoSync,
      liveStatus: chosen.liveStatus,
      actualEndTime: chosen.actualEndTime,
      lengthStable: stable,
      isKept: true,
      alreadyAligned,
      outcome,
      dispatchedAt,
    }, now);
    if (dispatch) dispatchedAt = now.toISOString();
    // On the air: a reader follows the captions as they go out.
    const priorCaptionsAt = same ? anchor.file?.liveCaptionsDispatchedAt || null : null;
    let captionsAt = priorCaptionsAt;
    let startReader = false;
    if (chosen.liveStatus === 'live') {
      let readerHeardAt;
      if (priorCaptionsAt && liveReaderHeardAt) {
        try { readerHeardAt = await liveReaderHeardAt(chosen.videoId); } catch { readerHeardAt = undefined; }
      }
      startReader = shouldDispatchLiveCaptions({
        autoSync, liveStatus: chosen.liveStatus, isKept: true, dispatchedAt: priorCaptionsAt, readerHeardAt,
      }, now);
      if (startReader) captionsAt = now.toISOString();
    }
    const source = {
      ...liveVideoSource(chosen, group.readings),
      ...(captionsAt ? { liveCaptionsDispatchedAt: captionsAt } : {}),
      ...(lengthCheck ? { lengthCheck } : {}),
      ...(dispatchedAt ? { alignmentDispatchedAt: dispatchedAt } : {}),
      ...(outcome ? { alignmentOutcome: outcome } : {}),
      // The edit the hourly sync is waiting on belongs to the daf, not to this
      // recording: rewriting the link must not forget it.
      ...(anchor.file?.pendingEdit ? { pendingEdit: anchor.file.pendingEdit } : {}),
    };
    const trackingChanged = JSON.stringify(lengthCheck || null) !== JSON.stringify(priorCheck || null)
      || (dispatch && dispatchedAt !== anchor.file?.alignmentDispatchedAt)
      || startReader;
    if (decision.action === 'keep' && !trackingChanged) {
      skipped.push({
        ref: refDisplay(amudA),
        videoId: chosen.videoId,
        reason: decision.reason,
      });
      continue;
    }
    const message = decision.action === 'replace'
      ? `Link live ${refDisplay(amudA)} to ${chosen.videoId}`
      : `Update live ${refDisplay(amudA)} (${chosen.videoId})`;
    try {
      for (const item of reads) {
        await writeJsonFile(fetchImpl, token, item.path, source, message, item.sha);
        published.push({ ref: refDisplay(item.reading), videoId: chosen.videoId, action: decision.action });
      }
      await applyCatalog(fetchImpl, token, anchor.reading, chosen, source.label);
      if (dispatch) {
        const refs = readingsForVideo(group.parsed, lookup).map((reading) => plainRef(reading));
        const jobId = await dispatchLiveOcr(fetchImpl, token, {
          video: { videoId: chosen.videoId, language: amudA.language },
          refs,
          expectedDurationSeconds: Number(lengthCheck.seconds),
        });
        dispatched.push({ videoId: chosen.videoId, jobId });
      }
    } catch (error) {
      skipped.push({ ref: refDisplay(amudA), videoId: chosen.videoId, reason: error.message });
      continue;
    }
    if (startReader) {
      // After the link is written, and on its own: a reader that could not
      // be started must not undo the link. The next poll tries again once
      // the retry time has passed.
      try {
        const refs = readingsForVideo(group.parsed, lookup).map((reading) => plainRef(reading));
        await dispatchLiveCaptions(fetchImpl, token, { videoId: chosen.videoId, refs });
        dispatched.push({ videoId: chosen.videoId, liveCaptions: true });
      } catch (error) {
        skipped.push({ ref: refDisplay(amudA), videoId: chosen.videoId, reason: error.message });
      }
    }
  }
  return { published, skipped, dispatched };
}

export async function loadLookup(fetchImpl) {
  const response = await fetchImpl(TALMUD_INDEX_URL);
  if (!response.ok) throw new Error(`talmud_index.json returned ${response.status}`);
  return buildTalmudLookup(await response.json());
}

export async function verifyVideoIds(ids, { fetchImpl, apiKey }) {
  if (!apiKey) return { videos: [], unavailableIds: [], error: 'YOUTUBE_API_KEY is not set' };
  if (!ids.length) return { videos: [], unavailableIds: [], error: null };
  const videos = [];
  const unavailableIds = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const response = await fetchImpl(videosListUrl(chunk, apiKey));
    if (!response.ok) return { videos, unavailableIds, error: `YouTube Data API returned ${response.status}` };
    const body = await response.json();
    const items = body.items || [];
    unavailableIds.push(...unavailableVideoIds(chunk, items));
    for (const item of items) {
      if (videoIsPrivate(item)) continue;
      const described = describeLiveVideo(item);
      if (described) videos.push(described);
    }
  }
  return { videos, unavailableIds, error: null };
}

export async function ingestDescribed(videos, { fetchImpl, token, lookup, autoSync = false, now = new Date(), liveReaderHeardAt = null }) {
  const recent = videos.filter((video) => video.liveStatus === 'live' || isWithinLookback(video.publishedAt, now));
  const groups = planGroups(recent, lookup);
  if (!token) return { published: [], skipped: [{ reason: 'GitHub token is not set' }], dispatched: [] };
  return publishGroups({ groups, fetchImpl, token, lookup, autoSync, now, liveReaderHeardAt });
}

// A live id YouTube no longer returns (Mercaz makes the recording private
// once the edit is up). If the edit is known, swap to it, aligned or not.
// Otherwise mark the link unavailable so the player does not embed a dead
// video, and do not create a new link for this id.
async function noteUnavailableLives(ids, entries, { fetchImpl, token, lookup }) {
  const noted = [];
  if (!token || !ids?.length) return noted;
  const byId = new Map(entries.map((entry) => [entry.videoId, entry]));
  for (const videoId of ids) {
    const entry = byId.get(videoId);
    const parsed = entry ? parseChannelTitle(entry.title, lookup) : null;
    if (!parsed || parsed.variant !== 'regular') continue;
    const readings = primaryReadings(parsed, lookup);
    const anchor = readings.find((reading) => reading.amud === 'a') || readings[0];
    if (!anchor) continue;
    let current;
    try {
      current = await readJsonFile(fetchImpl, token, `video-links/${refKeyFor(anchor)}.json`);
    } catch {
      continue;
    }
    const link = current.file;
    if (!link?.liveBroadcast || link.videoId !== videoId) continue;
    if (link.pendingEdit?.videoId) {
      const source = editedLinkFrom(link);
      const items = [];
      for (const reading of readings) {
        const path = `video-links/${refKeyFor(reading)}.json`;
        items.push({ reading, path, ...(reading === anchor ? current : await readJsonFile(fetchImpl, token, path)) });
      }
      await writeSwap(fetchImpl, token, { anchor, items, source });
      noted.push({ videoId, action: 'swap', editId: source.videoId });
      continue;
    }
    if (link.liveUnavailable) continue;
    for (const reading of readings) {
      const path = `video-links/${refKeyFor(reading)}.json`;
      const file = reading === anchor ? current : await readJsonFile(fetchImpl, token, path);
      if (!file.file || file.file.videoId !== videoId) continue;
      await writeJsonFile(
        fetchImpl, token, path,
        { ...file.file, liveUnavailable: true },
        `Mark live ${refDisplay(reading)} unavailable`,
        file.sha,
      );
    }
    noted.push({ videoId, action: 'unavailable' });
  }
  return noted;
}

export async function readAutoSync(fetchImpl) {
  try {
    const response = await fetchImpl(`${SETTINGS_URL}?t=${Date.now()}`);
    if (!response.ok) return false;
    return Boolean((await response.json()).autoSyncNewUploads);
  } catch {
    return false;
  }
}

// The public playlist RSS answers 200, then 404, then 500, with no
// pattern (the same flakiness trigger-ocr-job.mjs already retries).
async function fetchFeed(fetchImpl) {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await fetchImpl(liveTabFeed(), {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/atom+xml' },
    });
    if (last.ok) return last;
  }
  return last;
}

// The same channel by a road that does not go down with the RSS. On
// 22 December 2026 the feed failed for a whole shiur, and the stream was only
// linked after it was over. Never throws: without it the feed still serves.
async function fetchNewestUploads(fetchImpl, apiKey) {
  if (!apiKey) return { entries: [], error: null };
  try {
    const response = await fetchImpl(newestUploadsUrl(apiKey));
    if (!response.ok) return { entries: [], error: `YouTube uploads list returned ${response.status}` };
    return { entries: uploadEntries(await response.json()), error: null };
  } catch (error) {
    return { entries: [], error: `YouTube uploads list: ${error.message}` };
  }
}

export async function pollLive({ fetchImpl, token, apiKey, callback, verifyToken = '', now = new Date(), liveReaderHeardAt = null }) {
  let linked = [];
  if (token) {
    try {
      const catalog = await readJsonFile(fetchImpl, token, 'catalog.json');
      linked = linkedLiveEntries(catalog.file);
    } catch {
      linked = [];
    }
  }
  // First, before anything that needs YouTube to answer.
  let lookup = null;
  const swappedOut = new Set();
  let swaps = { swapped: [], problems: [] };
  if (linked.length) {
    lookup = await loadLookup(fetchImpl);
    swaps = await swapPendingEdits(linked, { fetchImpl, token, lookup, now });
    for (const item of swaps.swapped) swappedOut.add(item.videoId);
    linked = linked.filter((entry) => !swappedOut.has(entry.videoId));
  }
  const renewed = await maybeRenewLease({ fetchImpl, callback, verifyToken, now });
  const feedResponse = await fetchFeed(fetchImpl);
  let feedError = null;
  let recentEntries = [];
  if (!feedResponse.ok) {
    feedError = `YouTube live feed returned ${feedResponse.status}`;
  } else {
    const feedText = await feedResponse.text();
    recentEntries = parseFeedEntries(feedText)
      .filter((entry) => feedEntryIsRecent(entry, now) && !swappedOut.has(entry.videoId));
  }
  const uploads = await fetchNewestUploads(fetchImpl, apiKey);
  const uploadsError = uploads.error;
  const inFeed = new Set(recentEntries.map((entry) => entry.videoId));
  recentEntries.push(...uploads.entries.filter((entry) => feedEntryIsRecent(entry, now)
    && !inFeed.has(entry.videoId) && !swappedOut.has(entry.videoId)));
  const recentIds = new Set(recentEntries.map((entry) => entry.videoId));
  const entries = [...recentEntries];
  for (const entry of linked) {
    if (!recentIds.has(entry.videoId)) entries.push(entry);
  }
  const checked = entries.map((entry) => entry.videoId);
  if (!checked.length) {
    return { renewed, swaps, published: [], skipped: [], dispatched: [], unavailable: [], checked, error: feedError, uploadsError };
  }
  const verified = await verifyVideoIds(checked, { fetchImpl, apiKey });
  if (verified.error && !verified.videos.length) {
    return { renewed, swaps, published: [], skipped: [], error: verified.error, dispatched: [], unavailable: [], checked, feedError, uploadsError };
  }
  lookup = lookup || await loadLookup(fetchImpl);
  const unavailable = await noteUnavailableLives(verified.unavailableIds, entries, { fetchImpl, token, lookup });
  const autoSync = await readAutoSync(fetchImpl);
  const result = await ingestDescribed(verified.videos, { fetchImpl, token, lookup, autoSync, now, liveReaderHeardAt });
  return { renewed, swaps, autoSync, unavailable, ...result, checked, feedError, uploadsError };
}

async function maybeRenewLease({ fetchImpl, callback, verifyToken, now }) {
  if (!callback || !leaseRenewalDue(now)) return false;
  const body = new URLSearchParams({
    'hub.mode': 'subscribe',
    'hub.topic': WEBSUB_TOPIC,
    'hub.callback': callback,
    'hub.verify': 'async',
    'hub.lease_seconds': '432000',
  });
  if (verifyToken) body.set('hub.verify_token', verifyToken);
  const response = await fetchImpl(WEBSUB_HUB, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return response.ok || response.status === 202 || response.status === 204;
}

export function webSubCallbackFromEnv(envGet) {
  const override = envGet('YOUTUBE_WEBSUB_CALLBACK');
  if (override) return override;
  const site = envGet('URL');
  return site ? `${site.replace(/\/$/, '')}/api/youtube-live-webhook` : '';
}
