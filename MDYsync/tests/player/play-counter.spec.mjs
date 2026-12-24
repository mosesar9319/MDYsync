import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';
import { USERS } from '../fixtures/dataset.mjs';

// The play counter (play-counter.js): a shiur listened to for 30 seconds is a
// play, reported through record_play and topped up with how long it ran.
// What the database then does with a report is tested in
// supabase/tests/shiur_plays.sql.

const VIDEO = 'Zsy7oDUP6Pw';
const FILES = {
  'by-ref/Chullin-89a.json': {
    schema: 'dafsync-alignment-v2', dafRef: 'Chullin 89a', duration: 400, videoId: VIDEO,
    segments: [{ ref: 'Chullin 89a:1', start: 100, end: 105, he: 'מילים של הדף', w0: 0, w1: 2, estimated: false }],
  },
  'video-links/Chullin-89a.json': { type: 'youtube', videoId: VIDEO, url: `https://www.youtube.com/watch?v=${VIDEO}`, label: 'Chullin 89' },
};

const answerFiles = (page) => page.route('**/api/get-results-file?*', (route) => {
  const path = new URL(route.request().url()).searchParams.get('path');
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(path in FILES ? FILES[path] : null) });
});

// Opens the shiur as a visitor's own browser would: Playwright's is marked as
// driven by a program, which the counter leaves out (see the last test).
async function open(page, { user = null, person = true, path = '/player/?ref=Chullin%2089a', shiur = true } = {}) {
  await preparePage(page, { user });
  await answerFiles(page);
  if (person) await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));
  await page.goto(path);
  await page.waitForFunction((on) => typeof state !== 'undefined' && (!on || state.videoSource?.videoId) && window.dafPlayCounter, shiur);
  // The clock is the test's: the counter's own timer is stopped.
  await page.evaluate(() => {
    clearInterval(window.dafPlayCounter.timer);
    window.__wall = 1000000;
    window.isPaused = () => true;
    window.getDuration = () => 400;
  });
}

// Plays the shiur from one moment to another, a second at a time.
const play = (page, from, to) => page.evaluate(([a, b]) => {
  window.isPaused = () => false;
  for (let t = a; t <= b; t += 1) {
    window.getCurrentTime = () => t;
    window.__wall += 1000;
    window.dafPlayCounter.tick(window.__wall);
  }
  window.isPaused = () => true;
}, [from, to]);

const reports = (page) => page.evaluate(() => (window.__DAFSYNC_TEST_CALLS__ || []).filter((call) => call.rpc === 'record_play').map((call) => call.params));

