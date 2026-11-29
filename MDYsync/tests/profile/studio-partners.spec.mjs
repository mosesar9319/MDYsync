import { test, expect } from '@playwright/test';
import { preparePage, failOnPageError, readTestCalls } from '../support/harness.mjs';
import { buildDatabase, sessionFor, USERS } from '../fixtures/dataset.mjs';

// Studio's "Partner dashboard access" panel (studio-partners.js): the email
// addresses that may open /partners/.
//
// Not proved here: that only an admin can read or change the list. The stub
// has no row level security (see tests/README.md); that is
// supabase/tests/partner_dashboard.sql.

async function openStudio(page, members = []) {
  const db = buildDatabase();
  db.partner_members = members;
  await preparePage(page, { db, session: sessionFor(USERS.admin) });
  await page.goto('/studio/');
  await expect(page.locator('#partnersSection')).toBeVisible();
}

test.describe('Studio — partner dashboard access', () => {
  test('an empty list says so', async ({ page }) => {
    failOnPageError(page);
    await openStudio(page);
    await expect(page.locator('#partnersList')).toContainText('Nobody has partner access yet.');
  });

  test('lists each address with its partner, and whether it has an account yet', async ({ page }) => {
    await openStudio(page, [
      { email: 'reader@example.com', partner: 'mdy', added_at: '2026-11-29T20:00:00Z' },
      { email: 'office@mdy.example', partner: 'mdy', added_at: '2026-11-29T21:00:00Z' },
    ]);
    const rows = page.locator('#partnersList .note-item');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('office@mdy.example');
    await expect(rows.nth(0)).toContainText('Mercaz Daf Yomi');
    await expect(rows.nth(0)).toContainText('No account yet');
    await expect(rows.nth(1)).toContainText('reader@example.com');
    await expect(rows.nth(1)).toContainText('Has a DafSync account');
  });

  test('adding an address writes it in lower case and shows it', async ({ page }) => {
    await openStudio(page);
    await page.fill('#partnerEmail', '  Office@MDY.example ');
    await page.click('#partnerAdd');
    await expect(page.locator('#partnersList .note-item')).toHaveCount(1);
    await expect(page.locator('#partnersList')).toContainText('office@mdy.example');
    await expect(page.locator('#partnerEmail')).toHaveValue('');
    const insert = (await readTestCalls(page)).find((call) => call.table === 'partner_members' && call.operation === 'insert');
    expect(insert.rows[0]).toMatchObject({ email: 'office@mdy.example', partner: 'mdy' });
  });

  test('an address the database refuses is not added, and the reason is shown', async ({ page }) => {
    const db = buildDatabase();
    db.partner_members = [];
    await preparePage(page, {
      db,
      session: sessionFor(USERS.admin),
      control: { failures: { 'partner_members:insert': { code: '23505', message: 'duplicate key' } } },
    });
    await page.goto('/studio/');
    await page.fill('#partnerEmail', 'office@mdy.example');
    await page.click('#partnerAdd');
    await expect(page.locator('.toast, #toast').first()).toContainText('That address is already on the list.');
    await expect(page.locator('#partnersList .note-item')).toHaveCount(0);
  });

  test('removing an address deletes that one only', async ({ page }) => {
    await openStudio(page, [
      { email: 'office@mdy.example', partner: 'mdy', added_at: '2026-11-29T21:00:00Z' },
      { email: 'second@mdy.example', partner: 'mdy', added_at: '2026-11-29T21:05:00Z' },
    ]);
    await page.locator('#partnersList .note-item', { hasText: 'office@mdy.example' }).locator('.partner-remove').click();
    await expect(page.locator('#partnersList .note-item')).toHaveCount(1);
    await expect(page.locator('#partnersList')).toContainText('second@mdy.example');
    const removed = (await readTestCalls(page)).find((call) => call.table === 'partner_members' && call.operation === 'delete');
    expect(removed.rows.map((row) => row.email)).toEqual(['office@mdy.example']);
  });
});
