import { test, expect } from '@playwright/test';
import { preparePage, stubPrintedPage } from '../support/harness.mjs';

// Another maggid's recording (R' Sruly Bornstein, Lakewood Daf Yomi) plays through
// the same player under its own key prefix; and a TEST SHIUR -- the video the voice
// models are tuned on -- has numbered runs of both engines. Every reader is shown
// the run with the most daf words matched (or the one an admin chose for everyone);
// only an admin sees the two dropdowns to compare them.

const VIDEO = 'Zsy7oDUP6Pw';

function alignment(label, firstStart) {
  return {
    schema: 'dafsync-alignment-v2',
    dafRef: 'Bekhorot 2a',
    duration: 3000,
    generator: label === 'live' ? 'live-video.js' : 'voice_align.py',
    videoId: VIDEO,
    segments: [
      { ref: 'Bekhorot 2a:1', start: firstStart, end: firstStart + 20, he: 'משנה ראשונה', w0: 0, w1: 1, estimated: false },
      { ref: 'Bekhorot 2a:2', start: firstStart + 20, end: firstStart + 40, he: 'משנה שניה', w0: 0, w1: 1, estimated: true },
    ],
    wordTimeline: [{ start: firstStart, end: firstStart + 20, ref: 'Bekhorot 2a:1', w0: 0, w1: 1, heardText: label }],
  };
}
const RUNS = [
  { id: 'regular-1', engine: 'regular', number: 1, name: 'Regular #1 · 10 Oct 2026 · baseline', file: 'regular-1.json', summary: { placedWords: 412 } },
  { id: 'live-1', engine: 'live', number: 1, name: 'Live #1 · 10 Oct 2026 · baseline', file: 'live-1.json', summary: { placedWords: 284 } },
  { id: 'regular-2', engine: 'regular', number: 2, name: 'Regular #2 · 11 Oct 2026 · pending survives misses', file: 'regular-2.json', summary: { placedWords: 430 } },
];
const FILES = {
  'test-runs/Zsy7oDUP6Pw/index.json': { schema: 'dafsync-test-runs-v1', videoId: VIDEO, runs: RUNS },
  'test-runs/Zsy7oDUP6Pw/regular-1.json': alignment('regular', 100),
  'test-runs/Zsy7oDUP6Pw/regular-2.json': alignment('regular', 200),
  'test-runs/Zsy7oDUP6Pw/live-1.json': alignment('live', 300),
};

async function open(page, { url = '/player/?ref=Bekhorot%202a&maggid=bornstein', files = FILES } = {}) {
  const asked = [];
  await preparePage(page);
  await stubPrintedPage(page);
  await page.route('**/api/get-results-file?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    asked.push(path);
    if (path in files) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(files[path]) });
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found."}' });
  });
  await page.goto(url);
  await expect.poll(() => page.evaluate(() => typeof refreshTestRuns)).toBe('function');
  return asked;
}

// What the player does once a YouTube video is loaded, without needing YouTube.
// admin: what auth.js does once an admin's profile loads.
const showVideo = (page, videoId = VIDEO, { admin = true } = {}) => page.evaluate(async ({ id, asAdmin }) => {
  document.body.classList.toggle('is-admin', asAdmin);
  state.videoSource = { type: 'youtube', videoId: id, url: `https://www.youtube.com/watch?v=${id}`, label: 'Bechoros 2' };
  await refreshTestRuns(id);
}, { id: videoId, asAdmin: admin });

