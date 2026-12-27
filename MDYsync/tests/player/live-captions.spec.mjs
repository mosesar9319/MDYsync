import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';
import { buildDatabase, USERS } from '../fixtures/dataset.mjs';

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

async function openLiveShiur(page, list, { playerReadyAfter = 0, link = LIVE_LINK, user = null, learning = null } = {}) {
  const served = { list, asked: 0 };
  const db = buildDatabase();
  if (learning) db.learning = learning;
  await preparePage(page, { user, db });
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
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(link) });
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

  // A stream keeps what it has broadcast, and the list says when each place
  // was read: a tap on words already read goes back there.
  test('a tap on a paragraph already read takes the stream back to it', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await playerAt(page, 960);
    await placeNow(page);
    // The text view has paragraphs to tap: where the paragraph was first read.
    // (seekToSegment is what a click on a paragraph calls.)
    await page.evaluate(() => seekToSegment(2));          // Arakhin 12a.1, first read at 800
    expect(await page.evaluate(() => window.__yt._time)).toBe(800);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4] });
    // A paragraph the shiur has not reached: nothing moves, and it says why.
    await page.evaluate(() => seekToSegment(5));          // Arakhin 12b.1
    expect(await page.evaluate(() => window.__yt._time)).toBe(800);
    await expect(page.locator('#toast')).toContainText('has not been read yet');
  });

  test('a tap on a word goes to when that word was read', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await playerAt(page, 960);
    await placeNow(page);
    const tapWord = (ref, word) => page.evaluate(async ([r, w]) => { await seekToVilnaWord(r, w); return window.__yt._time; }, [ref, word]);
    expect(await tapWord('Arakhin 12a.1', 6)).toBe(850);
    expect(await tapWord('Arakhin 12a.1', 3)).toBe(800);
    // A word the captions never lit: the nearest words of its paragraph that were.
    expect(await tapWord('Arakhin 12a.1', 0)).toBe(800);
    expect(await tapWord('Arakhin 12a.2', 4)).toBe(850);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [5, 6] });

    // The printed page: the word under the finger, not the paragraph around it.
    await page.evaluate(() => {
      state.vilnaPageMap = { wordBoxes: [
        { ref: 'Arakhin 12a.1', wordIndex: 3, x: 0.10, y: 0.10, w: 0.10, h: 0.05 },
        { ref: 'Arakhin 12a.3', wordIndex: 1, x: 0.60, y: 0.50, w: 0.10, h: 0.05 },
      ] };
      const canvas = document.getElementById('vilnaPageCanvas');
      Object.assign(canvas.style, { display: 'block', position: 'fixed', left: '0px', top: '0px', width: '200px', height: '400px', zIndex: '99999' });
      window.__clickPage = (fx, fy) => {
        // This test page is on the text view, which hides the printed page
        // again each time it draws. And the canvas is measured where it
        // really is: an ancestor with a transform moves a fixed box.
        canvas.hidden = false;
        const rect = canvas.getBoundingClientRect();
        canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + fx * rect.width, clientY: rect.top + fy * rect.height }));
      };
    });
    await page.evaluate(() => window.__clickPage(0.65, 0.525));
    expect(await page.evaluate(() => window.__yt._time)).toBe(950);
    await page.evaluate(() => window.__clickPage(0.15, 0.125));
    expect(await page.evaluate(() => window.__yt._time)).toBe(800);
  });

  test('Back to live is offered once the viewer is well behind, and goes to where the shiur is', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    const button = page.locator('#liveCaptionsBackToLive');
    // At the live edge a viewer is some 20 seconds behind the reader: no button.
    await playerAt(page, 980);
    await placeNow(page);
    await expect(button).toBeHidden();
    // They tap a line read five minutes ago.
    await page.evaluate(() => seekToSegment(1));          // Arakhin 11b.2, read at 700
    await placeNow(page);
    await expect(button).toBeVisible();
    await button.click();
    expect(await page.evaluate(() => window.__yt._time)).toBe(1000);
    await expect(button).toBeHidden();
    // A stream that is over has no "now" to go back to.
    await page.evaluate(() => {
      const watching = window.dafLiveCaptions.__test.state();
      watching.document = { ...watching.document, status: 'ended' };
      window.__yt._time = 700;
      window.dafLiveCaptions.__test.tick();
    });
    await expect(button).toBeHidden();
  });

  test('the list answers when words were first read', async ({ page }) => {
    await openLiveShiur(page, listFor());
    const answers = await page.evaluate((list) => {
      const { firstReadAt, isBehindLive } = window.LiveCaptions;
      const again = { ...list, positions: [...list.positions, [960, 'Arakhin 12a:1', 2, 4]] };   // read again later
      return {
        paragraph: firstReadAt(list, 'Arakhin 12a.1', null),
        word: firstReadAt(list, 'Arakhin 12a.1', 6),
        colon: firstReadAt(list, 'Arakhin 12a:3', 1),
        firstOfTwo: firstReadAt(again, 'Arakhin 12a.1', 3),
        unread: firstReadAt(list, 'Arakhin 12b.1', 0),
        nothing: firstReadAt(null, 'Arakhin 12a.1', 0),
        behind: [isBehindLive(list, 900), isBehindLive(list, 970), isBehindLive({ ...list, status: 'ended' }, 100)],
      };
    }, listFor());
    expect(answers).toEqual({ paragraph: 800, word: 850, colon: 950, firstOfTwo: 800, unread: null, nothing: null, behind: [true, false, false] });
  });

  test('leaving the stream turns it off', async ({ page }) => {
    await openLiveShiur(page, listFor());
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await page.evaluate(() => syncLiveBroadcastChrome({ videoId: 'AAAAAAAAAAA' }, false));
    expect(await page.evaluate(() => ({ live: state.liveCaptions, watching: window.dafLiveCaptions.__test.state() }))).toEqual({ live: null, watching: null });
    await expect(page.locator('body')).not.toHaveClass(/has-live-captions/);
  });

  // Between the end of the stream and its own sync (the caption job, which
  // takes most of an hour) the recording is followed from the live list.
  const FINISHED_LINK = { ...LIVE_LINK, liveStatus: 'finished', durationSeconds: 3600, actualEndTime: '2026-11-28T20:48:00Z' };

  test('the finished recording is highlighted from the live list', async ({ page }) => {
    // A reader that was cut off never said "ended". It is still over.
    const served = await openLiveShiur(page, listFor(), { link: FINISHED_LINK });
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await playerAt(page, 820);
    expect(await placeNow(page)).toMatchObject({ ref: 'Arakhin 12a.1', words: [2, 4] });
    await expect(page.locator('#liveBroadcastBanner')).toContainText('as they were read during the live shiur');
    await expect(page.locator('#liveCaptionsBackToLive')).toHaveCount(0);
    // The list is complete: it is asked for once.
    await page.waitForTimeout(4500);
    expect(served.asked).toBe(1);
  });

  test('a finished recording no reader followed stays plain', async ({ page }) => {
    await openLiveShiur(page, null, { link: FINISHED_LINK });
    await expect(page.locator('#liveBroadcastBanner')).toContainText('Words are not highlighted until');
    expect(await placeNow(page)).toMatchObject({ on: false, active: -1 });
  });
});

