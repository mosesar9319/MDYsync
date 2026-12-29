import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';
import { sessionFor, USERS } from '../fixtures/dataset.mjs';
import { NAME, alignment } from '../fixtures/sync-alignment.mjs';

// The sync dashboard (studio/sync/): what it shows of one shiur, and that a
// change is a draft until Publish sends it.
//
// Not proved here: what a change does to the published files, and who may
// publish. Those are tests/functions/sync-report.test.mjs and
// save-manual-syncs.test.mjs.

// YouTube's player, standing in: it keeps time and plays nothing.
const YOUTUBE = `window.YT = { Player: function (host, { events }) {
  const frame = document.createElement('iframe'); host.replaceWith(frame);
  let at = 0; let state = 5;
  Object.assign(this, { getIframe: () => frame, getCurrentTime: () => at, seekTo: (t) => { at = t; }, playVideo: () => { state = 1; },
    pauseVideo: () => { state = 2; }, getPlayerState: () => state, setPlaybackRate() {}, cueVideoById: (v) => { at = v.startSeconds; }, destroy: () => frame.remove() });
  window.testVideo = { set: (t) => { state = 2; at = t; }, state: () => state };
  setTimeout(() => events.onReady({ target: this }), 0);
} }; window.onYouTubeIframeAPIReady();`;

// MDY's file, standing in: 12 seconds long. Without `mdy` its server has none.
const CLIP = readFileSync(new URL('../fixtures/mdy-shiur-12s.webm', import.meta.url));

