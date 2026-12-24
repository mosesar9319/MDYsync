import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { preparePage, stubPrintedPage } from '../support/harness.mjs';
import { buildDatabase, USERS } from '../fixtures/dataset.mjs';

// A shiur goes on from where it was left (account-features.js). A phone drops
// the page while another app is open or its screen is off, and loads it afresh
// on the way back: the reader's place has to outlive that, and what the fresh
// page saves in its first seconds must not wipe it.

const VIDEO = 'Zsy7oDUP6Pw';
const LENGTH = 3000;
const FILES = {
  'by-ref/Bekhorot-2a.json': {
    schema: 'dafsync-alignment-v2', dafRef: 'Bekhorot 2a', duration: LENGTH, videoId: VIDEO,
    segments: [
      { ref: 'Bekhorot 2a:1', start: 100, end: 400, he: 'משנה ראשונה', w0: 0, w1: 1, estimated: false },
      { ref: 'Bekhorot 2a:2', start: 400, end: 900, he: 'משנה שניה', w0: 0, w1: 1, estimated: false },
    ],
  },
  'video-links/Bekhorot-2a.json': { type: 'youtube', videoId: VIDEO, url: `https://www.youtube.com/watch?v=${VIDEO}`, label: 'Bechoros 2' },
};

// A stand-in for YouTube's player: it goes where it is sent, and stays there.
const YOUTUBE = `
  window.YT = window.YT || {};
  window.YT.Player = function (id, options) {
    const self = {
      _time: 0, _state: 5, seeks: [],
      seekTo(time) { self._time = Number(time) || 0; self.seeks.push(self._time); },
      getCurrentTime() { return self._time; }, getDuration() { return ${LENGTH}; },
      getPlayerState() { return self._state; }, cueVideoById() { self._time = 0; self._state = 5; }, loadVideoById() {},
      playVideo() { self._state = 1; options.events.onStateChange({ data: 1, target: self }); },
      pauseVideo() { self._state = 2; options.events.onStateChange({ data: 2, target: self }); },
      mute() {}, unMute() {}, isMuted() { return false; }, setVolume() {}, getVolume() { return 100; },
      setPlaybackRate() {}, getPlaybackRate() { return 1; }, getVideoLoadedFraction() { return 1; },
      getAvailableQualityLevels() { return []; }, getVideoData() { return { video_id: '${VIDEO}' }; },
      getIframe() { return document.getElementById(id); }, addEventListener() {}, destroy() {},
    };
    window.__yt = self;
    setTimeout(() => options.events.onReady({ target: self }), 0);
    return self;
  };
  if (typeof window.onYouTubeIframeAPIReady === 'function') window.onYouTubeIframeAPIReady();
`;

const accountRow = (seconds, updatedAt = new Date().toISOString()) => ({
  user_id: USERS.ordinary.id, ref_key: 'Bekhorot-2a', variant: 'regular', ref_display: 'Bekhorot 2a',
  position_seconds: seconds, duration_seconds: LENGTH, updated_at: updatedAt,
});

async function open(page, { user = USERS.ordinary, progress = [], sessionDelayMs = 0, query = '' } = {}) {
  const db = buildDatabase();
  db.progress = progress;
  await preparePage(page, { user, db, control: { sessionDelayMs } });
  await stubPrintedPage(page);
  await page.route('**/api/get-results-file?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path in FILES) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FILES[path]) });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found."}' });
  });
  await page.route('https://www.youtube.com/**', (route) => route.abort());
  await page.route('https://www.youtube.com/iframe_api*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: YOUTUBE }));
  await page.goto(`/player/?ref=Bekhorot%202a${query}`);
  await loaded(page);
}

