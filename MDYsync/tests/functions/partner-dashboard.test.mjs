import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MAGGIDIM } from '../../shared/maggidim.mjs';

// The partner dashboard (partners/, supabase/migrations/20261130100000_partner_dashboard.sql):
// the things two files have to agree on that no browser or database test sees.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const MIGRATION = read('supabase/migrations/20261130100000_partner_dashboard.sql');

// partner -> the maggidim whose shiurim it sees, as partner_maggidim() has them.
function partnersInDatabase() {
  const body = /function public\.partner_maggidim[\s\S]*?\$\$([\s\S]*?)\$\$/.exec(MIGRATION)[1];
  const partners = {};
  for (const [, partner, maggidim] of body.matchAll(/when '([a-z]+)' then array\[([^\]]*)\]/g)) {
    partners[partner] = [...maggidim.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  }
  return partners;
}

test('every partner sees the shiurim of maggidim the site knows', () => {
  const partners = partnersInDatabase();
  assert.deepEqual(Object.keys(partners), ['mdy']);
  const known = new Set(MAGGIDIM.map((maggid) => maggid.id));
  for (const [partner, maggidim] of Object.entries(partners)) {
    assert.ok(maggidim.length > 0, `${partner} has no maggid`);
    for (const maggid of maggidim) assert.ok(known.has(maggid), `${partner}: ${maggid} is not in shared/maggidim.mjs`);
  }
  // Mercaz Daf Yomi is R' Stefansky's channel.
  assert.deepEqual(partners.mdy, [MAGGIDIM.find((maggid) => maggid.channelName === 'Mercaz Daf Yomi').id]);
});

test('the partners the database allows are the ones the page and the studio name', () => {
  const allowed = [.../partner text not null check \(partner in \(([^)]*)\)\)/.exec(MIGRATION)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(allowed, Object.keys(partnersInDatabase()));
  const page = /const PARTNERS = \{([\s\S]*?)\n\};/.exec(read('partners/partners.js'))[1];
  const studio = /const PARTNERS = \{([^}]*)\}/.exec(read('studio-partners.js'))[1];
  const choices = [...read('studio/index.html').matchAll(/<option value="([a-z]+)">/g)].map((m) => m[1]);
  for (const partner of allowed) {
    assert.match(page, new RegExp(`\\b${partner}: \\{`));
    assert.match(studio, new RegExp(`\\b${partner}:`));
    assert.ok(choices.includes(partner), `the studio cannot choose ${partner}`);
  }
});

test('the dashboard page is private: not for search engines, and it asks only the two functions', () => {
  const html = read('partners/index.html');
  assert.match(html, /<meta name="robots" content="noindex">/);
  const script = read('partners/partners.js');
  assert.deepEqual([...script.matchAll(/\.rpc\('([a-z_]+)'/g)].map((m) => m[1]).sort(), ['my_partner', 'partner_report']);
  // It reads no table itself: what a partner may see is the report's to decide.
  assert.doesNotMatch(script, /\.from\(/);
});

test('the report is refused to anyone signed out, and granted to no one but signed-in accounts', () => {
  assert.match(MIGRATION, /revoke all on function public\.partner_report\(text, date, date\) from public, anon;/);
  assert.match(MIGRATION, /grant execute on function public\.partner_report\(text, date, date\) to authenticated;/);
  assert.match(MIGRATION, /revoke all on function public\.partner_maggidim\(text\) from public, anon, authenticated;/);
});
