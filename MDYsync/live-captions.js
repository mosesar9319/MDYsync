'use strict';

// A Mercaz shiur that is on the air right now, with the words highlighted on
// the daf as they are read.
//
// Until the stream is over there is no alignment for it: the caption job
// needs the finished file. A reader on GitHub Actions follows the stream's
// captions as it goes out instead (tools/caption-sync/live_caption_sync.py)
// and sends the site a short list of where the reading is, each place
// stamped with the stream's own seconds. This script asks the site for that
// list every few seconds (/api/live-positions) and shows, at every moment,
// the place whose time the viewer's own player has reached.
//
// The stream's own seconds are what the embedded YouTube player reports as
// getCurrentTime(). So a viewer twenty seconds behind the broadcast sees each
// place twenty seconds after the reader found it, exactly when it is said on
// their screen, and a viewer who rewinds sees the places for where they are.
//
// How it fits in, the same way live-follow.js does: this finds WHERE on the
// daf the reading is; app.js draws it. While it is on, state.liveCaptions is
// { activeIndex, spans } and the page's segments are the paragraphs of the
// dapim the shiur covers. Placing a row sets the active paragraph and narrows
// its w0/w1 to the words being read, which is all the page's views need.
// The few hooks in app.js are inert while state.liveCaptions is null.
//
// The same list serves the finished recording until it has a sync of its own
// (the caption job takes the better part of an hour, and can fail): the
// recording's clock is the stream's. Compared on 19 recordings, November and
// December 2026: the places agree with the caption job's to the second.
//
// A tap on words that were already read takes the stream back to where they
// were read: the list says when. The page's own taps cannot, since a live
// shiur's paragraphs carry no times of their own.

(function (root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  else root.LiveCaptions = core;
}(typeof self !== 'undefined' ? self : this, () => {
  // The reader is normally 15 to 20 seconds AHEAD of a viewer at the live
  // edge. A playhead this far past the last second the reader has read means
  // the reader has fallen behind or stopped; a place from back then is not
  // where the shiur is now.
  const STALE_AFTER_SECONDS = 20;

  // "Arakhin 12a:7" (the reader's) and "Arakhin 12a.7" (the page's) are the
  // same paragraph.
  const paragraphKey = (ref) => String(ref || '').replace(/[:.](\d+)$/, '.$1');

  // -> the rows in force at stream second t ([[t, ref, w0, w1], ...], one per
  // paragraph the phrase touches), or null when nothing is highlighted then:
  // before the reader joined, after a row that took the highlight off, or
  // past what the reader has read.
  function rowsAt(document, t) {
    const rows = document?.positions;
    if (!Array.isArray(rows) || !rows.length || !Number.isFinite(t)) return null;
    if (Number.isFinite(document.readFrom) && t < document.readFrom) return null;
    if (Number.isFinite(document.readTo) && t > document.readTo + STALE_AFTER_SECONDS) return null;
    let lo = 0;
    let hi = rows.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (at < 0 || rows[at].length < 4) return null;
    let first = at;
    while (first > 0 && rows[first - 1][0] === rows[at][0] && rows[first - 1].length === 4) first -= 1;
    return rows.slice(first, at + 1);
  }

  // The amudim to show, in reading order: "Arakhin 11b", "Arakhin 12a", ...
  function dapimOf(document) {
    return Array.isArray(document?.refs) ? document.refs.filter((ref) => typeof ref === 'string' && ref) : [];
  }

  // -> the stream second the reading first reached a word of a paragraph, or
  // null when that paragraph has not been read. With no word (the text view
  // only has paragraphs to tap): when the paragraph was first read.
  //
  // The first time, not the latest: a phrase he stays on for minutes goes off
  // and on in the list, and a line is read again after its Rashi. The reader
  // who taps it wants where it begins. A word that was never itself lit (the
  // captions light two to four words at a time, and not every one is caught)
  // goes to the nearest words of its paragraph that were.
  function firstReadAt(document, ref, wordIndex) {
    const rows = document?.positions;
    if (!Array.isArray(rows)) return null;
    const key = paragraphKey(ref);
    const word = Number.isInteger(wordIndex) ? wordIndex : null;
    let best = null;
    let bestGap = Infinity;
    for (const row of rows) {
      if (row.length < 4 || paragraphKey(row[1]) !== key) continue;
      const gap = word === null ? 0 : Math.max(row[2] - word, word - row[3], 0);
      if (gap < bestGap) { best = row[0]; bestGap = gap; }
    }
    return best;
  }

  // A viewer at the live edge is some 15 to 25 seconds behind the reader.
  // This far behind it, they have gone back (or paused) and may want a way
  // to where the shiur is now.
  const BEHIND_LIVE_SECONDS = 60;
  function isBehindLive(document, t) {
    return document?.status === 'reading' && Number.isFinite(document.readTo) && Number.isFinite(t)
      && document.readTo - t > BEHIND_LIVE_SECONDS;
  }

  return { rowsAt, dapimOf, paragraphKey, firstReadAt, isBehindLive, STALE_AFTER_SECONDS, BEHIND_LIVE_SECONDS };
}));