// The Daf Yomi tracker (learning-tracker.js) on a live shiur. Its page has the
// daf's lines but no times for them, so it goes by the recording.
test.describe('What was heard of a live shiur', () => {
  const FINISHED_LINK = { ...LIVE_LINK, liveStatus: 'finished', durationSeconds: 3600, actualEndTime: '2026-11-28T20:48:00Z' };
  const KEY = 'default:he:regular:Arakhin:12';

  // Plays from one moment to another, a second at a time, as the tracker sees it.
  const play = (page, from, to, playerState = 1) => page.evaluate(async ([a, b, end]) => {
    window.isPaused = () => false;
    for (let t = a; t <= b; t += 1) {
      window.getCurrentTime = () => t;
      window.dafLearningTracker.tick();
      if (t === a) await new Promise((done) => setTimeout(done, 50));     // the row's earlier stretches are read
    }
    window.__yt._state = end;
    window.isPaused = () => true;
    window.dafLearningTracker.tick();
    await new Promise((done) => setTimeout(done, 50));
    return window.__DAFSYNC_TEST_DB__.learning;
  }, [from, to, playerState]);

  test('the recording heard to its end is finished; a few minutes of it are not', async ({ page }) => {
    await openLiveShiur(page, listFor({ status: 'ended' }), { link: FINISHED_LINK, user: USERS.ordinary, learning: [] });
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    let rows = await play(page, 0, 300);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ shiur_key: KEY, finished: false, heard: {}, reads: {}, words: {}, duration_seconds: 3600 });
    rows = await play(page, 301, 3590);
    expect(rows[0]).toMatchObject({ shiur_key: KEY, finished: true, heard: {}, reads: {}, words: {} });
    expect(rows[0].finished_at).toBeTruthy();
  });

  test('on the air, all there is so far is not the whole shiur; when it ends, it is', async ({ page }) => {
    await openLiveShiur(page, listFor(), { user: USERS.ordinary, learning: [] });
    await page.waitForFunction(() => Boolean(state.liveCaptions), null, { timeout: 15000 });
    await page.evaluate(() => { window.__yt._duration = 600; });
    let rows = await play(page, 0, 598);
    expect(rows[0]).toMatchObject({ finished: false, duration_seconds: null });
    await page.evaluate(() => { window.__yt._duration = 1200; });
    rows = await play(page, 599, 1199, 0);
    expect(rows[0]).toMatchObject({ finished: true, duration_seconds: 1200 });
  });

  test('a shiur once finished stays finished when it is opened again', async ({ page }) => {
    // Finished live, and now the recording in its place is a longer one.
    const row = { user_id: USERS.ordinary.id, shiur_key: KEY, variant: 'regular', tractate: 'Arakhin', daf: 12, ranges: [[0, 2000]], heard: {}, reads: {}, words: {}, finished: true, finished_at: '2026-11-28T20:50:00Z' };
    await openLiveShiur(page, listFor({ status: 'ended' }), { link: FINISHED_LINK, user: USERS.ordinary, learning: [row] });
    const rows = await play(page, 0, 40);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ finished: true, finished_at: '2026-11-28T20:50:00Z', heard: {}, reads: {} });
  });
});
