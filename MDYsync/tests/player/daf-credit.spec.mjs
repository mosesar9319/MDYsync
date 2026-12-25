import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';

// The credit Shas.org asks for under every printed daf (addDafPageCredit in
// app.js), and the credits page it leads to. A stand-in pdf.js draws a plain
// page, so the canvas counts as drawn.

const FAKE_PDFJS = `
export const GlobalWorkerOptions = {};
export function getDocument() {
  return { promise: Promise.resolve({
    destroy() {},
    getPage: async () => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 900 * scale, scale }),
      render: ({ canvasContext, viewport }) => {
        canvasContext.fillStyle = '#fff';
        canvasContext.fillRect(0, 0, viewport.width, viewport.height);
        return { promise: Promise.resolve() };
      },
    }),
  }) };
}`;

async function open(page, url, { pageFails = false, ...options } = {}) {
  await preparePage(page, options);
  await page.route('**/api/daf-page?*', (route) => route.fulfill(pageFails
    ? { status: 502, contentType: 'application/json', body: '{"error":"no page"}' }
    : { status: 200, contentType: 'application/pdf', body: '%PDF-fake' }));
  await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@[^/]+\/build\/pdf\.min\.mjs$/, (route) => route.fulfill({
    status: 200, contentType: 'text/javascript', body: FAKE_PDFJS,
  }));
  await page.goto(url);
  // The player waits for a shiur's sync before it draws a page, and there is
  // none here, so it is told which amud to show.
  if (url.startsWith('/player/')) {
    await page.waitForFunction(() => typeof renderVilnaPage === 'function' && document.readyState === 'complete');
    await page.evaluate(() => { state.deferVilnaRaster = false; state.browsePageRef = 'Bekhorot 41a'; return renderVilnaPage(); });
  }
}

const drawn = (page) => expect.poll(() => page.evaluate(() => !document.getElementById('vilnaPageCanvas').hidden)).toBe(true);
// How far below the page's visible end the credit starts, zoom included.
const gapBelowPage = (page) => page.evaluate(() => Math.round(
  document.getElementById('dafPageCredit').getBoundingClientRect().top
  - document.getElementById('vilnaPageWrap').getBoundingClientRect().bottom));

test.describe('credit under the printed daf', () => {
  for (const [name, url] of [
    ['the player', '/player/?ref=Bekhorot%2041a'],
    ['the player inside another site', '/player/?ref=Bekhorot%2041a&embed=1'],
    ['the Interactive Daf page', '/browse/?ref=Chullin%2086a'],
  ]) {
    test(`${name} names Shas.org, HebrewBooks.org and Moznaim, with links that leave the shiur open`, async ({ page }) => {
      await open(page, url);
      await drawn(page);
      const credit = page.locator('#dafPageCredit');
      await expect(credit).toBeVisible();
      await expect(credit).toHaveText('Scanned Shas provided courtesy of shas.org, hebrewbooks.org and Moznaim (הוצאת ח. וגשל). '
        + 'Redistributed free for non-commercial, educational use under the HebrewBooks License. Credits');
      const links = await credit.locator('a').evaluateAll((all) => all.map((a) => [a.getAttribute('href'), a.target]));
      expect(links).toEqual([
        ['https://www.shas.org/dafviewer/', '_blank'],
        ['https://www.hebrewbooks.org/shas', '_blank'],
        ['https://web.archive.org/web/20101028043253/http://hebrewbooks.org/media/terms.html', '_blank'],
        ['/credits/', '_blank'],
      ]);
      await expect.poll(() => gapBelowPage(page)).toBe(0);
    });
  }

  test('stays right under the page at every zoom', async ({ page }) => {
    await open(page, '/player/?ref=Bekhorot%2041a');
    await drawn(page);
    for (const zoom of [2, 0.6, 1]) {
      await page.evaluate((z) => setVilnaPageZoom(z), zoom);
      await expect.poll(async () => Math.abs(await gapBelowPage(page))).toBeLessThanOrEqual(1);
    }
  });

  test('a click on it opens the credits page in a new tab', async ({ page, context }) => {
    await open(page, '/browse/?ref=Chullin%2086a');
    await drawn(page);
    const opened = context.waitForEvent('page');
    await page.locator('#dafPageCredit a', { hasText: 'Credits' }).click();
    await (await opened).waitForURL('**/credits/');
  });

  test('is not shown when there is no page to credit', async ({ page }) => {
    await open(page, '/player/?ref=Bekhorot%2041a', { pageFails: true });
    await expect(page.locator('#vilnaPageStatus')).toContainText("Couldn't load");
    await expect(page.locator('#dafPageCredit')).toBeHidden();
  });

  test('is in Hebrew on the Hebrew site', async ({ page }) => {
    await open(page, '/player/?ref=Bekhorot%2041a&lang=he');
    await drawn(page);
    await expect(page.locator('#dafPageCredit')).toHaveText('הש״ס הסרוק באדיבות shas.org, hebrewbooks.org ומוזנים (הוצאת ח. וגשל). '
      + 'מופץ חינם לשימוש לימודי ולא מסחרי, לפי רישיון HebrewBooks. קרדיטים');
  });
});

test('the credits page is linked from the home page and is in both languages', async ({ page }) => {
  await preparePage(page);
  await page.goto('/index.html');
  await expect(page.locator('.site-foot a[href="/credits/"]')).toHaveText('Credits');
  await page.goto('/credits/?lang=en');
  await expect(page.locator('main')).toContainText('used with its permission');
  await page.goto('/credits/?lang=he');
  await expect(page.locator('main h1')).toHaveText('קרדיטים');
  // The license is there whole and in its own words, on the Hebrew page too.
  const license = page.locator('#licenseText');
  await expect(license).toContainText('1. Limited License: The Society for the Preservation of Hebrew Books hereby grants you');
  await expect(license).toContainText('(c) Local Law: you may not use any Publication in violation of applicable law.');
  await expect(license).toContainText('or other proprietary right of the Society or any third party.');
  // Nothing but the names and the license's own words is left in English.
  const english = await page.evaluate(() => [...document.querySelectorAll('main p:not(#licenseText p), main h2')]
    .map((el) => el.textContent.replace(/DafSync|Shas\.org|HebrewBooks(\.org)?/g, '')).filter((t) => /[A-Za-z]/.test(t)));
  expect(english).toEqual([]);
});
