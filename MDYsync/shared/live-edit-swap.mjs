// Phase 3: the edited upload replaces the live recording, and a lead-in never
// becomes the previous daf's link.
//
// The hourly Videos-tab sync sees the edit. The live poll sees the live id.
// Both use these decisions, and the link and the catalog move together.
//
// The live recording is kept a little longer only when that is worth
// something to the viewer: it is highlighted from its own alignment and the
// edit is not yet. Even then the wait ends after EDIT_HOLD_LIMIT_MS. The wait
// used to have no end, so when the caption job could not run at all (YouTube
// refused its sign-in for a week in December 2026) unedited recordings that
// were not highlighted either stayed up in place of their finished edits.

import { maggidKeyPrefix } from './maggidim.mjs';

export const EDIT_DISPATCH_RETRY_MS = 6 * 60 * 60 * 1000;
// As long as the caption job itself is allowed to run (ocr-job.yml).
export const EDIT_HOLD_LIMIT_MS = 3 * 60 * 60 * 1000;

// Video-link files are only for the daf the title names. The previous
// amud is still sent to the caption job (so the opening can be matched)
// but it must not get this video's link. That was how a later shiur's
// lead-in became the previous daf's recording.
export function linkReadingsOnly(parsed, readings) {
  if (!parsed) return [];
  // Readings are already this maggid's. Comparing maggid ids here would
  // drop them: the title parser does not set maggid, and the default
  // maggid's readings do not either.
  return (readings || []).filter((reading) => reading
    && reading.daf === parsed.daf
    && (reading.variant || 'regular') === (parsed.variant || 'regular')
    && (reading.language || 'en') === (parsed.language || 'en'));
}

export function byVideoAlignmentPath(videoId, { language, variant, maggid } = {}) {
  const prefix = maggidKeyPrefix(maggid)
    + (language === 'he' ? 'Hebrew-' : '')
    + (variant === 'chazarah' ? 'Chazarah-Daf-' : '');
  return `by-video/${prefix}${videoId}.json`;
}

// A videos.list item the public player cannot open.
export function videoIsPrivate(item) {
  return item?.status?.privacyStatus === 'private';
}

// Ids we asked for that YouTube did not return, plus any it marked private.
export function unavailableVideoIds(requestedIds, items) {
  const list = Array.isArray(items) ? items : [];
  const returned = new Set(list.map((item) => item?.id).filter(Boolean));
  const missing = (requestedIds || []).filter((id) => id && !returned.has(id));
  const privated = list.filter(videoIsPrivate).map((item) => item.id);
  return [...new Set([...missing, ...privated])];
}

// May the edit take the live recording's place now?
//   link         the live link
//   aligned      the edit's by-video alignment exists
//   liveAligned  the live recording's own by-video alignment exists
//   waitingSince when the edit was first seen (ISO), null if only just now
export function editMayReplaceLive({ link, aligned, liveAligned, waitingSince, now = new Date() }) {
  if (aligned || link?.liveUnavailable) return true;
  // Never pull a stream from under the people watching it.
  if (link?.liveStatus === 'live') return false;
  if (!liveAligned) return true;
  const since = Date.parse(waitingSince || '');
  return Number.isFinite(since) && now.getTime() - since >= EDIT_HOLD_LIMIT_MS;
}

// When a remembered edit was first seen. Links held before firstSeenAt
// existed only have the time of their last caption job.
export function pendingSince(pending) {
  return pending?.firstSeenAt || pending?.dispatchedAt || null;
}

// What to do with a finished (non-live) upload for this daf.
// 'create'  — nothing linked yet
// 'same'    — the link is already this video
// 'hold'    — the link is still the live recording; remember the edit and
//             align it, but do not point the player at it yet
// 'swap'    — the edit takes the live recording's place now
// 'replace' — the link is some other finished upload
// 'keep'    — locked
// `dispatch` says whether to start a caption job for the upload.
export function decideUpload({ existing, videoId, aligned, liveAligned = false, now = new Date() }) {
  if (existing?.locked) return { action: 'keep', dispatch: false };
  if (!existing?.videoId) return { action: 'create', dispatch: true };
  if (existing.videoId === videoId && !existing.liveBroadcast) return { action: 'same', dispatch: false };
  if (existing.liveBroadcast || existing.liveUnavailable) {
    const pending = existing.pendingEdit;
    const sameEdit = pending?.videoId === videoId;
    const dispatchedAt = Date.parse(pending?.dispatchedAt || '');
    const age = Number.isFinite(dispatchedAt) ? now.getTime() - dispatchedAt : Infinity;
    const dispatch = !aligned && (!sameEdit || age >= EDIT_DISPATCH_RETRY_MS);
    const replace = editMayReplaceLive({
      link: existing, aligned, liveAligned, waitingSince: sameEdit ? pendingSince(pending) : null, now,
    });
    return { action: replace ? 'swap' : 'hold', dispatch };
  }
  return { action: 'replace', dispatch: true };
}

// `previous` is the link's pendingEdit so far: the same edit keeps the time it
// was first seen, so sending its caption job again does not restart the wait.
export function pendingEditRecord(videoId, label, coveredRefs, { published = null, previous = null, now = new Date() } = {}) {
  return {
    videoId,
    label: String(label || '').slice(0, 100),
    coveredRefs: coveredRefs || [],
    ...(published ? { published } : {}),
    firstSeenAt: (previous?.videoId === videoId && pendingSince(previous)) || now.toISOString(),
    dispatchedAt: now.toISOString(),
  };
}

// The link the player should follow once the edit takes over.
// No liveBroadcast flag, so a later live id cannot take the daf back.
export function editedLinkFrom(liveLink, edit) {
  const videoId = edit?.videoId || liveLink?.pendingEdit?.videoId;
  const published = edit?.published || liveLink?.pendingEdit?.published;
  return {
    type: 'youtube',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    label: String(edit?.label || liveLink?.pendingEdit?.label || liveLink?.label || '').slice(0, 100),
    coveredRefs: edit?.coveredRefs || liveLink?.pendingEdit?.coveredRefs || liveLink?.coveredRefs || [],
    source: 'channel-auto',
    ...(published ? { published } : {}),
    locked: false,
  };
}
