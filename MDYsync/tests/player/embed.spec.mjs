import { test, expect } from '@playwright/test';
import { preparePage } from '../support/harness.mjs';

// Embed mode (?embed=1, player/index.html): the player inside another site's
// page. Only the shiur and the daf show, in every viewing mode, so switching
// to Daf on video or Video on daf never brings DafSync's own sidebar, top bar
// and title into the other site's frame.

const SITE_CHROME = ['.sidebar', '.topbar', 'main > .breadcrumb', '.title-row'];

async function expectNoSiteChrome(page) {
  for (const selector of SITE_CHROME) {
    await expect(page.locator(selector).first()).toBeHidden();
  }
}

test.describe('embed mode', () => {
  test('keeps the site out of every viewing mode', async ({ page }) => {
    await preparePage(page);
    await page.goto('/player/?ref=Bekhorot%2041a&embed=1');
    await expect(page.locator('html')).toHaveClass(/\bembed\b/);
    // Embedded, a shiur opens in Split whatever the suite's usual start.
    await expect.poll(() => page.evaluate(() => state.viewerMode)).toBe('split');
    await expectNoSiteChrome(page);

    const dismiss = page.locator('[aria-label="Dismiss"]');
    if (await dismiss.count()) await dismiss.first().click({ timeout: 1000 }).catch(() => {});

    for (const [button, mode] of [
      ['#viewerModeDafOnVideoButton', 'daf-on-video'],
      ['#viewerModeVideoOnDafButton', 'video-on-daf'],
      ['#viewerModeSplitButton', 'split'],
    ]) {
      // On a phone in Split the modes live in the divider's drop-down.
      if (await page.evaluate(() => document.body.classList.contains('split-tools-phone') && state.viewerMode === 'split')) {
        await page.evaluate(() => setSplitToolsOpen(true));
      }
      await page.click(button);
      await expect.poll(() => page.evaluate(() => state.viewerMode)).toBe(mode);
      await expectNoSiteChrome(page);
    }
  });

  test('opens in Split even when this browser saved another view, and a switch inside is not saved', async ({ page }) => {
    // The site's own default (Split on the player), not the suite's usual standard start.
    await preparePage(page, { builtInViewerMode: null });
    // A view chosen earlier on dafsync.com itself.
    await page.goto('/player/?ref=Bekhorot%2041a');
    const dismissFirst = page.locator('[aria-label="Dismiss"]');
    if (await dismissFirst.count()) await dismissFirst.first().click({ timeout: 1000 }).catch(() => {});
    await page.evaluate(() => setViewerMode('daf-on-video', { persist: true }));
    const saved = await page.evaluate(() => localStorage.getItem('dafsync-view-choice'));
    expect(saved).toContain('daf-on-video');

    await page.goto('/player/?ref=Bekhorot%2041a&embed=1');
    await expect.poll(() => page.evaluate(() => state.viewerMode)).toBe('split');

    await page.evaluate(() => setViewerMode('video-on-daf', { persist: true }));
    await expect.poll(() => page.evaluate(() => state.viewerMode)).toBe('video-on-daf');
    expect(await page.evaluate(() => localStorage.getItem('dafsync-view-choice'))).toBe(saved);
  });

  test('without ?embed the site is there as always', async ({ page }) => {
    await preparePage(page);
    await page.goto('/player/?ref=Bekhorot%2041a');
    await expect(page.locator('html')).not.toHaveClass(/\bembed\b/);
    await expect(page.locator('.topbar')).toBeVisible();
  });

  test('a link to another page opens in a new tab, not inside the frame', async ({ page }) => {
    await preparePage(page);
    await page.goto('/player/?ref=Bekhorot%2041a&embed=1');
    const target = await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/eruchin/';
      link.textContent = 'elsewhere';
      document.querySelector('.watch-layout').append(link);
      link.addEventListener('click', (event) => event.preventDefault());
      link.click();
      return link.target;
    });
    expect(target).toBe('_blank');
  });
});