// ---- on the page -------------------------------------------------------------------
// Wrapped in a function: app.js and this script share one global scope.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const LC = window.LiveCaptions;
  const POLL_MS = 4000;          // while a reader is on
  const WAITING_POLL_MS = 15000; // while none has started yet
  const TICK_MS = 250;
  const ON_AIR_TEXT = 'Live. The shiur is on now. The words are highlighted as they are read.';
  const RECORDING_TEXT = 'Live recording. The words are highlighted as they were read during the live shiur.';
  const NOT_READ_TEXT = 'This line has not been read yet in this shiur.';

  let watch = null;

  const wordCount = (he) => String(he || '').trim().split(/\s+/).filter(Boolean).length;

  // "Back to live": shown once the viewer is well behind where the shiur is.
  function setBackToLive(show) {
    let button = document.getElementById('liveCaptionsBackToLive');
    if (!show) { if (button) button.hidden = true; return; }
    if (!button) {
      const banner = document.getElementById('liveBroadcastBanner');
      if (!banner) return;
      button = document.createElement('button');
      button.type = 'button';
      button.id = 'liveCaptionsBackToLive';
      button.className = 'live-back-button';
      button.textContent = typeof T === 'function' ? T('Back to live') : 'Back to live';
      button.addEventListener('click', backToLive);
      banner.insertAdjacentElement('afterend', button);
    }
    button.hidden = false;
  }

  function setBanner(on) {
    document.body.classList.toggle('has-live-captions', on);
    if (!on) setBackToLive(false);
    const banner = document.getElementById('liveBroadcastBanner');
    if (!banner) return;
    if (on) {
      if (banner.dataset.plainText === undefined) banner.dataset.plainText = banner.textContent;
      banner.textContent = watch?.finished ? RECORDING_TEXT : ON_AIR_TEXT;
    } else if (banner.dataset.plainText !== undefined) {
      banner.textContent = banner.dataset.plainText;
      delete banner.dataset.plainText;
    }
  }

  // The paragraphs of every amud the shiur covers become the page's segments
  // (the plain live daf has only the one amud that was opened, and a shiur
  // starts on the amud before and runs on into the next).
  async function showSegmentsFor(current) {
    const dapim = LC.dapimOf(current.document);
    const key = dapim.join('|');
    if (!dapim.length || current.loadingKey === key) return false;
    current.loadingKey = key;
    let settled;
    try {
      // Asked for once per amud: the page can load the daf again under the
      // same stream, and each time these segments have to be put back.
      settled = await Promise.allSettled(dapim.map((daf) => {
        if (!current.paragraphs.has(daf)) current.paragraphs.set(daf, fetchSefariaParagraphs(daf));
        return current.paragraphs.get(daf);
      }));
    } finally {
      current.loadingKey = null;
    }
    settled.forEach((result, i) => { if (result.status !== 'fulfilled') current.paragraphs.delete(dapim[i]); });
    if (watch !== current) return false;
    const paragraphs = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value.paragraphs : []));
    if (!paragraphs.length) return false;
    current.segments = paragraphs.map((p, i) => ({
      id: `live-captions-${i + 1}`, ref: p.ref, start: 0, end: 0, he: p.he, en: p.en, w0: 0, w1: Math.max(0, wordCount(p.he) - 1),
    }));
    current.whole = current.segments.map((segment) => segment.w1);
    current.indexByParagraph = new Map(current.segments.map((segment, i) => [LC.paragraphKey(segment.ref), i]));
    current.lastKey = null;
    state.segments = current.segments;
    state.wordTimeline = [];
    state.liveCaptions = { activeIndex: -1, spans: [] };
    state.activeIndex = -1;
    state.vilnaOverlayKey = '';
    setBanner(true);
    // As the page loaded it said the words are not highlighted yet. They
    // are now, and the banner says so; the two must not be up together.
    const toast = document.getElementById('toast');
    if (toast && !toast.classList.contains('error')) toast.classList.remove('show');
    renderDaf({ forceActiveSegment: true });
    return true;
  }

  function clearPlace(current) {
    const live = state.liveCaptions;
    if (!live || live.activeIndex === -1) return;
    const segment = current.segments[live.activeIndex];
    if (segment) { segment.w0 = 0; segment.w1 = current.whole[live.activeIndex]; }
    live.activeIndex = -1;
    live.spans = [];
    state.activeIndex = -1;
    state.vilnaOverlayKey = 'cleared-by-live-captions'; // anything but '', or the overlay thinks it is already empty
    renderDafWindow();
    updateActiveWords(0);
  }

  function place(current, rows) {
    const live = state.liveCaptions;
    const index = current.indexByParagraph.get(LC.paragraphKey(rows[0][1]));
    if (index === undefined) { clearPlace(current); return; }
    const previous = current.segments[live.activeIndex];
    if (previous) { previous.w0 = 0; previous.w1 = current.whole[live.activeIndex]; }
    const segment = current.segments[index];
    segment.w0 = Math.min(rows[0][2], current.whole[index]);
    segment.w1 = Math.min(rows[0][3], current.whole[index]);
    live.activeIndex = index;
    // A phrase that runs on into the next paragraph: the words in each.
    live.spans = rows.map((row) => ({ ref: current.segments[current.indexByParagraph.get(LC.paragraphKey(row[1]))]?.ref, w0: row[2], w1: row[3] }))
      .filter((span) => span.ref);
    state.vilnaOverlayKey = ''; // the same paragraph with other words must redraw
    updateActiveSegment(true);
  }

  // The player's clock -> the daf. Runs four times a second; the page is
  // only touched when the answer changes.
  function tick() {
    const current = watch;
    if (!current) return;
    if (state.videoSource?.videoId !== current.videoId) {
      // app.js names the stream (sync, below) before its player is ready,
      // and state.videoSource only says so once it is: a second or more on
      // a real page. Until then this waits. Once the stream has been on
      // screen, something else in its place means it was replaced.
      if (current.onScreen) stop();
      return;
    }
    current.onScreen = true;
    if (!current.document?.positions?.length) return;
    if (!current.segments || state.segments !== current.segments || !state.liveCaptions) {
      // Not shown yet, or the page loaded the daf again under the same
      // stream and put its own plain segments back.
      showSegmentsFor(current).catch((error) => console.error(error));
      return;
    }
    const now = getCurrentTime();
    setBackToLive(!current.finished && LC.isBehindLive(current.document, now));
    const rows = LC.rowsAt(current.document, now);
    const key = rows ? rows.map((row) => row.slice(1).join(',')).join('|') : '';
    if (key === current.lastKey) return;
    current.lastKey = key;
    if (rows) place(current, rows);
    else clearPlace(current);
  }

  // ---- taps ---------------------------------------------------------------------
  // A tap on words that were already read takes the stream back to where they
  // were read (a stream keeps what it has broadcast). -> true when this
  // script answered the tap.
  function tap(ref, wordIndex) {
    const current = watch;
    if (!current?.document || !state.liveCaptions || !ref) return false;
    const t = LC.firstReadAt(current.document, ref, wordIndex);
    if (t === null) { showToast(NOT_READ_TEXT); return true; }
    // To the second itself, with no lead-in: the player lands a little
    // early on its own (a stream is cut into pieces a few seconds long), and
    // until it arrives the page shows the place that was asked for.
    seekLiveStream(t);
    current.lastKey = null;
    tick();
    return true;
  }

  // To where the shiur is now: the last second the reader has read. The
  // player cannot go past its own live edge and stops there.
  function backToLive() {
    const current = watch;
    if (!current?.document || !Number.isFinite(current.document.readTo)) return;
    seekLiveStream(current.document.readTo);
    setBackToLive(false);
    current.lastKey = null;
    tick();
  }

  // The printed page: the word under the finger. Capture phase, so it runs
  // before the page's own phrase boxes, which here are whole paragraphs and
  // would send the tap to the paragraph's start. (live-follow.js does the
  // same for its own taps.)
  function printedWordAt(boxes, fx, fy) {
    const PAD = 0.004;
    let best = null;
    let bestDistance = Infinity;
    for (const box of boxes) {
      const dx = Math.max(box.x - PAD - fx, 0, fx - (box.x + box.w + PAD));
      const dy = Math.max(box.y - PAD - fy, 0, fy - (box.y + box.h + PAD));
      if (dx || dy) continue;
      const distance = Math.hypot(fx - (box.x + box.w / 2), fy - (box.y + box.h / 2));
      if (distance < bestDistance) { bestDistance = distance; best = box; }
    }
    return best;
  }

  document.getElementById('vilnaPageWrap')?.addEventListener('click', (event) => {
    if (!watch || !state.liveCaptions || state.liveFollow?.active) return;
    if (state.vilnaSelectTextMode || state.vilnaMarkMode) return;
    if (event.target.closest?.('#vilnaSelectTextActionBar')) return;
    const canvas = document.getElementById('vilnaPageCanvas');
    const map = state.vilnaPageMap;
    if (!map?.wordBoxes || !canvas || canvas.hidden) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const box = printedWordAt(map.wordBoxes, (event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
    if (!box) return;
    event.stopPropagation();
    hapticTap();
    tap(box.ref, box.wordIndex);
  }, true);

  async function poll(current) {
    if (watch !== current) return;
    let next = POLL_MS;
    try {
      const response = await fetch(`/api/live-positions?v=${encodeURIComponent(current.videoId)}`);
      const body = response.ok ? await response.json() : null;
      if (watch !== current) return;
      if (body && Array.isArray(body.positions)) {
        current.document = body;
        // The stream is over and the list is complete. It still serves a
        // viewer who stays on the page and moves back through the recording.
        if (body.status === 'ended' || current.finished) next = 0;
      } else {
        // No reader followed this stream. While it is on the air one may
        // still start; once it is over none will.
        next = current.finished && body ? 0 : WAITING_POLL_MS;
      }
    } catch (error) {
      console.warn('Live positions could not be read:', error);
    }
    if (watch === current && next) current.pollTimer = setTimeout(() => poll(current), next);
  }

  function stop() {
    const current = watch;
    if (!current) return;
    watch = null;
    clearTimeout(current.pollTimer);
    clearInterval(current.tickTimer);
    if (state.liveCaptions && state.segments === current.segments) {
      const index = state.liveCaptions.activeIndex;
      if (current.segments[index]) { current.segments[index].w0 = 0; current.segments[index].w1 = current.whole[index]; }
      state.activeIndex = -1;
      state.vilnaOverlayKey = 'cleared-by-live-captions';
    }
    state.liveCaptions = null;
    setBanner(false);
  }

  // app.js calls this whenever it settles what kind of video is on screen
  // (syncLiveBroadcastChrome): a stream that is on the air, or its finished
  // recording, with no alignment of its own is what this script is for.
  function sync(source, plain) {
    const finished = source?.liveStatus === 'finished';
    const wanted = Boolean(plain && source?.liveBroadcast && (finished || source.liveStatus === 'live')
      && !source.liveUnavailable && source.videoId);
    if (!wanted) { stop(); return; }
    if (watch?.videoId === source.videoId) {
      // The same stream, loaded again (another amud of it was opened). The
      // page is about to put its own plain segments back; the next tick
      // shows the shiur's again.
      watch.finished = finished;
      watch.segments = null;
      state.liveCaptions = null;
      setBanner(false);
      return;
    }
    stop();
    watch = { videoId: source.videoId, finished, document: null, segments: null, lastKey: null, paragraphs: new Map() };
    watch.tickTimer = setInterval(tick, TICK_MS);
    poll(watch);
  }

  window.dafLiveCaptions = {
    sync,
    stop,
    tap,
    // The stream on screen has gone off the air since the page was opened.
    ended: () => watch?.document?.status === 'ended',
    // For the tests: the same functions the timers drive.
    __test: { tick, state: () => watch, pollNow: () => (watch ? poll(watch) : null) },
  };

  // This script can finish loading after app.js has already settled the
  // video (seen on the first visit to a preview: the stream was on the air
  // and nothing was watching it). Pick up what is on screen now.
  try {
    if (state.videoSource) sync(state.videoSource, document.body.classList.contains('is-live-broadcast'));
  } catch (error) {
    // app.js is not there yet; it calls sync() itself when it is.
  }
})();
