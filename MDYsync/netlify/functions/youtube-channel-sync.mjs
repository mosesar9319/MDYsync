// Scheduled job: polls the Mercaz Daf Yomi YouTube channel's upload feed,
// figures out which daf(s) each new video covers from its title, and
// publishes a video-links/<refKey>.json for each -- the same file
// save-video-link.mjs writes when a reader pastes a link by hand, just
// triggered by a schedule instead of a paste. This is the only piece
// allowed to hold the GitHub token that can write to the repo; it never
// touches the alignment/OCR pipeline, only the video-link association.
//
// The channel uploads four separate recordings per daf (regular and
// "Chazarah Daf", each in English and Hebrew) and titles them consistently;
// parsing a title into the daf refs it covers lives in shared/mdy-channel.mjs,
// which tools/backfill-video-links.mjs imports too so the two can't drift.
//
// Almost every shiur opens on the tail of the previous daf. That stretch
// is included in the caption job's refs so the opening can be matched,
// and it lives inside the alignment. It is not given its own video link:
// the previous daf keeps the recording that is actually about it.
//
// When the link already there is a livestream of this same daf, the edited
// upload takes its place. The one wait: while the live recording is
// highlighted (it has its own alignment) and the edit is not yet, the edit is
// remembered and aligned first, for three hours at most (decideUpload in
// shared/live-edit-swap.mjs). The link and the catalog move to the edit
// together. A live id never replaces that edit.
//
// This job only ever sees the 15 newest items the RSS feed carries --
// backfilling anything older is what the manually-dispatched
// backfill-video-links workflow is for. For Mercaz Daf Yomi that feed is
// the channel's Videos tab (final cuts), not the mixed uploads feed,
// which also carries the Live tab's streams and past broadcasts. Anything
// the Data API (or, without a key, the Live-tab feed) still marks as a
// livestream is skipped and never replaces a finished upload.
//
// A finished upload replaces another finished upload for the same daf.
// How it replaces a livestream of that daf is described above. The one
// exception is a link explicitly marked `locked: true` (see
// save-video-link.mjs) -- a reader/admin can tick "Lock this video" when
// saving one to keep this job from ever touching it, but that's opt-in,
// not the default for every manual save. (Older behavior gated on a
// `source: 'channel-auto'` marker instead, which meant *any* save made
// through save-video-link.mjs -- including just syncing against whatever
// cut was live when OCR/alignment work started -- silently and permanently
// lost eligibility for this replacement the moment it was saved, even
// though nothing about it was a deliberate override. `locked` fixes that:
// it defaults to false, so a plain sync stays replaceable by a real newer
// upload, and only an explicit lock opts a link out.)
//
// Optionally (results/settings.json's autoSyncNewUploads, toggled from the
// player's admin-only sync dialog and written by save-settings.mjs), a
// video that actually got a new/replaced link also has a server-side OCR
// sync job dispatched for it automatically -- the same run-ocr-job event
// trigger-ocr-job.mjs sends for a manual "Sync from video" click, just
// self-triggered instead of requiring an admin to notice the new upload
// and start it by hand. Skipped when the toggle is off (the default), and
// per-video rather than per-reading, so one shiur covering three refs
// (previous daf's tail b, this daf's a and b) gets exactly one job
// covering all three, not three separate jobs.

import {
  decodeHtmlEntities,
  buildTalmudLookup,
  parseChannelTitle,
  readingsForVideo,
  amudimForDaf,
  refKeyFor,
  refDisplay,
  plainRef,
} from '../../shared/mdy-channel.mjs';
import { MAGGIDIM, parseBornsteinTitle } from '../../shared/maggidim.mjs';
import { livestreamIdsAmong, MDY_CHANNEL_ID, recentUploadFeedUrl } from '../../shared/youtube-broadcast.mjs';
import { byVideoAlignmentPath, decideUpload, linkReadingsOnly, pendingEditRecord } from '../../shared/live-edit-swap.mjs';

const OWNER = 'mosesar9319';
const REPO = 'MDYsync';
// Each followed maggid's channel (shared/maggidim.mjs, `follow`) is polled the same way; the
// default one (Mercaz Daf Yomi) keeps its original behaviour exactly, the
// others publish under their own refKey prefix, read their titles with their
// own parser, and never trigger the caption-OCR auto-sync (their videos have
// no burned-in captions to read).
const TITLE_PARSERS = { stefansky: parseChannelTitle, bornstein: parseBornsteinTitle };
const TALMUD_INDEX_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/MDYsync/talmud_index.json`;
const SETTINGS_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/results/settings.json`;

