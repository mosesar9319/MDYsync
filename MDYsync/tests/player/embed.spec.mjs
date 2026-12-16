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
    await expect(page.locator('#viewerModeSelect')).toBeVisible();
    await expectNoSiteChrome(page);

    const dismiss = page.locator('[aria-label="Dismiss"]');
    if (await dismiss.count()) await dismiss.first().click({ timeout: 1000 }).catch(() => {});

    for (const [button, mode] of [
      ['#viewerModeDafOnVideoButton', 'daf-on-video'],
      ['#viewerModeVideoOnDafButton', 'video-on-daf'],
      ['#viewerModeSplitButton', 'split'],
    ]) {
      await page.click(button);
      await expect.poll(() => page.evaluate(() => state.viewerMode)).toBe(mode);
      await expectNoSiteChrome(page);
    }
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