async function open(page, { user = USERS.admin, publish, mdy = false, sync = {} } = {}) {
  await preparePage(page, { session: sessionFor(user) });
  await page.route('**/api/sync-index*', (route) => route.fulfill({
    json: route.request().url().includes('history=')
      ? { changes: [{ at: '2026-12-27T18:00:00Z', message: 'Add OCR result for job job-1' }] }
      : { shiurim: [{ name: NAME, refs: ['Temurah 9a'], manual: false }] },
  }));
  await page.route('**/api/get-results-file*', (route) => route.fulfill({
    json: new URL(route.request().url()).searchParams.get('path') === `by-video/${NAME}.json` ? alignment(sync) : null,
  }));
  await page.route('https://www.youtube.com/iframe_api*', (route) => route.fulfill({ contentType: 'text/javascript', body: YOUTUBE }));
  if (mdy) await page.route(/^https:\/\/cdn\.mdydaf\.com\//, (route) => route.fulfill({ contentType: 'video/webm', body: CLIP }));
  const sent = [];
  await page.route('**/api/save-manual-syncs', (route) => {
    sent.push({ body: route.request().postDataJSON(), authorization: route.request().headers().authorization });
    return route.fulfill(publish || { json: { ok: true, savedAt: '2026-12-28T10:00:00.000Z', files: [] } });
  });
  await page.goto(`/studio/sync/?shiur=${NAME}`);
  return sent;
}
const ready = async (page) => {
  await expect(page.locator('.sd-phrase')).toHaveCount(5);
  await page.waitForFunction(() => window.testVideo);
};
const phrase = (page, n) => page.locator('.sd-phrase').nth(n);
const pick = (page, n) => phrase(page, n).locator('.sd-word').first().click();

test.describe('The sync dashboard', () => {
  test('is locked to anyone but an admin', async ({ page }) => {
    let asked = false;
    page.on('request', (request) => { asked ||= request.url().includes('/api/sync-index'); });
    await open(page, { user: USERS.ordinary });
    await expect(page.locator('#studioGate')).toBeVisible();
    await expect(page.locator('#sync')).toBeHidden();
    expect(asked).toBe(false);
  });

  test('shows when each word is said, and the likely gap of the words nothing was matched to', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await open(page);
    await ready(page);
    await expect(page.locator('#sdTitle')).toContainText('Temurah 9, R\' Eli Stefansky: Full shiur, English');
    await expect(page.locator('#sdFigures')).toContainText('Matched6 55%');
    await expect(page.locator('#sdFigures')).toContainText('Not matched5 45%, in 2 places');
    await expect(page.locator('.sd-time')).toHaveText(['0:10.0', '? 0:16 to 0:40', '0:40.0', '0:50.0', '? 0:56 to 1:40']);

    await page.click('[data-view=unmatched]');
    await expect(page.locator('.sd-runs li')).toHaveCount(2);
    await expect(page.locator('.sd-runs li').first()).toContainText('0:16 to 0:40 3 words on 9a, a gap of 24 seconds');
    await page.click('[data-view=matched]');
    await expect(page.locator('.sd-table tbody tr')).toHaveCount(3);
    await expect(page.locator('.sd-table tbody tr').first()).toContainText('0:10.0 to 0:16.0');
    await expect(page.locator('.sd-table tbody tr').first()).toContainText('amar rav huna');
    await page.click('#sdHistory summary');
    await expect(page.locator('#sdChanges li')).toContainText('Synced');
    expect(errors).toEqual([]);
  });

  test('syncs unmatched words by hand, and sends them only on Publish', async ({ page }) => {
    const sent = await open(page);
    await ready(page);
    await pick(page, 1);
    await expect(page.locator('#sdEdit')).toContainText('Most likely between 0:16 and 0:40');
    await page.evaluate(() => window.testVideo.set(20));
    await page.keyboard.press('s');
    await expect(phrase(page, 1)).toHaveClass(/is-manual/);
    await expect(phrase(page, 1).locator('.sd-time')).toHaveText('0:20.0');
    await expect(page.locator('#sdPending')).toHaveText('1 change not published. Viewers do not see it yet.');
    expect(sent).toEqual([]);

    // The draft outlives the page.
    await page.reload();
    await ready(page);
    await expect(phrase(page, 1)).toHaveClass(/is-manual/);

    await page.click('#sdPublish');
    await expect(page.locator('#toast')).toContainText('Published');
    expect(sent).toHaveLength(1);
    expect(sent[0].authorization).toBe(`Bearer test-token-${USERS.admin.id}`);
    expect(sent[0].body).toMatchObject({ name: NAME, jobId: 'job-1', base: null, placements: [{ ref: 'Temurah 9a:1', w0: 3, w1: 5, start: 20, end: 21.5 }] });
    await expect(page.locator('#sdPublishBar')).toBeHidden();
  });

  test('the list of unmatched words records them from their start alone, and an end can be added', async ({ page }) => {
    await open(page);
    await ready(page);
    await page.click('[data-view=unmatched]');
    const run = page.locator('.sd-runs li').first();
    // The recording is not there yet: it goes there, and records nothing.
    await run.getByRole('button', { name: 'They start now' }).click();
    await expect(page.locator('#toast')).toContainText('Playing the gap');
    await expect(page.locator('#sdPublishBar')).toBeHidden();

    await page.evaluate(() => window.testVideo.set(20));
    const top = () => page.locator('.sd-runs li').last().evaluate((li) => Math.round(li.getBoundingClientRect().top));
    await run.evaluate((li) => li.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const before = await top();
    await run.getByRole('button', { name: 'They start now' }).click();
    await expect(page.locator('#toast')).toContainText('Synced 3 words at 0:20.0');
    await expect(page.locator('#sdPending')).toContainText('1 change not published');
    await expect(page.locator('.sd-runs li')).toHaveCount(1);
    expect(Math.abs(await top() - before), 'the next run stays where it is on the screen').toBeLessThan(5);
    await expect(page.locator('#sdEdit')).toContainText('Said at 0:20.0, until 0:21.5. Synced by hand.');

    // An end before the start changes nothing; after it, it is the end.
    await page.evaluate(() => window.testVideo.set(19));
    await page.click('#sdEnd');
    await expect(page.locator('#toast')).toContainText('The end must come after that');
    await page.evaluate(() => window.testVideo.set(23));
    await page.click('#sdEnd');
    await expect(page.locator('#sdEdit')).toContainText('Said at 0:20.0, until 0:23.0. Synced by hand.');
    await page.click('#sdNext');
    await expect(page.locator('#sdEdit')).toContainText('Most likely between 0:56 and 1:40');
  });

  test('only some of the unmatched words can be selected in the list', async ({ page }) => {
    const sent = await open(page);
    await ready(page);
    await page.click('[data-view=unmatched]');
    const run = page.locator('.sd-runs li').first();
    await run.getByRole('button', { name: 'Select unmatched words' }).click();
    await expect(run).toContainText('Click the first word you want, then the last.');
    await page.evaluate(() => window.testVideo.set(20));
    await run.locator('.sd-word').nth(0).click();
    await expect(run).toContainText('Now click the last word you want.');
    await run.locator('.sd-word').nth(1).click();
    await run.getByRole('button', { name: 'They start now (2 words)' }).click();
    await expect(page.locator('#toast')).toContainText('Synced 2 words at 0:20.0');
    await expect(run).toContainText('0:21 to 0:40 1 word on 9a');
    await page.click('#sdPublish');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body.placements).toMatchObject([{ w0: 3, w1: 4, start: 20, end: 21 }]);
  });

  test('unmatched words are joined to the matched words beside them', async ({ page }) => {
    const sent = await open(page);
    await ready(page);
    await page.click('[data-view=unmatched]');
    const runs = page.locator('.sd-runs li');
    // The last words of the daf have none after them.
    await expect(runs.last().getByRole('button', { name: /^Join/ })).toHaveText(['Join to the words before']);
    await runs.first().getByRole('button', { name: 'Join to the words after' }).click();
    await expect(page.locator('#toast')).toContainText('Joined 3 words to the words after them, at 0:40.0');
    await expect(runs).toHaveCount(1);
    await page.click('[data-view=daf]');
    await expect(page.locator('.sd-time')).toHaveText(['0:10.0', '0:40.0', '0:40.0', '0:50.0', '? 0:56 to 1:40']);
    await page.click('#sdPublish');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body.placements).toMatchObject([{ w0: 3, w1: 5, start: 40, join: 'after' }]);
    await page.getByRole('button', { name: 'Take the join out' }).click();
    await expect(phrase(page, 1)).toHaveClass(/is-unmatched/);
  });

  test('every gap of one or two words is joined with one press, and one of them moved to the other side', async ({ page }) => {
    const sent = await open(page);
    await ready(page);
    await page.click('[data-view=unmatched]');
    // Three words and two: only the two are a short gap.
    await page.getByRole('button', { name: 'Join all gaps of 1 or 2 words (1)' }).click();
    await expect(page.locator('#toast')).toContainText('Joined 1 gap');
    await expect(page.locator('#sdJoinAll')).toHaveCount(0);
    await expect(page.locator('.sd-runs li')).toHaveCount(1);
    await page.click('#sdUndo');
    await expect(page.locator('.sd-runs li')).toHaveCount(2);
    // A gap between two phrases, joined back and then forward instead.
    await page.locator('.sd-runs li').first().getByRole('button', { name: 'Join to the words before' }).click();
    await page.getByRole('button', { name: 'Join to the words after instead' }).click();
    await expect(page.locator('.sd-verdict')).toContainText('Said at 0:40.0');
    await page.click('#sdPublish');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body.placements).toMatchObject([{ w0: 3, w1: 5, start: 40, join: 'after' }]);
  });

  test('words joined to a phrase that was synced by hand go back with it', async ({ page }) => {
    await open(page);
    await ready(page);
    // The first of the three words by hand, the other two joined to it.
    await page.click('[data-view=unmatched]');
    const run = page.locator('.sd-runs li').first();
    await run.getByRole('button', { name: 'Select unmatched words' }).click();
    await page.evaluate(() => window.testVideo.set(20));
    await run.locator('.sd-word').nth(0).click();
    await run.locator('.sd-word').nth(0).click();
    await run.getByRole('button', { name: 'They start now (1 word)' }).click();
    await run.getByRole('button', { name: 'Join to the words before' }).click();
    await expect(page.locator('.sd-runs li')).toHaveCount(1);
    await page.click('[data-view=daf]');
    await pick(page, 1);
    await page.getByRole('button', { name: 'Take this hand sync out' }).click();
    await expect(page.locator('.sd-phrase')).toHaveCount(5);
    await expect(phrase(page, 1)).toHaveClass(/is-unmatched/);
    await expect(page.locator('#sdPublish')).toBeDisabled();
  });

  test('plays MDY\'s own video when it is the recording that was synced', async ({ page }) => {
    let youTube = false;
    page.on('request', (request) => { youTube ||= request.url().includes('youtube.com'); });
    await open(page, { mdy: true, sync: { duration: 12.008 } });
    await expect(page.locator('.sd-from')).toHaveText('MDY’s own video');
    await expect(page.locator('.sd-video video')).toHaveAttribute('src', /^https:\/\/cdn\.mdydaf\.com\/shiur\/english\/temurah\/(720|360)\/9\.mp4$/);
    expect(youTube).toBe(false);
  });

  test('plays YouTube\'s when MDY\'s is another recording', async ({ page }) => {
    await open(page, { mdy: true });
    await ready(page);
    await expect(page.locator('.sd-from')).toContainText('From YouTube');
  });

  test('a start typed in is recorded by Enter, with an end or without', async ({ page }) => {
    await open(page);
    await ready(page);
    await pick(page, 1);
    await page.fill('#sdMark-start', '0:21');
    await page.locator('#sdMark-start').blur();
    await page.fill('#sdMark-end', '0:24.5');
    await page.locator('#sdMark-end').blur();
    await page.keyboard.press('Enter');
    await expect(phrase(page, 1).locator('.sd-time')).toHaveText('0:21.0');
    await expect(page.locator('#sdEdit')).toContainText('until 0:24.5');

    await pick(page, 4);
    await page.fill('#sdMark-start', '1:39.8');
    await page.locator('#sdMark-start').blur();
    await page.keyboard.press('Enter');
    await expect(page.locator('#sdEdit')).toContainText('Said at 1:39.8, until');
    await expect(page.locator('#sdPending')).toContainText('2 changes');
  });

  test('nudges matched words later and earlier, and puts them back', async ({ page }) => {
    await open(page);
    await ready(page);
    const time = phrase(page, 2).locator('.sd-time');
    await pick(page, 2);
    await page.getByRole('button', { name: '0.5 seconds later' }).click();
    await expect(time).toHaveText('0:40.5');
    await page.getByRole('button', { name: '1 second earlier' }).click();
    await expect(time).toHaveText('0:39.5');
    await expect(phrase(page, 3).locator('.sd-time')).toHaveText('0:50.0');
    await page.evaluate(() => window.testVideo.set(41.3));
    await page.keyboard.press('s');
    await expect(time).toHaveText('0:41.3');
    await page.click('#sdUndo');
    await expect(time).toHaveText('0:39.5');
    await page.getByRole('button', { name: 'Put back where the sync had it (0:40.0)' }).click();
    await expect(time).toHaveText('0:40.0');
    await expect(phrase(page, 2)).toHaveClass(/is-matched/);
  });

  test('a refused publish says why and keeps the changes', async ({ page }) => {
    await open(page, { publish: { status: 409, json: { error: 'This shiur was synced again since you opened it.' } } });
    await ready(page);
    await pick(page, 2);
    await page.getByRole('button', { name: '0.1 seconds later' }).click();
    await page.click('#sdPublish');
    await expect(page.locator('#toast')).toContainText('synced again since you opened it');
    await expect(page.locator('#sdPending')).toContainText('1 change not published');
    await expect(phrase(page, 2).locator('.sd-time')).toHaveText('0:40.1');
  });

  test('fits the screen it is on', async ({ page }) => {
    await open(page);
    await ready(page);
    await pick(page, 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
});
