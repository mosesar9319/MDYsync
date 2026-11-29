import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';

// A Mercaz stream that is on the air, with a reader following its captions
// (live-captions.js). The player is a YouTube stand-in whose clock the test
// moves; the reader's list is what /api/live-positions answers.

const VIDEO_ID = 'ugJu_QRAhss';
const LIVE_LINK = {
  type: 'youtube',
  url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
  videoId: VIDEO_ID,
  label: 'Arachin 12 (live)',
  coveredRefs: ['Arakhin 12a', 'Arakhin 12b'],
  source: 'live-auto',
  liveBroadcast: true,
  liveStatus: 'live',
  durationSeconds: null,
  actualStartTime: '2026-11-28T19:32:01Z',
  actualEndTime: null,
  locked: false,
};

const TEXT = {
  'Arakhin 11b': ['אחת שתים שלש ארבע חמש', 'שש שבע שמונה תשע עשר'],
  'Arakhin 12a': ['אלף בית גימל דלת הא וו זין', 'חית טית יוד כף למד', 'מם נון סמך עין פא'],
  'Arakhin 12b': ['קוף ריש שין תיו'],
};

const YT_STUB = `
window.YT = window.YT || {};
window.YT.Player = function (id, options) {
  const self = {
    _time: 0, _state: 5, _duration: 3600,
    seekTo(time) { self._time = time; },
    getCurrentTime() { return self._time; },
    getDuration() { return self._duration; },
    getPlayerState() { return self._state; },
    getVideoData() { return { video_id: '${VIDEO_ID}', isLive: true }; },
    cueVideoById() { self._state = 5; },
    loadVideoById() { self._state = 1; },
    playVideo() { self._state = 1; options.events.onStateChange({ data: 1, target: self }); },
    pauseVideo() { self._state = 2; options.events.onStateChange({ data: 2, target: self }); },
    stopVideo() {},
    setPlaybackRate() {}, getPlaybackRate() { return 1; }, getAvailablePlaybackRates() { return [1]; },
    getVideoLoadedFraction() { return 1; },
    mute() {}, unMute() {}, isMuted() { return false; },
    setVolume() {}, getVolume() { return 100; },
    getAvailableQualityLevels() { return []; },
    getIframe() { return document.getElementById(id) || document.createElement('div'); },
    addEventListener() {},
    destroy() {},
  };
  window.__yt = self;
  setTimeout(() => options.events.onReady({ target: self }), window.__ytReadyAfter || 0);
  return self;
};
if (typeof window.onYouTubeIframeAPIReady === 'function') window.onYouTubeIframeAPIReady();
`;

function listFor(extra = {}) {
  return {
    schema: 'dafsync-live-positions-v1',
    videoId: VIDEO_ID,
    refs: ['Arakhin 11b', 'Arakhin 12a', 'Arakhin 12b'],
    status: 'reading',
    startedAt: '2026-11-28T19:58:20Z',
    updatedAt: '2026-11-28T19:59:10Z',
    readFrom: 600,
    readTo: 1000,
    streamZero: 1795894315.89,
    positions: [
      [700, 'Arakhin 11b:2', 1, 3],     // the opening, on the amud before
      [800, 'Arakhin 12a:1', 2, 4],
      [850, 'Arakhin 12a:1', 5, 6],     // a phrase that runs on into the next paragraph
      [850, 'Arakhin 12a:2', 0, 1],
      [900],                            // the highlight comes off
      [950, 'Arakhin 12a:3', 0, 2],
    ],
    ...extra,
  };
}