function comboKeyFor(variant, language) {
  const variantPart = variant === 'chazarah' ? 'chazarah' : 'regular';
  const languagePart = language === 'he' ? 'He' : 'En';
  return `${variantPart}${languagePart}`;
}

// A feed entry's <published> ("2026-11-19T13:09:06+00:00"), and nothing else.
const isIsoDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(value);

function parseFeedEntries(xml) {
  const entries = [];
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
  let match;
  while ((match = entryRegex.exec(xml))) {
    const block = match[1];
    const videoId = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(block)?.[1];
    const title = /<title>([^<]*)<\/title>/.exec(block)?.[1];
    const published = /<published>([^<]*)<\/published>/.exec(block)?.[1];
    if (videoId && title) entries.push({ videoId, title, published });
  }
  return entries;
}

export default async (request) => {
  const token = Netlify.env.get('GITHUB_DISPATCH_TOKEN');
  if (!token) {
    return Response.json({ error: 'Server publish is not configured yet.' }, { status: 503 });
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };

  let talmudIndex;
  try {
    const response = await fetch(TALMUD_INDEX_URL);
    if (!response.ok) throw new Error(`talmud_index.json returned ${response.status}`);
    talmudIndex = await response.json();
  } catch (error) {
    return Response.json({ error: `Could not load talmud_index.json: ${error.message}` }, { status: 502 });
  }
  const lookup = buildTalmudLookup(talmudIndex);

  // Missing/unreadable settings.json defaults to off -- auto-syncing is
  // opt-in, not a behavior change every existing deployment suddenly gets.
  let autoSyncEnabled = false;
  try {
    const response = await fetch(`${SETTINGS_URL}?t=${Date.now()}`);
    if (response.ok) autoSyncEnabled = Boolean((await response.json()).autoSyncNewUploads);
  } catch {
    // Leave it off.
  }

  // Every followed channel's recent uploads, tagged with the maggid they
  // belong to. The default channel failing is fatal (as it always was); another
  // maggid's feed being down only skips that maggid this hour.
  const entries = [];
  const feedProblems = [];
  for (const maggid of MAGGIDIM.filter((m) => m.follow)) {
    try {
      const response = await fetch(recentUploadFeedUrl(maggid.channelId));
      if (!response.ok) throw new Error(`YouTube feed returned ${response.status}`);
      for (const entry of parseFeedEntries(await response.text())) entries.push({ ...entry, maggid });
    } catch (error) {
      if (!maggid.keyPrefix) {
        return Response.json({ error: `Could not read the channel feed: ${error.message}` }, { status: 502 });
      }
      feedProblems.push({ maggid: maggid.id, reason: error.message });
    }
  }

  // One tree listing up front tells us every video-links ref that already
  // exists, so per-video work below is pure local computation -- no GET
  // per candidate ref, and no risk of overwriting an existing file.
  let existingKeys;
  try {
    const treeResponse = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/git/trees/results?recursive=1`);
    if (!treeResponse.ok) throw new Error(`GitHub tree API returned ${treeResponse.status}`);
    const tree = await treeResponse.json();
    existingKeys = new Set(
      (tree.tree || [])
        .filter((item) => item.type === 'blob' && item.path.startsWith('video-links/') && item.path.endsWith('.json'))
        .map((item) => item.path.slice('video-links/'.length, -'.json'.length))
    );
  } catch (error) {
    return Response.json({ error: `Could not list existing video links: ${error.message}` }, { status: 502 });
  }

  const published = [];
  const skipped = [...feedProblems];
  const catalogUpdates = []; // { tractate, daf, amud, comboKey, videoId, label, published }
  const alignmentReady = new Map();
  async function isAligned(videoId, parsed) {
    const path = byVideoAlignmentPath(videoId, parsed);
    if (alignmentReady.has(path)) return alignmentReady.get(path);
    const response = await fetch(
      `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=results`,
      { headers }
    );
    const ready = response.ok;
    alignmentReady.set(path, ready);
    return ready;
  }

  // Livestreams and past broadcasts (the Live tab) are not shiurim to link,
  // even when a title happens to match. The Videos-tab feed already leaves
  // most of them out; this is the check for one that still shows up there.
  const mdyVideoIds = entries
    .filter((entry) => entry.maggid.channelId === MDY_CHANNEL_ID)
    .map((entry) => entry.videoId);
  let livestreams = new Set();
  if (mdyVideoIds.length) {
    try {
      livestreams = await livestreamIdsAmong(mdyVideoIds, {
        apiKey: Netlify.env.get('YOUTUBE_API_KEY') || '',
        channelId: MDY_CHANNEL_ID,
      });
    } catch (error) {
      // The Videos-tab feed is the primary filter. A classifier failure
      // must not fail the hour's real uploads.
      console.error('Could not tell livestreams from finished uploads', error);
    }
  }

  for (const entry of entries) {
    const maggid = entry.maggid;
    if (maggid.channelId === MDY_CHANNEL_ID && livestreams.has(entry.videoId)) {
      skipped.push({ videoId: entry.videoId, title: entry.title, reason: 'live stream or past broadcast' });
      continue;
    }
    const parsed = TITLE_PARSERS[maggid.id](entry.title, lookup);
    if (!parsed) {
      skipped.push({ videoId: entry.videoId, title: entry.title, reason: 'title did not match a known pattern' });
      continue;
    }
    // Another maggid's video is published under just the amud(s) of its own
    // daf: the "opens on the tail of the previous daf" reading is something
    // Mercaz Daf Yomi's shiurim do, not something known about the others.
    const readings = maggid.keyPrefix
      ? amudimForDaf(lookup.byName.get(parsed.tractate.toLowerCase()), parsed.daf)
        .map((amud) => ({ tractate: parsed.tractate, daf: parsed.daf, amud, variant: parsed.variant, language: parsed.language, maggid: maggid.id }))
      : readingsForVideo(parsed, lookup);
    // The previous daf's amud stays in `readings` so the caption job can
    // match the opening. It is not a video-link. Writing it used to make
    // the next shiur's lead-in the previous daf's recording.
    const linkReadings = linkReadingsOnly({ ...parsed, maggid: maggid.id }, readings);
    const videoSource = {
      type: 'youtube',
      url: `https://www.youtube.com/watch?v=${entry.videoId}`,
      videoId: entry.videoId,
      label: decodeHtmlEntities(entry.title).slice(0, 100),
      // Every daf this one video actually covers, in reading order, as plain
      // refs with no variant/language markers -- exactly the shape
      // trigger-ocr-job wants. Without this the player knows a link exists
      // for the daf on screen but not whether that video also covers its
      // neighbours, so a one-click sync from the daf page would have to
      // guess (and a wrong guess produces an alignment matched against the
      // wrong stretch of canonical text). The variant/language are implied
      // by the file's own key, so they're deliberately not repeated here.
      coveredRefs: readings.map((r) => `${r.tractate} ${r.daf}${r.amud}`),
      // See the file-level comment: only a link carrying this marker is
      // ever eligible to be silently replaced by a later upload.
      source: 'channel-auto',
      ...(maggid.keyPrefix ? { maggid: maggid.id } : {}),
      // When the channel posted it, as its feed says: the shiur's pages and the
      // sitemap give this date (netlify/functions/seo-pages.mjs).
      ...(isIsoDate(entry.published) ? { published: entry.published } : {}),
    };
    const body = JSON.stringify(videoSource);
    let entryPublishedCount = 0;
    let alignThisVideo = false;

    for (const reading of linkReadings) {
      const key = refKeyFor(reading);
      // Only a video's own daf (not the tail reading it also opens on, for
      // the *previous* daf) is ever eligible to replace an existing link.
      // Without this, a later video's tail reference could overwrite a
      // perfectly good primary link for a daf it doesn't actually belong
      // to -- e.g. next week's shiur opening on the tail of this daf's amud
      // b would otherwise be able to bump this daf's own, correct video.
      const isPrimary = reading.daf === parsed.daf;
      let existingSha;
      if (existingKeys.has(key)) {
        let existingLink;
        if (isPrimary) {
          try {
            const getResponse = await fetch(
              `https://api.github.com/repos/${OWNER}/${REPO}/contents/video-links/${key}.json?ref=results`,
              { headers }
            );
            if (getResponse.ok) {
              const file = await getResponse.json();
              existingSha = file.sha;
              existingLink = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
            }
          } catch {
            // Couldn't read it -- treat like any other unreadable file below:
            // leave it alone rather than risk clobbering something unknown.
          }
        }
        if (!existingLink) continue; // unreadable — leave it alone
        if (existingLink.videoId === entry.videoId && !existingLink.liveBroadcast) continue;
        const aligned = existingLink.liveBroadcast
          ? await isAligned(entry.videoId, { ...parsed, maggid: maggid.id })
          : false;
        const liveAligned = existingLink.liveBroadcast && !aligned
          ? await isAligned(existingLink.videoId, { ...parsed, maggid: maggid.id })
          : false;
        const decision = decideUpload({
          existing: existingLink,
          videoId: entry.videoId,
          aligned,
          liveAligned,
          now: new Date(),
        });
        if (decision.action === 'keep' || decision.action === 'same') continue;
        if (decision.action === 'hold') {
          // Remember the edit and align it; the live poll or a later run of
          // this job swaps it in. Already remembered, nothing to write.
          if (!decision.dispatch) continue;
          const held = {
            ...existingLink,
            pendingEdit: pendingEditRecord(entry.videoId, videoSource.label, videoSource.coveredRefs, {
              published: videoSource.published, previous: existingLink.pendingEdit,
            }),
          };
          const holdResponse = await fetch(
            `https://api.github.com/repos/${OWNER}/${REPO}/contents/video-links/${key}.json`,
            {
              method: 'PUT',
              headers,
              body: JSON.stringify({
                message: `Hold ${refDisplay(reading)} on the live recording until ${entry.videoId} is synced`,
                content: Buffer.from(JSON.stringify(held, null, 2) + '\n', 'utf8').toString('base64'),
                branch: 'results',
                ...(existingSha ? { sha: existingSha } : {}),
              }),
            }
          );
          if (holdResponse.ok) alignThisVideo = true;
          else skipped.push({ ref: refDisplay(reading), videoId: entry.videoId, reason: `hold failed (${holdResponse.status})` });
          continue;
        }
        // A swap starts a caption job only if the edit has no alignment and
        // none was started for it lately.
        reading.suppressDispatch = !decision.dispatch;
      }
      try {
        const putResponse = await fetch(
          `https://api.github.com/repos/${OWNER}/${REPO}/contents/video-links/${key}.json`,
          {
            method: 'PUT',
            headers,
            body: JSON.stringify({
              message: existingSha
                ? `Replace ${refDisplay(reading)}'s linked video with ${entry.videoId}`
                : `Auto-link ${refDisplay(reading)} to ${entry.videoId}`,
              content: Buffer.from(body, 'utf8').toString('base64'),
              branch: 'results',
              ...(existingSha ? { sha: existingSha } : {}),
            }),
          }
        );
        if (putResponse.ok) {
          existingKeys.add(key);
          published.push({ ref: refDisplay(reading), videoId: entry.videoId });
          entryPublishedCount++;
          if (!reading.suppressDispatch) alignThisVideo = true;
          catalogUpdates.push({
            tractate: reading.tractate,
            daf: reading.daf,
            amud: reading.amud,
            comboKey: comboKeyFor(reading.variant, reading.language),
            maggid: reading.maggid,
            videoId: entry.videoId,
            label: decodeHtmlEntities(entry.title).slice(0, 100),
            published: isIsoDate(entry.published) ? entry.published : null,
          });
        } else {
          skipped.push({ ref: refDisplay(reading), videoId: entry.videoId, reason: `publish failed (${putResponse.status})` });
        }
      } catch (error) {
        skipped.push({ ref: refDisplay(reading), videoId: entry.videoId, reason: error.message });
      }
    }

    // One job per video, covering every ref it actually got linked to this
    // run -- not one per reading, and not for a video that turned out to be
    // already up to date (entryPublishedCount stays 0 for those).
    if (autoSyncEnabled && alignThisVideo && !maggid.keyPrefix) {
      try {
        const dispatchResponse = await fetch(
          `https://api.github.com/repos/${OWNER}/${REPO}/dispatches`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              event_type: 'run-ocr-job',
              client_payload: {
                driveUrl: null,
                youtubeUrl: videoSource.url,
                // Plain refs, no variant/language marker -- these get
                // fetched straight from Sefaria by caption_ocr_align.py,
                // which doesn't understand "(Chazarah Daf)"/"(Hebrew)" (see
                // plainRef's own comment). Every auto-dispatched Hebrew/
                // Chazarah job was failing at that fetch (or worse,
                // resolving to the wrong text and silently matching zero
                // captions) before this fix.
                refs: readings.map((r) => plainRef(r)),
                jobId: crypto.randomUUID().replace(/-/g, ''),
                variant: parsed.variant || 'regular',
                language: parsed.language || 'en',
              },
            }),
          }
        );
        if (!dispatchResponse.ok) {
          skipped.push({ videoId: entry.videoId, reason: `auto-sync dispatch failed (${dispatchResponse.status})` });
        }
      } catch (error) {
        skipped.push({ videoId: entry.videoId, reason: `auto-sync dispatch error: ${error.message}` });
      }
    }
  }

  // catalog.json is the front end's one-fetch summary of every linked video
  // (see tools/build-video-catalog.mjs); patched here with just the rows this
  // run touched rather than rebuilt from scratch, since rebuilding would mean
  // re-fetching and re-parsing every video-links file on every hourly run.
  if (catalogUpdates.length) {
    try {
      const catalogResponse = await fetch(
        `https://api.github.com/repos/${OWNER}/${REPO}/contents/catalog.json?ref=results`,
        { headers }
      );
      let catalog = { tractates: {} };
      let sha;
      if (catalogResponse.ok) {
        const file = await catalogResponse.json();
        sha = file.sha;
        catalog = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
        if (!catalog.tractates) catalog.tractates = {};
      }
      for (const update of catalogUpdates) {
        // One row per daf, not per amud -- see tools/build-video-catalog.mjs
        // for why: the channel publishes one video per daf, so amud a and b
        // collapse into a single row, preferring whichever combo entry
        // anchors on amud 'a' (the natural start of the daf) when both
        // amudim get linked.
        // Another maggid's rows live beside the default maggid's, under
        // catalog.maggidim[<id>].tractates (see tools/build-video-catalog.mjs).
        let tractatesOf = catalog.tractates;
        if (update.maggid) {
          if (!catalog.maggidim) catalog.maggidim = {};
          if (!catalog.maggidim[update.maggid]) catalog.maggidim[update.maggid] = { tractates: {} };
          tractatesOf = catalog.maggidim[update.maggid].tractates;
        }
        const rows = tractatesOf[update.tractate] || (tractatesOf[update.tractate] = []);
        let row = rows.find((r) => r.daf === update.daf);
        if (!row) {
          row = { daf: update.daf };
          rows.push(row);
          rows.sort((a, b) => a.daf - b.daf);
        }
        const existing = row[update.comboKey];
        // Amud a wins over amud b when both exist, unless amud a is a
        // livestream and amud b is a finished upload -- a live recording
        // must not stay selected once a final cut is linked for the daf.
        if (existing && existing.amud === 'a' && update.amud !== 'a' && !existing.liveBroadcast) continue;
        row[update.comboKey] = {
          videoId: update.videoId, label: update.label, amud: update.amud,
          ...(update.published ? { published: update.published } : {}),
        };
      }
      catalog.generatedAt = new Date().toISOString();
      await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/catalog.json`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          message: `Update video catalog (${catalogUpdates.length} row(s))`,
          content: Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8').toString('base64'),
          branch: 'results',
          ...(sha ? { sha } : {}),
        }),
      });
    } catch (error) {
      // catalog.json is a derived convenience file, not the source of truth
      // (video-links/ is) -- a failure here shouldn't fail the whole run or
      // stop the individually-published video-links files above from
      // counting as published.
      console.error('Could not update catalog.json', error);
    }
  }

  // Each non-default maggid also gets a plain list of everything its channel
  // posts (maggidim/<id>.json), because most of what a maggid uploads is not a
  // daf video -- derashos, topical shiurim -- and so has no catalog row, yet is
  // still "his shiurim" on his page. The feed only carries the newest 15, so
  // the list accumulates: new entries are merged into what is already there.
  for (const maggid of MAGGIDIM.filter((m) => m.keyPrefix && m.follow)) {
    const fresh = entries.filter((e) => e.maggid === maggid);
    if (!fresh.length) continue;
    try {
      const path = `maggidim/${maggid.id}.json`;
      const getResponse = await fetch(
        `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=results`,
        { headers }
      );
      let list = { maggid: maggid.id, channelId: maggid.channelId, videos: [] };
      let sha;
      if (getResponse.ok) {
        const file = await getResponse.json();
        sha = file.sha;
        list = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
        if (!Array.isArray(list.videos)) list.videos = [];
      }
      const known = new Set(list.videos.map((v) => v.videoId));
      const added = fresh.filter((e) => !known.has(e.videoId));
      if (!added.length) continue;
      for (const e of added) {
        const parsed = TITLE_PARSERS[maggid.id](e.title, lookup);
        list.videos.push({
          videoId: e.videoId,
          title: decodeHtmlEntities(e.title).slice(0, 120),
          published: e.published || null,
          ...(parsed ? { tractate: parsed.tractate, daf: parsed.daf } : {}),
        });
      }
      list.videos.sort((a, b) => String(b.published || '').localeCompare(String(a.published || '')));
      list.generatedAt = new Date().toISOString();
      await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          message: `Update ${maggid.name}'s video list (${added.length} new)`,
          content: Buffer.from(JSON.stringify(list, null, 2) + '\n', 'utf8').toString('base64'),
          branch: 'results',
          ...(sha ? { sha } : {}),
        }),
      });
    } catch (error) {
      console.error(`Could not update ${maggid.id}'s video list`, error);
    }
  }

  return Response.json({ published, skipped });
};

export const config = {
  schedule: '0 * * * *',
};
