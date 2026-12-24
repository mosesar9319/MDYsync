import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { preparePage, failOnPageError, readTestCalls } from '../support/harness.mjs';
import { sessionFor, USERS } from '../fixtures/dataset.mjs';
import { answerPartner, NOW, REPORT } from '../fixtures/partner-report.mjs';

// The partner dashboard (partners/): what an account sees, that the page asks
// the database for the right days, and that it draws what it is told.
//
// Not proved here: who the database answers. The supabase stub answers anyone
// (see tests/README.md); that a reader who is no partner is refused, and that
// a partner gets their own maggid's numbers only, is
// supabase/tests/partner_dashboard.sql.

async function open(page, { user = USERS.ordinary, lang = 'en', ...answers } = {}) {
  await page.clock.install({ time: NOW });
  await preparePage(page, { session: sessionFor(user) });
  await answerPartner(page, answers);
  await page.goto(`/partners/?lang=${lang}`);
}

const reportCalls = async (page) => (await readTestCalls(page)).filter((call) => call.rpc === 'partner_report').map((call) => call.params);

test.describe('The partner dashboard', () => {
  test('signed out: asks for a sign-in and shows no numbers', async ({ page }) => {
    const errors = failOnPageError(page);
    await open(page, { user: null });
    await expect(page.locator('#pdSignedOut')).toBeVisible();
    await expect(page.locator('#pdBoard')).toBeHidden();
    expect(await reportCalls(page)).toEqual([]);
    await page.click('#pdSignIn');
    await expect(page.locator('#authDialog')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('an account that is no partner is told so, and no report is asked for', async ({ page }) => {
    await open(page, { partner: null });
    await expect(page.locator('#pdNoAccess')).toBeVisible();
    await expect(page.locator('#pdNoAccessLine')).toHaveText('You are signed in as reader@example.com.');
    await expect(page.locator('#pdBoard')).toBeHidden();
    expect(await reportCalls(page)).toEqual([]);
  });

  test('a partner sees their numbers for the last 7 days', async ({ page }) => {
    const errors = failOnPageError(page);
    await open(page);
    await expect(page.locator('#pdTitle')).toHaveText('Mercaz Daf Yomi on DafSync');
    await expect(page.locator('#pdRangeNote')).toContainText('Nov 23 – Nov 29, 2026');
    expect(await reportCalls(page)).toEqual([{ p_partner: 'mdy', p_from: '2026-11-23', p_to: '2026-11-29' }]);

    const tile = (label) => page.locator('.pd-tile', { has: page.locator('.pd-tile-label', { hasText: new RegExp(`^${label}$`) }) });
    await expect(tile('Plays').locator('.pd-tile-value')).toHaveText('1,240');
    await expect(tile('Plays').locator('.pd-tile-delta')).toHaveText('▲ 24% against the 7 days before');
    await expect(tile('Watch hours').locator('.pd-tile-value')).toHaveText('372');
    await expect(tile('Watch hours').locator('.pd-tile-delta')).toContainText('▼ 7%');
    await expect(tile('Devices').locator('.pd-tile-value')).toHaveText('412');
    await expect(tile('Average listen').locator('.pd-tile-value')).toHaveText('18 min');
    await expect(tile('Heard to the end').locator('.pd-tile-value')).toHaveText('31%');
    await expect(page.locator('#pdNowText')).toHaveText('37 listening now');

    // A column for every day of the stretch, the day with nothing included.
    await expect(page.locator('.pd-col')).toHaveCount(7);
    await expect(page.locator('.pd-col').nth(5)).toHaveAttribute('aria-label', 'Sat, Nov 28: 0 plays');
    await expect(page.locator('.pd-col').nth(6)).toHaveAttribute('aria-label', 'Sun, Nov 29: 420 plays');
    const heights = await page.locator('.pd-colbar').evaluateAll((bars) => bars.map((bar) => bar.getBoundingClientRect().height));
    expect(heights[5]).toBe(0);
    expect(heights[6]).toBeGreaterThan(heights[2]);
    // The tallest line is a round number at or above the tallest column.
    await expect(page.locator('.pd-line span').last()).toHaveText('500');

    const split = (title) => page.locator('.pd-split', { has: page.locator('h2', { hasText: title }) });
    await expect(split('Live and recorded').locator('.pd-split-row').first()).toContainText('Recorded shiur');
    await expect(split('Live and recorded').locator('.pd-split-row').first()).toContainText('1,000 81%');
    await expect(split('Played from')).toContainText('MDY’s server');
    await expect(split('Played from')).toContainText('930 75%');
    await expect(split('Played from')).not.toContainText('Lakewood');
    expect(errors).toEqual([]);
  });

  test('a column says what it stands for when pointed at, and the chart can be read as a table', async ({ page }) => {
    await open(page);
    await page.locator('.pd-col').nth(2).focus();
    await expect(page.locator('.pd-tip')).toBeVisible();
    await expect(page.locator('.pd-tip')).toContainText('Wed, Nov 25');
    await expect(page.locator('.pd-tip')).toContainText('210 plays');
    await expect(page.locator('.pd-tip')).toContainText('63 watch hours');
    await page.locator('.pd-col').nth(2).blur();
    await expect(page.locator('.pd-tip')).toBeHidden();

    await page.click('#pdChartToggle');
    await expect(page.locator('#pdChart')).toBeHidden();
    await expect(page.locator('#pdChartTable tbody tr')).toHaveCount(7);
    await expect(page.locator('#pdChartTable tbody tr').first()).toContainText('Sun, Nov 29');
    await expect(page.locator('#pdChartTable tbody tr').first()).toContainText('420');
    await expect(page.locator('#pdChartToggle')).toHaveText('Show as a chart');
  });

  test('choosing other days asks for them: today, 30 days, the masechta, all, and a stretch of one\'s own', async ({ page }) => {
    await open(page);
    await expect(page.locator('.pd-tile').first()).toBeVisible();
    const last = async () => (await reportCalls(page)).pop();

    await page.click('[data-range="today"]');
    await expect(page.locator('[data-range="today"]')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(last).toEqual({ p_partner: 'mdy', p_from: '2026-11-29', p_to: '2026-11-29' });
    await expect(page.locator('.pd-tile-delta').first()).toContainText('against the day before');

    await page.click('[data-range="30"]');
    await expect.poll(last).toEqual({ p_partner: 'mdy', p_from: '2026-10-31', p_to: '2026-11-29' });
    await expect(page.locator('.pd-col')).toHaveCount(30);

    // Arakhin began on the 19th.
    await page.click('[data-range="masechta"]');
    await expect.poll(last).toEqual({ p_partner: 'mdy', p_from: '2026-11-19', p_to: '2026-11-29' });
    await expect(page.locator('#pdRangeNote')).toContainText('Arakhin');

    // Everything: as far back as a report goes, shown from the first day counted.
    await page.click('[data-range="all"]');
    await expect.poll(last).toEqual({ p_partner: 'mdy', p_from: '2023-11-25', p_to: '2026-11-29' });
    await expect(page.locator('#pdRangeNote')).toContainText('Nov 10 – Nov 29, 2026');
    await expect(page.locator('#pdRangeNote')).toContainText('Counting began on Nov 10, 2026.');
    await expect(page.locator('.pd-col')).toHaveCount(20);
    await expect(page.locator('.pd-tile-delta')).toHaveCount(0);

    await page.click('[data-range="custom"]');
    await expect(page.locator('#pdCustom')).toBeVisible();
    await page.fill('#pdFrom', '2026-11-12');
    await page.fill('#pdTo', '2026-11-15');
    await expect.poll(last).toEqual({ p_partner: 'mdy', p_from: '2026-11-12', p_to: '2026-11-15' });
  });

  test('a long stretch is drawn by the week', async ({ page }) => {
    await open(page);
    await page.click('[data-range="custom"]');
    await page.fill('#pdFrom', '2026-08-01');
    await expect(page.locator('#pdChartTitle')).toHaveText('Plays each week');
    // The week of Sunday the 22nd holds the 23rd to the 28th: 150 + 180 + 210 + 190 + 90.
    await expect(page.locator('.pd-col[aria-label="Week of Nov 22: 820 plays"]')).toHaveCount(1);
  });

  test('no change is shown against days from before the counting began', async ({ page }) => {
    await open(page, { report: { ...REPORT, first_day: '2026-11-20' } });
    await expect(page.locator('.pd-tile').first()).toBeVisible();
    await expect(page.locator('.pd-tile-delta')).toHaveCount(0);
    await expect(page.locator('#pdRangeNote')).not.toContainText('Counting began');
  });

  test('before anything has been counted, the page says so', async ({ page }) => {
    const errors = failOnPageError(page);
    const nothing = {
      ...REPORT, first_day: null, days: [], shiurim: [], live: [], now: { listening: 0, live: [] },
      totals: { plays: 0, seconds: 0, finished: 0, recorded_plays: 0, devices: 0 },
      previous: { ...REPORT.previous, plays: 0, seconds: 0, finished: 0, recorded_plays: 0, devices: 0 },
      splits: { kind: {}, language: {}, variant: {}, source: {}, audio: {} },
    };
    await open(page, { report: nothing });
    await expect(page.locator('#pdRangeNote')).toContainText('Counting has just begun.');
    await expect(page.locator('.pd-tile-value').first()).toHaveText('0');
    await expect(page.locator('#pdChart')).toContainText('No plays in these days.');
    await expect(page.locator('#pdNowText')).toHaveText('0 listening now');
    await page.click('#pdTabShiurim');
    await expect(page.locator('#pdShiurimTable')).toContainText('No plays in these days.');
    await expect(page.locator('#pdCsv')).toBeDisabled();
    await page.click('#pdTabLive');
    await expect(page.locator('#pdLiveTable')).toContainText('No livestreams were played in these days.');
    expect(errors).toEqual([]);
  });

  test('Shiurim: a row per shiur, sorted and filtered', async ({ page }) => {
    await open(page);
    await page.click('#pdTabShiurim');
    await expect(page.locator('#pdOverview')).toBeHidden();
    const rows = page.locator('#pdShiurimTable tbody tr');
    await expect(rows).toHaveCount(6);
    await expect(page.locator('#pdShiurimCount')).toHaveText('6 shiurim');
    // The most played first.
    await expect(rows.first().locator('th')).toHaveText('Arakhin 11');
    await expect(rows.first().locator('td')).toHaveText(['English', 'Full shiur', '400', '133', '20 min', '35%']);
    await expect(rows.last().locator('th')).toHaveText('Temurah 2');
    await expect(rows.last().locator('td').nth(4)).toHaveText('45 sec');

    // By name: in the order of Shas, then the daf.
    await page.click('[data-sort="name"]');
    await expect(rows.locator('th')).toHaveText(['Arakhin 10', 'Arakhin 10', 'Arakhin 11', 'Arakhin 11', 'Arakhin 12', 'Temurah 2']);
    await expect(page.locator('#pdShiurimTable th[aria-sort="ascending"]')).toContainText('Shiur');
    await page.click('[data-sort="name"]');
    await expect(rows.first().locator('th')).toHaveText('Temurah 2');

    await page.selectOption('#pdMasechta', 'Temurah');
    await expect(rows).toHaveCount(1);
    await expect(page.locator('#pdShiurimCount')).toHaveText('1 shiur');
    await page.selectOption('#pdMasechta', '');
    await page.selectOption('#pdLanguage', 'he');
    await expect(rows).toHaveCount(2);
    await page.selectOption('#pdLanguage', '');
    await page.selectOption('#pdVariant', 'chazarah');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('td').nth(1)).toHaveText('Chazarah');
  });

  test('the table downloads as a CSV of the rows shown', async ({ page }) => {
    await open(page);
    await page.click('#pdTabShiurim');
    await page.selectOption('#pdLanguage', 'en');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#pdCsv')]);
    expect(download.suggestedFilename()).toBe('dafsync-mdy-shiurim-2026-11-23-to-2026-11-29.csv');
    const text = readFileSync(await download.path(), 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).trim().split('\r\n')).toEqual([
      'Masechta,Daf,Language,Kind,Plays,Watch hours,Average minutes,Heard to the end (%)',
      'Arakhin,11,English,Full shiur,400,133.33,20.0,35',
      'Arakhin,10,English,Full shiur,300,110.00,22.0,30',
      'Arakhin,12,English,Full shiur,240,72.00,18.0,0',
      'Arakhin,10,English,Chazarah,124,11.11,5.4,24',
    ]);
  });

  test('Live: the stream on the air, and a row per livestream', async ({ page }) => {
    await open(page);
    await page.click('#pdTabLive');
    await expect(page.locator('.pd-onair')).toHaveCount(1);
    await expect(page.locator('.pd-onair')).toContainText('On the air now');
    await expect(page.locator('.pd-onair')).toContainText('Arakhin 12');
    await expect(page.locator('.pd-onair')).toContainText('29 watching');
    const rows = page.locator('#pdLiveTable tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator('th')).toHaveText('Nov 29, 2026');
    await expect(rows.first().locator('td')).toHaveText(['Arakhin 12', 'English', '160', '73', '18 min']);
    await expect(rows.last().locator('td')).toHaveText(['Arakhin 9', 'Hebrew', '40', '21', '18 min']);
  });

  test('an admin opens the dashboard without being on the list', async ({ page }) => {
    await open(page, { user: USERS.admin, partner: null });
    await expect(page.locator('#pdTitle')).toHaveText('Mercaz Daf Yomi on DafSync');
    await expect(page.locator('.pd-tile-value').first()).toHaveText('1,240');
    expect((await readTestCalls(page)).some((call) => call.rpc === 'my_partner')).toBe(false);
  });

  test('a report that fails says so and can be tried again; a refusal closes the page', async ({ page }) => {
    await open(page, { refuse: { message: 'the database is away', code: '57P01' } });
    await expect(page.locator('#pdError')).toBeVisible();
    await expect(page.locator('.pd-tile')).toHaveCount(0);
    await page.evaluate(() => { window.__PARTNER_REFUSE__ = null; });
    await page.click('#pdRetry');
    await expect(page.locator('#pdError')).toBeHidden();
    await expect(page.locator('.pd-tile-value').first()).toHaveText('1,240');

    // Taken off the list while the page is open.
    await page.evaluate(() => { window.__PARTNER_REFUSE__ = { message: 'not a partner', code: '42501' }; });
    await page.click('[data-range="30"]');
    await expect(page.locator('#pdNoAccess')).toBeVisible();
    await expect(page.locator('#pdBoard')).toBeHidden();
  });

  test('the numbers are kept up to date while the page shows today', async ({ page }) => {
    await open(page);
    await expect(page.locator('.pd-tile-value').first()).toHaveText('1,240');
    await page.evaluate((report) => { window.__PARTNER_REPORT__ = { ...report, totals: { ...report.totals, plays: 1300 } }; }, REPORT);
    await page.clock.runFor(61000);
    await expect(page.locator('.pd-tile-value').first()).toHaveText('1,300');
    expect(await reportCalls(page)).toHaveLength(2);
  });

  test('signing out closes the dashboard', async ({ page }) => {
    await open(page);
    await expect(page.locator('#pdBoard')).toBeVisible();
    await page.evaluate(() => window.DafSyncAuth.signOut());
    await expect(page.locator('#pdSignedOut')).toBeVisible();
    await expect(page.locator('#pdBoard')).toBeHidden();
  });

  test('in Hebrew: right to left, with the words and the dapim in Hebrew', async ({ page }) => {
    const errors = failOnPageError(page);
    await open(page, { lang: 'he' });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('#pdTitle')).toHaveText('מרכז דף יומי ב-DafSync');
    await expect(page.locator('.pd-tile-label').first()).toHaveText('השמעות');
    await expect(page.locator('.pd-tile-delta').first()).toHaveText('▲ 24% לעומת 7 הימים הקודמים');
    await expect(page.locator('#pdNowText')).toHaveText('37 מאזינים עכשיו');
    await expect(page.locator('#pdChartTitle')).toHaveText('השמעות בכל יום');
    await page.click('#pdTabShiurim');
    await expect(page.locator('#pdShiurimTable tbody tr').first().locator('th')).toHaveText('ערכין יא');
    await expect(page.locator('#pdShiurimTable tbody tr').first().locator('td').nth(4)).toHaveText('20 דק׳');
    await expect(page.locator('#pdShiurimCount')).toHaveText('6 שיעורים');
    // Nothing of the page is left in English.
    const english = await page.locator('#partners').evaluate((main) => {
      const left = [];
      const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement;
        if (element.closest('[hidden], [translate="no"], script, style')) continue;
        const text = node.textContent.trim();
        if (/[A-Za-z]{3,}/.test(text) && !/^[\d\s%▲▼.,–-]*$/.test(text) && !/DafSync|CSV|MDY|YouTube/.test(text)) left.push(text);
      }
      return left;
    });
    expect(english).toEqual([]);
    expect(errors).toEqual([]);
  });
});