async function openLiveShiur(page, list, { playerReadyAfter = 0 } = {}) {
  const served = { list, asked: 0 };
  await preparePage(page, { user: null });
  if (playerReadyAfter) await page.addInitScript((ms) => { window.__ytReadyAfter = ms; }, playerReadyAfter);
  await page.route('https://www.youtube.com/**', (route) => route.abort());
  await page.route('https://www.youtube.com/iframe_api*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: YT_STUB }));
  await page.route(/cdn\.jsdelivr\.net/, (route) => route.abort());
  await page.route('https://www.sefaria.org/**', (route) => route.abort());
  await page.route('**/api/daf-page**', (route) => route.fulfill({ status: 200, contentType: 'application/pdf', body: '%PDF-fake' }));
  await page.route('**/api/sefaria?**', (route) => {
    const ref = new URL(route.request().url()).searchParams.get('ref');
    const he = TEXT[ref];
    if (!he) return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ref, sectionRef: ref, heRef: ref, he, text: he.map(() => '') }) });
  });
  await page.route('**/api/get-results-file**', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') || '';
    if (/^video-links\/Hebrew-Arakhin-12[ab]\.json$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LIVE_LINK) });
    }
    // No alignment, no page map: a stream on the air has neither.
    return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
  });
  await page.route('**/api/live-positions?**', (route) => {
    served.asked += 1;
    const body = served.list || { status: 'absent', videoId: VIDEO_ID };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/watch/?ref=Arakhin%2012a%20(Hebrew)');
  await page.waitForFunction(() => window.__yt && state.videoSource?.liveBroadcast && state.segments.length > 0, null, { timeout: 20000 });
  return served;
}

const placeNow = (page) => page.evaluate(() => {
  window.dafLiveCaptions.__test.tick();
  const live = state.liveCaptions;
  const segment = live && state.segments[live.activeIndex];
  return {
    on: Boolean(live),
    active: state.activeIndex,
    ref: segment ? segment.ref : null,
    words: segment ? [segment.w0, segment.w1] : null,
    spans: live ? live.spans.map((span) => `${span.ref} ${span.w0}-${span.w1}`) : [],
    banner: document.getElementById('liveBroadcastBanner')?.textContent || '',
    plain: state.livePlainDaf,
  };
});
const playerAt = (page, seconds) => page.evaluate((t) => { window.__yt._time = t; }, seconds);

test.describe('a live shiur with a reader following its captions', () => {
  test('the highlight follows the reader by the player\'s own clock', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });

    // The paragraphs of every amud the shiur covers are on the page.
    const refs = await page.evaluate(() => state.segments.map((segment) => segment.ref));
    expect(refs).toEqual([
      'Arakhin 11b.1', 'Arakhin 11b.2', 'Arakhin 12a.1', 'Arakhin 12a.2', 'Arakhin 12a.3', 'Arakhin 12b.1',
    ]);

    // Before the reader joined: nothing is known, nothing is lit.
    await playerAt(page, 300);
    expect(await placeNow(page)).toMatchObject({ on: true, active: -1, ref: null });

    // The opening is on the amud before the one that was opened.
    await playerAt(page, 720);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 11b.2', words: [1, 3], active: 1 });
    await expect(page.locator('#liveBroadcastBanner')).toContainText('highlighted as they are read');
    // The loading message ("Words are not highlighted yet") is taken down.
    await expect(page.locator('#toast')).not.toHaveClass(/show/);
    await expect(page.locator('body')).toHaveClass(/has-live-captions/);

    await playerAt(page, 820);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4], active: 2 });
    // The paragraph that was active is whole again.
    expect(await page.evaluate(() => [state.segments[1].w0, state.segments[1].w1])).toEqual([0, 4]);

    // A phrase over two paragraphs: both are in the highlight.
    await playerAt(page, 860);
    expect(await placeNow(page)).toMatchObject({
      ref: 'Arakhin 12a.1', words: [5, 6], spans: ['Arakhin 12a.1 5-6', 'Arakhin 12a.2 0-1'],
    });

    // The highlight came off, and came back.
    await playerAt(page, 910);
    expect(await placeNow(page)).toMatchObject({ active: -1, ref: null });
    await playerAt(page, 960);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.3', words: [0, 2] });

    // A viewer who rewinds sees the place for where they are.
    await playerAt(page, 805);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4] });

    // Far past what the reader has read (it stopped): not left on a stale place.
    await playerAt(page, 1100);
    expect(await placeNow(page)).toMatchObject({ active: -1, ref: null });

    // It is still a live daf: a tap does not seek the stream.
    expect((await placeNow(page)).plain).toBe(true);
  });

  test('the text view shows the active words', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await playerAt(page, 820);
    await placeNow(page);
    const active = page.locator('.daf-segment.active');
    await expect(active).toHaveCount(1);
    await expect(active).toContainText('גימל');
    const background = await active.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('with no reader the daf stays plain, and it starts when one appears', async ({ page }) => {
    const served = await openLiveShiur(page, null);
    await expect(page.locator('#liveBroadcastBanner')).toContainText('Words are not highlighted');
    await expect.poll(() => served.asked).toBeGreaterThan(0);
    expect(await placeNow(page)).toMatchObject({ on: false, active: -1 });
    await expect(page.locator('body')).not.toHaveClass(/has-live-captions/);
    // A reader that has started but found nothing yet changes nothing.
    served.list = listFor({ positions: [], readFrom: null, readTo: null });
    await page.evaluate(() => { const w = window.dafLiveCaptions.__test.state(); clearTimeout(w.pollTimer); });
    await page.evaluate(() => window.dafLiveCaptions.__test.pollNow());
    expect(await placeNow(page)).toMatchObject({ on: false });
    served.list = listFor();
    await page.evaluate(() => window.dafLiveCaptions.__test.pollNow());
    await page.waitForFunction(() => { window.dafLiveCaptions.__test.tick(); return Boolean(state.liveCaptions); }, null, { timeout: 15000 });
    await playerAt(page, 820);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4] });
  });

  // On the real page the player takes a second or more to be ready, and
  // only then does state.videoSource name the stream. The first preview
  // against a real stream turned itself off in that second.
  test('it waits for a player that is slow to be ready', async ({ page }) => {
    await openLiveShiur(page, listFor(), { playerReadyAfter: 1500 });
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await playerAt(page, 820);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4] });
    // The amud being read is named, not the amud that was opened.
    await playerAt(page, 720);
    await placeNow(page);
    await expect(page.locator('#currentRef')).toHaveText('Arakhin 11b');
  });

  test('another video put in its place without a word turns it off', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await page.evaluate(() => { state.videoSource = { type: 'direct', url: 'https://example.com/a.mp4' }; window.dafLiveCaptions.__test.tick(); });
    expect(await page.evaluate(() => ({ live: state.liveCaptions, watching: window.dafLiveCaptions.__test.state() }))).toEqual({ live: null, watching: null });
  });

  test('leaving the stream turns it off', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await page.evaluate(() => syncLiveBroadcastChrome({ videoId: 'AAAAAAAAAAA' }, false));
    expect(await page.evaluate(() => ({ live: state.liveCaptions, watching: window.dafLiveCaptions.__test.state() }))).toEqual({ live: null, watching: null });
    await expect(page.locator('body')).not.toHaveClass(/has-live-captions/);
  });
});