test.describe('Another maggid\'s recording', () => {
  test('?maggid=bornstein looks everything up under the Bornstein prefix', async ({ page }) => {
    const asked = await open(page, {
      files: { 'video-links/Bornstein-Bekhorot-2a.json': { type: 'youtube', videoId: 'Zsy7oDUP6Pw', url: `https://www.youtube.com/watch?v=${VIDEO}`, label: 'Bechoros 2', maggid: 'bornstein' } },
    });
    await expect.poll(() => asked.some((p) => p.startsWith('by-ref/Voice-Bornstein-Bekhorot-2a'))).toBe(true);
    expect(asked).toContain('by-ref/Bornstein-Bekhorot-2a.json');
    expect(asked).toContain('by-ref/Voice-Bornstein-Bekhorot-2a.json');
    expect(asked.filter((p) => /^(by-ref|video-links)\/(Voice-)?Bekhorot-/.test(p))).toEqual([]); // never the other maggid's keys
    expect(await page.evaluate(() => state.maggid)).toBe('bornstein');
    expect(await page.evaluate(() => document.getElementById('dafRef').value)).toBe('Bekhorot 2a (Bornstein)');
  });

  test('without it the keys are the default maggid\'s, as always', async ({ page }) => {
    const asked = await open(page, { url: '/player/?ref=Bekhorot%202a' });
    await expect.poll(() => asked.some((p) => p === 'by-ref/Voice-Bekhorot-2a.json')).toBe(true);
    expect(asked.filter((p) => p.includes('Bornstein'))).toEqual([]);
    expect(await page.evaluate(() => state.maggid)).toBeNull();
  });

  test('the ref helpers keep the maggid through every kind of ref the page builds', async ({ page }) => {
    await open(page, { url: '/player/' });
    const r = await page.evaluate(() => ({
      parsed: parseDafRef('Bekhorot 2a (Hebrew) (Bornstein)'),
      key: refKey('Bekhorot 2a (Bornstein)'),
      voiceKey: refKey('Bekhorot 2a (Bornstein)', { voice: true }),
      hebrewKey: refKey('Bekhorot 2a (Hebrew) (Bornstein)'),
      plainKey: refKey('Bekhorot 2a'),
      next: nextDafRef('Bekhorot 2a (Bornstein)'),
      prev: prevDafRef('Bekhorot 3a (Bornstein)'),
      canonical: canonicalDafRef('bekhorot 2a (bornstein)'),
      real: realDafRef('Bekhorot 2a (Bornstein)'),
      segment: normalizeDafParagraphRef('Bekhorot 2a (Bornstein):3'),
    }));
    expect(r.parsed).toMatchObject({ tractate: 'Bekhorot', daf: 2, amud: 'a', language: 'he', maggid: 'bornstein' });
    expect(r.key).toBe('Bornstein-Bekhorot-2a');
    expect(r.voiceKey).toBe('Voice-Bornstein-Bekhorot-2a');
    expect(r.hebrewKey).toBe('Bornstein-Hebrew-Bekhorot-2a');
    expect(r.plainKey).toBe('Bekhorot-2a');
    expect(r.next).toBe('Bekhorot 2b (Bornstein)');
    expect(r.prev).toBe('Bekhorot 2b (Bornstein)');
    expect(r.canonical).toBe('Bekhorot 2a (Bornstein)');
    expect(r.real).toBe('Bekhorot 2a');
    expect(r.segment).toBe('Bekhorot 2a.3');
  });
});

