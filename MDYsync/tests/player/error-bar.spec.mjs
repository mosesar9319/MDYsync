import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';

// The red "Something on this page failed to load" bar, inline in the head of
// each of these pages. An ad blocker that stops Google Analytics breaks nothing
// for the reader, so it must not raise the bar; a script of ours that doesn't
// load must.

const PAGES = [
  '/player/', '/watch/', '/browse/', '/calendar/', '/notes/', '/profile/',
  '/kuntras/', '/partners/', '/chaburah/', '/chaburah/thread/', '/studio/',
];
const ANALYTICS = /^https:\/\/www\.googletagmanager\.com\//;

const bar = (page) => page.getByText('Something on this page failed to load');

for (const path of PAGES) {
  test(`${path} shows no error bar when an ad blocker stops Google Analytics`, async ({ page }) => {
    await preparePage(page, { user: null });
    await page.route(ANALYTICS, (route) => route.abort('blockedbyclient'));
    const blocked = page.waitForEvent('requestfailed', (request) => ANALYTICS.test(request.url()));
    await page.goto(path);
    await blocked;
    await expect(bar(page)).toHaveCount(0);
  });

  test(`${path} still shows the error bar when one of its own scripts fails`, async ({ page }) => {
    await preparePage(page, { user: null });
    await page.route(ANALYTICS, (route) => route.abort('blockedbyclient'));
    await page.route(/\/auth\.js(\?|$)/, (route) => route.abort('failed'));
    await page.goto(path);
    await expect(bar(page)).toBeVisible();
    await expect(bar(page)).toContainText('auth.js');
  });
}