test.describe('The play counter', () => {
  test('30 seconds of listening is a play, topped up once a minute', async ({ page }) => {
    await open(page);
    // 29 seconds: a look, not a play.
    await play(page, 100, 129);
    expect(await reports(page)).toHaveLength(0);
    // The 30th second.
    await play(page, 130, 131);
    let sent = await reports(page);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      p_maggid: 'stefansky', p_tractate: 'Chullin', p_daf: 89, p_language: 'en', p_variant: 'regular',
      p_video_id: VIDEO, p_kind: 'recorded', p_source: 'youtube', p_audio: false, p_page: 'player',
      p_seconds: 30, p_furthest: 130, p_duration: 400,
    });
    expect(sent[0].p_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(sent[0].p_viewer).toMatch(/^[a-f0-9]{16}$/);
    // Nothing more for a minute, then the same row with more seconds.
    await play(page, 132, 189);
    expect(await reports(page)).toHaveLength(1);
    await play(page, 190, 191);
    sent = await reports(page);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ p_id: sent[0].p_id, p_seconds: 90, p_furthest: 190, p_viewer: sent[0].p_viewer });
  });

  test('a jump with the seek bar is not listening, and a pause sends what was heard', async ({ page }) => {
    await open(page);
    await play(page, 10, 50);
    // A jump ahead of four minutes, then twenty seconds more; the pause at the end reports.
    await play(page, 290, 310);
    await page.evaluate(() => window.dafPlayCounter.tick(window.__wall += 1000));
    const sent = await reports(page);
    expect(sent.at(-1)).toMatchObject({ p_seconds: 60, p_furthest: 310 });
    // Paused: nothing more, however long the page stays open.
    await page.evaluate(() => { for (let i = 0; i < 300; i += 1) window.dafPlayCounter.tick(window.__wall += 1000); });
    expect(await reports(page)).toHaveLength(sent.length);
  });

  test('a phone asleep with the shiur playing: the minutes it played are counted, not the minutes it was stopped', async ({ page }) => {
    await open(page);
    await play(page, 0, 5);
    // Ten minutes on, the shiur ten minutes further: it played.
    await page.evaluate(() => {
      window.isPaused = () => false;
      window.getCurrentTime = () => 305;
      window.dafPlayCounter.tick(window.__wall += 300000);
    });
    expect((await reports(page)).at(-1)).toMatchObject({ p_seconds: 305 });
    // Ten minutes on, the shiur two seconds further: it was stopped.
    await page.evaluate(() => {
      window.getCurrentTime = () => 307;
      window.dafPlayCounter.tick(window.__wall += 600000);
      window.dafPlayCounter.report(window.__wall);
    });
    expect((await reports(page)).at(-1)).toMatchObject({ p_seconds: 310 });
  });

  test("where it plays from: MDY's server, its mp3, Lakewood's, a livestream", async ({ page }) => {
    await open(page);
    // The first report of a shiur put on by hand.
    const first = async (videoId, change) => {
      await page.evaluate(change, videoId);
      await play(page, 0, 31);
      return (await reports(page)).find((row) => row.p_video_id === videoId);
    };
    expect(await first('mdyServer01', (id) => { state.playerType = 'html5'; state.mdyPlayback = { quality: '720' }; state.videoSource = { type: 'youtube', videoId: id }; }))
      .toMatchObject({ p_source: 'mdy', p_audio: false, p_kind: 'recorded' });
    expect(await first('mdyServer02', (id) => { state.mdyPlayback = { quality: 'audio' }; state.videoSource = { type: 'youtube', videoId: id }; }))
      .toMatchObject({ p_source: 'mdy', p_audio: true });
    expect(await first('mdyServer03', (id) => {
      state.dafRef = 'Chullin 89a (Hebrew) (Chazarah Daf)';
      state.videoSource = { type: 'youtube', videoId: id };
    })).toMatchObject({ p_language: 'he', p_variant: 'chazarah', p_maggid: 'stefansky' });
    expect(await first('L4321', (id) => {
      state.dafRef = 'Chullin 89a (Bornstein)';
      state.videoSource = { type: 'lakewood', videoId: id };
    })).toMatchObject({ p_maggid: 'bornstein', p_source: 'lakewood', p_audio: true });
    expect(await first('liveStream1', (id) => {
      state.dafRef = 'Chullin 89a';
      state.playerType = 'youtube';
      state.mdyPlayback = null;
      state.videoSource = { type: 'youtube', videoId: id, liveBroadcast: true, liveStatus: 'live' };
    })).toMatchObject({ p_kind: 'live', p_source: 'youtube', p_furthest: null, p_duration: null });
    expect(await first('liveStream2', (id) => { state.videoSource = { type: 'youtube', videoId: id, liveBroadcast: true, liveStatus: 'finished' }; }))
      .toMatchObject({ p_kind: 'live_replay', p_duration: 400 });
  });

  test('each shiur is its own play, and going back to one carries it on', async ({ page }) => {
    await open(page);
    await play(page, 0, 40);
    await page.evaluate(() => { state.videoSource = { ...state.videoSource, videoId: 'anotherOne1' }; });
    await play(page, 0, 40);
    await page.evaluate((id) => { state.videoSource = { ...state.videoSource, videoId: id }; }, VIDEO);
    await play(page, 41, 141);
    const sent = await reports(page);
    const ids = [...new Set(sent.map((row) => row.p_id))];
    expect(ids).toHaveLength(2);
    expect(sent.filter((row) => row.p_video_id === 'anotherOne1').every((row) => row.p_id === ids[1])).toBe(true);
    const back = sent.filter((row) => row.p_video_id === VIDEO).at(-1);
    expect(back.p_id).toBe(ids[0]);
    expect(back.p_seconds).toBeGreaterThan(100);
  });

  test('a reload carries on the same play', async ({ page }) => {
    await open(page);
    await play(page, 0, 45);
    const before = (await reports(page)).at(-1);
    expect(before.p_seconds).toBe(30);
    // Leaving the page sends the 15 seconds since.
    await page.reload();
    await page.waitForFunction(() => typeof state !== 'undefined' && state.videoSource?.videoId && window.dafPlayCounter);
    await page.evaluate(() => {
      clearInterval(window.dafPlayCounter.timer);
      window.__wall = 5000000;
      window.getDuration = () => 400;
    });
    await play(page, 45, 60);
    await page.evaluate(() => window.dafPlayCounter.tick(window.__wall += 1000));
    const after = (await reports(page)).at(-1);
    expect(after.p_id).toBe(before.p_id);
    expect(after.p_seconds).toBe(60);
    expect(after.p_viewer).toBe(before.p_viewer);
  });

  test("the visitor's own file is not a published shiur, and is not counted", async ({ page }) => {
    await open(page);
    await page.evaluate(() => { state.playerType = 'html5'; state.videoSource = { type: 'local', fileName: 'shiur.mp4', label: 'Local file' }; });
    await play(page, 0, 120);
    await page.evaluate(() => { state.videoSource = { type: 'direct', url: 'https://example.test/shiur.mp4', label: 'Direct link' }; });
    await play(page, 0, 120);
    expect(await reports(page)).toHaveLength(0);
  });

  test('a signed-in learner is counted like anyone else, with nothing of the account sent', async ({ page }) => {
    await open(page, { user: USERS.ordinary });
    await play(page, 0, 31);
    const sent = await reports(page);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).not.toContain(USERS.ordinary.id);
    expect(Object.keys(sent[0]).sort()).toEqual(['p_audio', 'p_daf', 'p_device', 'p_duration', 'p_furthest', 'p_id', 'p_kind', 'p_language',
      'p_maggid', 'p_page', 'p_seconds', 'p_source', 'p_tractate', 'p_variant', 'p_video_id', 'p_viewer']);
  });

  test("an admin's listening is not counted", async ({ page }) => {
    await open(page, { user: USERS.admin });
    await page.waitForFunction(() => window.DafSyncAuth.isAdmin());
    await play(page, 0, 200);
    expect(await reports(page)).toHaveLength(0);
  });

  test('a play the database refuses is not sent again; one that failed to arrive is', async ({ page }) => {
    await open(page);
    await page.evaluate(() => { window.__DAFSYNC_TEST_CONTROL__.rpc = { record_play: () => ({ data: null, error: { code: 'XX000', message: 'down' } }) }; });
    await play(page, 0, 31);
    expect(await reports(page)).toHaveLength(1);
    // Did not arrive: tried again a minute later.
    await play(page, 32, 95);
    expect(await reports(page)).toHaveLength(2);
    // Refused as not a play: left alone from then on.
    await page.evaluate(() => { window.__DAFSYNC_TEST_CONTROL__.rpc = { record_play: () => ({ data: null, error: { code: '22023', message: 'not a play' } }) }; });
    await play(page, 96, 160);
    expect(await reports(page)).toHaveLength(3);
    await play(page, 161, 399);
    expect(await reports(page)).toHaveLength(3);
  });

  test('the Interactive Daf page counts too, as its own page', async ({ page }) => {
    // That page is the book on its own until a shiur is chosen from a word's menu.
    await open(page, { path: '/browse/?ref=Chullin%2089a', shiur: false });
    await play(page, 0, 60);
    expect(await reports(page)).toHaveLength(0);
    await page.evaluate((id) => { state.dafRef = 'Chullin 89a'; state.playerType = 'youtube'; state.videoSource = { type: 'youtube', videoId: id }; }, VIDEO);
    await play(page, 0, 31);
    const sent = await reports(page);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ p_page: 'browse', p_video_id: VIDEO, p_tractate: 'Chullin', p_daf: 89 });
  });

  test('a play says what kind of device it is on, in one of seven words and nothing finer', async ({ page }) => {
    await open(page);
    const kinds = await page.evaluate(() => {
      const kind = (userAgent, maxTouchPoints = 0) => window.dafPlayCounter.deviceKind({ userAgent, maxTouchPoints });
      return [
        kind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 5),
        kind('Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1', 5),
        // An iPad of today says it is a Mac; a Mac has no touch screen.
        kind('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 5),
        kind('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 0),
        kind('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 5),
        kind('Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 5),
        kind('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 10),
        kind('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
        kind(''),
        kind(undefined),
      ];
    });
    expect(kinds).toEqual(['iphone', 'ipad', 'ipad', 'mac', 'android_phone', 'android_tablet', 'windows', 'other', 'other', 'other']);

    await play(page, 0, 31);
    const sent = await reports(page);
    expect(sent).toHaveLength(1);
    expect(['iphone', 'ipad', 'android_phone', 'android_tablet', 'windows', 'mac', 'other']).toContain(sent[0].p_device);
    // The browser's own description of itself is not what is sent.
    expect(JSON.stringify(sent[0])).not.toMatch(/Mozilla|AppleWebKit|Chrome\//);
  });

  test('a database that has not learned to take the device is sent the play without it', async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__DAFSYNC_TEST_CONTROL__.rpc = {
        record_play: (params) => ('p_device' in params
          ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.record_play(...) in the schema cache' } }
          : { data: null, error: null }),
      };
    });
    await play(page, 0, 31);
    let sent = await reports(page);
    // Asked with the device, refused, and asked again at once without it.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toHaveProperty('p_device');
    expect(sent[1]).not.toHaveProperty('p_device');
    expect(sent[1].p_id).toBe(sent[0].p_id);
    expect(sent[1].p_seconds).toBeGreaterThanOrEqual(sent[0].p_seconds);
    // From then on, without.
    await play(page, 32, 95);
    sent = await reports(page);
    expect(sent).toHaveLength(3);
    expect(sent[2]).not.toHaveProperty('p_device');
  });

  test('a browser driven by a program is not counted', async ({ page }) => {
    await open(page, { person: false });
    await play(page, 0, 200);
    expect(await reports(page)).toHaveLength(0);
  });
});
