import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MASECHTOS } from '../../shared/masechtos.mjs';

// The play counter (play-counter.js, supabase/migrations/20261129200000_shiur_plays.sql).
// What the browser sends is tested in tests/player/play-counter.spec.mjs and what the
// database does with it in supabase/tests/shiur_plays.sql; here, the two things that
// have to be kept in step by hand.

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('record_play accepts exactly the masechtos the site knows', () => {
  const sql = read('supabase/migrations/20261129200000_shiur_plays.sql');
  const body = /function public\.shiur_play_tractate_ok[\s\S]*?array\[([\s\S]*?)\]/.exec(sql)[1];
  const inSql = [...body.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(inSql, MASECHTOS.map((masechta) => masechta.name));
});

test('every page that plays a shiur loads the counter, after the player it reads from', () => {
  for (const page of ['player/index.html', 'browse/index.html', 'watch/index.html']) {
    const html = read(page);
    const counter = html.indexOf('play-counter.js');
    assert.ok(counter > 0, `${page} does not load play-counter.js`);
    assert.ok(counter > html.indexOf('../app.js'), `${page} loads play-counter.js before app.js`);
    assert.match(html.slice(counter - 30, counter + 40), /<script src="\.\.\/play-counter\.js\?v=\d+" defer><\/script>/);
  }
});

test('the privacy page says what the counter keeps', () => {
  const html = read('privacy/index.html');
  for (const phrase of ['30 seconds', '90 days', 'every month']) assert.ok(html.includes(phrase), `the privacy page does not mention "${phrase}"`);
});