const loaded = (page) => page.waitForFunction((id) => window.__yt && state.videoSource?.videoId === id, VIDEO);
const at = (page) => page.evaluate(() => Math.round(window.__yt._time));
const saved = (page) => page.evaluate(() => window.__DAFSYNC_TEST_DB__.progress.map((row) => Math.round(row.position_seconds)));
const listenTo = (page, seconds) => page.evaluate((time) => { state.pendingSeek = null; window.__yt._time = time; }, seconds);
// What the browser says when the screen goes off or another app is opened, and on the way back.
const setHidden = (page, hidden) => page.evaluate((value) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

test.describe('A shiur keeps its place', () => {
  test('a sign-in that is read late still brings the shiur back to its place', async ({ page }) => {
    await open(page, { progress: [accountRow(1700)], sessionDelayMs: 2500 });
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(1700);
  });

  test('pressing Play before the place is known does not lose it', async ({ page }) => {
    await open(page, { progress: [accountRow(1700)], sessionDelayMs: 2500 });
    await page.evaluate(() => { state.wantPlaying = true; window.__yt.playVideo(); });
    await listenTo(page, 6);
    await setHidden(page, true);
    await setHidden(page, false);
    expect(await saved(page)).toEqual([1700]);
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(1700);
  });

  test('a page the phone dropped comes back where it was, though its last save never arrived', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(800);   // long enough for the account to say it has no place yet
    await listenTo(page, 1234);
    await setHidden(page, true);
    await page.reload();   // the test's database starts empty again
    await loaded(page);
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(1234);
    await setHidden(page, true);
    await expect.poll(() => saved(page)).toEqual([1234]);
  });

  test('the moment a link named does not come back after the shiur went on from it', async ({ page }) => {
    await open(page, { query: '&t=300' });
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(300);
    await page.waitForTimeout(600);
    await listenTo(page, 1234);
    await setHidden(page, true);
    await page.reload();
    await loaded(page);
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(1234);
  });

  test('a link that names a moment opens there, whatever was saved', async ({ page }) => {
    await open(page, { progress: [accountRow(1700)], query: '&t=300' });
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(300);
    await page.waitForTimeout(2500);
    expect(await at(page)).toBe(300);
  });

  test('a player that went back to the start while the screen was off is sent to its place', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(1500);
    await listenTo(page, 900);
    await setHidden(page, true);
    await listenTo(page, 0);
    await setHidden(page, false);
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(900);
    expect(await saved(page)).toEqual([900]);
  });

  test('a reader who goes back to the start stays there', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(1500);
    await listenTo(page, 900);
    await page.evaluate(() => seek(0));
    await page.waitForTimeout(600);
    await setHidden(page, true);
    await setHidden(page, false);
    await page.waitForTimeout(1500);
    expect(await at(page)).toBe(0);
  });

  test('another device got further: its place wins', async ({ page }) => {
    await open(page, { user: null });
    await listenTo(page, 400);
    await setHidden(page, true);
    await page.goto('about:blank');
    await open(page, { progress: [accountRow(1700, new Date(Date.now() + 60000).toISOString())] });
    await expect.poll(() => at(page), { timeout: 12000 }).toBe(1700);
  });

  test('a shiur heard to its end starts over', async ({ page }) => {
    await open(page, { progress: [accountRow(LENGTH - 5)] });
    await page.waitForTimeout(2500);
    expect(await at(page)).toBe(0);
  });
});

test.describe('A shiur from MDY’s own server keeps its place', () => {
  // Five minutes of a plain picture: long enough to have a middle.
  const CLIP = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'mdy-shiur-5min.webm'));
  const alignment = {
    ...FILES['by-ref/Bekhorot-2a.json'], duration: 300,
    segments: [{ ref: 'Bekhorot 2a:1', start: 10, end: 280, he: 'משנה ראשונה', w0: 0, w1: 1, estimated: false }],
  };

  async function openMdy(page) {
    await preparePage(page, { user: USERS.ordinary, videoSource: null, control: { sessionDelayMs: 1500 } });
    await stubPrintedPage(page);
    await page.route(/^https:\/\/cdn\.mdydaf\.com\//, (route) => {
      if (route.request().url().endsWith('.png')) return route.fulfill({ status: 404, body: '' });
      const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
      const start = Number(range?.[1] || 0);
      const end = range?.[2] ? Math.min(Number(range[2]), CLIP.length - 1) : CLIP.length - 1;
      return route.fulfill({
        status: range ? 206 : 200, contentType: 'video/webm', body: CLIP.subarray(start, end + 1),
        headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${CLIP.length}` } : {}) },
      });
    });
    await page.route('**/api/get-results-file?*', (route) => {
      const path = new URL(route.request().url()).searchParams.get('path');
      const body = path === 'by-ref/Bekhorot-2a.json' ? alignment : FILES[path];
      return route.fulfill({ status: body ? 200 : 404, contentType: 'application/json', body: JSON.stringify(body || { error: 'Not found.' }) });
    });
    await page.goto('/player/?ref=Bekhorot%202a');
    await ready(page);
  }
  const ready = (page) => page.waitForFunction(() => state.mdyPlayback && document.getElementById('video').readyState >= 1);
  const clock = (page) => page.evaluate(() => Math.round(document.getElementById('video').currentTime));

  test('through a dropped page', async ({ page }) => {
    await openMdy(page);
    await page.waitForTimeout(2500);
    await page.evaluate(() => { state.pendingSeek = null; document.getElementById('video').currentTime = 170; });
    await expect.poll(() => clock(page)).toBe(170);
    await setHidden(page, true);
    await page.reload();
    await ready(page);
    await expect.poll(() => clock(page), { timeout: 12000 }).toBe(170);
  });

  test('when the phone empties the player while its screen is off', async ({ page }) => {
    await openMdy(page);
    await page.waitForTimeout(2500);
    await page.evaluate(() => { state.pendingSeek = null; document.getElementById('video').currentTime = 170; });
    await expect.poll(() => clock(page)).toBe(170);
    await setHidden(page, true);
    await page.evaluate(() => document.getElementById('video').load());
    await expect.poll(() => clock(page)).toBe(0);
    await setHidden(page, false);
    await expect.poll(() => clock(page), { timeout: 12000 }).toBe(170);
  });
});