test.describe('Test shiur — one dropdown per engine, numbered runs', () => {
  test('a video with test runs shows both dropdowns, each listing only its own engine\'s runs, newest first', async ({ page }) => {
    await open(page);
    await expect(page.locator('#testRuns')).toBeHidden();
    await showVideo(page);
    await expect(page.locator('#testRuns')).toBeVisible();
    await expect(page.locator('#testRunRegularSelect option')).toHaveText([
      'Choose a regular engine alignment…',
      'Regular #2 · 11 Oct 2026 · pending survives misses — 430 words placed',
      'Regular #1 · 10 Oct 2026 · baseline — 412 words placed',
    ]);
    await expect(page.locator('#testRunLiveSelect option')).toHaveText([
      'Choose a live engine alignment…',
      'Live #1 · 10 Oct 2026 · baseline — 284 words placed',
    ]);
    // The run with the most daf words matched is the one shown, to everyone.
    await expect(page.locator('#testRunRegularSelect')).toHaveValue('regular-2');
    await expect(page.locator('#testRunNote')).toHaveText(
      'Everyone sees Regular #2 · 11 Oct 2026 · pending survives misses: the most daf words matched (430).');
  });

  test('only an admin sees the box; every reader is shown the run with the most daf words matched', async ({ page }) => {
    await open(page);
    await showVideo(page, VIDEO, { admin: false });
    await expect(page.locator('#testRuns')).toBeHidden();
    await expect.poll(() => page.evaluate(() => state.testRuns?.activeId)).toBe('regular-2');
    expect(await page.evaluate(() => Math.max(...state.segments.map((s) => s.start)))).toBe(220);
    // An admin's profile arriving later brings the box up.
    await page.evaluate(() => document.body.classList.add('is-admin'));
    await expect(page.locator('#testRuns')).toBeVisible();
  });

  test("an admin's choice is what everyone sees, until it is put back", async ({ page }) => {
    const settingsPosts = [];
    await open(page, { files: { ...FILES, 'settings.json': { shownTestRun: { [VIDEO]: 'live-1' } } } });
    await page.route('**/api/save-settings', async (route) => {
      settingsPosts.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    // A reader: the admin's choice, not the most words matched.
    await showVideo(page, VIDEO, { admin: false });
    await expect.poll(() => page.evaluate(() => state.testRuns?.activeId)).toBe('live-1');
    expect(await page.evaluate(() => Math.max(...state.segments.map((s) => s.start)))).toBe(320);
    // An admin previews another run; the note says what everyone sees.
    await showVideo(page);
    await expect(page.locator('#testRunNote')).toHaveText('Everyone sees Live #1 · 10 Oct 2026 · baseline: chosen by an admin.');
    await expect(page.locator('#testRunShowEveryone')).toBeHidden();
    await page.locator('#testRunRegularSelect').selectOption('regular-1');
    await expect(page.locator('#testRunNote')).toHaveText(
      'You are previewing Regular #1 · 10 Oct 2026 · baseline. Everyone sees Live #1 · 10 Oct 2026 · baseline: chosen by an admin.');
    // ...and makes it the one everyone sees.
    await page.locator('#testRunShowEveryone').click();
    await expect.poll(() => settingsPosts.length).toBe(1);
    expect(settingsPosts[0]).toEqual({ shownTestRunVideoId: VIDEO, shownTestRun: 'regular-1' });
    await expect(page.locator('#testRunNote')).toHaveText('Everyone sees Regular #1 · 10 Oct 2026 · baseline: chosen by an admin.');
    await expect(page.locator('#testRunShowEveryone')).toBeHidden();
    // Back to the automatic choice: the most daf words matched.
    await page.locator('#testRunAutomatic').click();
    await expect.poll(() => settingsPosts.length).toBe(2);
    expect(settingsPosts[1]).toEqual({ shownTestRunVideoId: VIDEO, shownTestRun: null });
    await expect.poll(() => page.evaluate(() => state.testRuns.activeId)).toBe('regular-2');
    await expect(page.locator('#testRunAutomatic')).toBeHidden();
  });

  test('the run with the most daf words matched wins over one that placed more words', async ({ page }) => {
    const runs = [
      { ...RUNS[0], summary: { placedWords: 978, matchedWords: 585 } },
      { ...RUNS[2], summary: { placedWords: 640, matchedWords: 697 } },
    ];
    await open(page, { files: { ...FILES, 'test-runs/Zsy7oDUP6Pw/index.json': { videoId: VIDEO, runs } } });
    await showVideo(page);
    await expect.poll(() => page.evaluate(() => state.testRuns?.activeId)).toBe('regular-2');
    await expect(page.locator('#testRunRegularSelect option')).toHaveText([
      'Choose a regular engine alignment…',
      'Regular #2 · 11 Oct 2026 · pending survives misses — 697 daf words matched',
      'Regular #1 · 10 Oct 2026 · baseline — 585 daf words matched',
    ]);
  });

  // R' Bornstein's Eruchin 2 (November 2026): placed on one straight path the
  // shiur matched 492 words; the older run, straightened after the fact, kept
  // 496 and was the one shown.
  test('of runs that matched all but the same number of daf words, the newest is shown', async ({ page }) => {
    const runs = [
      { ...RUNS[0], createdAt: '2026-11-19T10:17:26Z', summary: { matchedWords: 496 } },
      { ...RUNS[2], createdAt: '2026-11-19T17:44:44Z', summary: { matchedWords: 492 } },
    ];
    await open(page, { files: { ...FILES, 'test-runs/Zsy7oDUP6Pw/index.json': { videoId: VIDEO, runs } } });
    await showVideo(page);
    await expect.poll(() => page.evaluate(() => state.testRuns?.activeId)).toBe('regular-2');
    await expect(page.locator('#testRunNote')).toHaveText(
      'Everyone sees Regular #2 · 11 Oct 2026 · pending survives misses: the newest of the runs that matched the most daf words (492).');
    // A newer run that is clearly behind is not shown for being newer.
    await page.evaluate(() => {
      const [older, newer] = state.testRuns.runs;
      window.__shown = [shownTestRun([older, { ...newer, summary: { matchedWords: 480 } }]),
        shownTestRun([{ ...older, createdAt: '2026-11-20T00:00:00Z' }, newer]), shownTestRun([])];
    });
    expect(await page.evaluate(() => window.__shown)).toEqual([
      { id: 'regular-1', why: 'best' }, { id: 'regular-1', why: 'best' }, { id: null, why: null }]);
  });

  // Moshe synced twelve phrases of R' Bornstein's Temurah 7 by hand (December 2026).
  // They were published, and every reader was still shown the run without them.
  test('words synced by hand are what everyone sees, in the place of the run they were made on', async ({ page }) => {
    const runs = RUNS.map((run) => ({ ...run, jobId: `job-${run.id}` }));
    const files = { ...FILES,
      'test-runs/Zsy7oDUP6Pw/index.json': { videoId: VIDEO, runs },
      'by-ref/Voice-Bornstein-Bekhorot-2a.json': { ...alignment('by hand', 500), jobId: 'job-regular-1', manualSync: { count: 1 } } };
    const latest = () => page.evaluate(() => Math.max(...state.segments.map((s) => s.start)));
    const asked = await open(page, { files });
    await expect.poll(latest).toBe(520);
    await showVideo(page, VIDEO, { admin: false });
    await expect.poll(() => page.evaluate(() => state.testRuns?.activeId)).toBe('regular-1');
    expect(await latest()).toBe(520);
    expect(asked.filter((path) => /(regular|live)-\d/.test(path))).toEqual([]);
    // An admin can still look at another run, and come back.
    await showVideo(page);
    await expect(page.locator('#testRunNote')).toHaveText('Everyone sees Regular #1 · 10 Oct 2026 · baseline: with the words synced by hand.');
    await page.locator('#testRunRegularSelect').selectOption('regular-2');
    await expect.poll(latest).toBe(220);
    await page.locator('#testRunRegularSelect').selectOption('regular-1');
    await expect.poll(latest).toBe(520);
  });

  test('a hand sync made on none of the runs stays up, unless an admin chose a run', async ({ page }) => {
    const files = { ...FILES,
      'by-ref/Voice-Bornstein-Bekhorot-2a.json': { ...alignment('by hand', 500), jobId: 'another', manualSync: { count: 1 } } };
    const latest = () => page.evaluate(() => Math.max(...state.segments.map((s) => s.start)));
    await open(page, { files });
    await expect.poll(latest).toBe(520);
    await showVideo(page);
    await expect(page.locator('#testRunNote')).toHaveText('Everyone sees the published alignment, with the words synced by hand.');
    expect(await latest()).toBe(520);
    files['settings.json'] = { shownTestRun: { [VIDEO]: 'live-1' } };
    await showVideo(page);
    await expect.poll(latest).toBe(320);
  });

  test('picking a run loads that alignment; picking from the other dropdown swaps it, and the first resets', async ({ page }) => {
    await open(page);
    await showVideo(page);
    await page.locator('#testRunRegularSelect').selectOption('regular-1');
    await expect.poll(() => page.evaluate(() => state.testRuns.activeId)).toBe('regular-1');
    expect(await page.evaluate(() => state.segments.filter((s) => s.start > 0).map((s) => s.start))).toEqual([100, 120]);
    expect(await page.evaluate(() => state.wordTimeline[0].heardText)).toBe('regular');
    await expect(page.locator('#testRunNote')).toHaveText(
      'You are previewing Regular #1 · 10 Oct 2026 · baseline. Everyone sees Regular #2 · 11 Oct 2026 · pending survives misses: the most daf words matched (430).');

    await page.locator('#testRunLiveSelect').selectOption('live-1');
    await expect.poll(() => page.evaluate(() => state.testRuns.activeId)).toBe('live-1');
    expect(await page.evaluate(() => state.segments.filter((s) => s.start > 0).map((s) => s.start))).toEqual([300, 320]);
    await expect(page.locator('#testRunRegularSelect')).toHaveValue('');
    await expect(page.locator('#testRunLiveSelect')).toHaveValue('live-1');

    await page.locator('#testRunRegularSelect').selectOption('regular-2');
    await expect.poll(() => page.evaluate(() => Math.max(...state.segments.map((s) => s.start)))).toBe(220);
    await expect(page.locator('#testRunLiveSelect')).toHaveValue('');
  });

  test('the daf being read stays the maggid\'s own while runs are swapped', async ({ page }) => {
    await open(page);
    await showVideo(page);
    await page.locator('#testRunLiveSelect').selectOption('live-1');
    await expect.poll(() => page.evaluate(() => state.testRuns.activeId)).toBe('live-1');
    expect(await page.evaluate(() => state.dafRef)).toBe('Bekhorot 2a (Bornstein)');
  });

  test('a video without test runs shows no dropdowns, and moving to one hides them again', async ({ page }) => {
    await open(page);
    await showVideo(page, 'aaaaaaaaaaa');
    await expect(page.locator('#testRuns')).toBeHidden();
    await showVideo(page);
    await expect(page.locator('#testRuns')).toBeVisible();
    await showVideo(page, 'bbbbbbbbbbb');
    await expect(page.locator('#testRuns')).toBeHidden();
    expect(await page.evaluate(() => state.testRuns)).toBeNull();
  });

  test('an alignment that cannot be fetched says so and changes nothing', async ({ page }) => {
    const files = { ...FILES };
    delete files['test-runs/Zsy7oDUP6Pw/regular-2.json'];
    await open(page, { files });
    await showVideo(page);
    const before = await page.evaluate(() => state.segments.length);
    // The shown run (regular-2, the most words) could not be loaded: nothing changed, quietly.
    expect(await page.evaluate(() => state.testRuns.activeId)).toBeNull();
    await page.locator('#testRunRegularSelect').selectOption('regular-2');
    await expect(page.locator('.toast, #toast').first()).toContainText('Could not load that alignment');
    expect(await page.evaluate(() => state.segments.length)).toBe(before);
    expect(await page.evaluate(() => state.testRuns.activeId)).toBeNull();
    await expect(page.locator('#testRunRegularSelect')).toHaveValue('');
  });

  test('an engine with no runs yet has a disabled dropdown that says so', async ({ page }) => {
    const only = { ...FILES, 'test-runs/Zsy7oDUP6Pw/index.json': { videoId: VIDEO, runs: [RUNS[0]] } };
    await open(page, { files: only });
    await showVideo(page);
    await expect(page.locator('#testRunLiveSelect')).toBeDisabled();
    await expect(page.locator('#testRunLiveSelect option')).toHaveText(['No live engine runs yet']);
    await expect(page.locator('#testRunRegularSelect')).toBeEnabled();
  });
});
