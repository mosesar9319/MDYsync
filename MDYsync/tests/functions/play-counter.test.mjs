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

test('the seven kinds of device are the same seven in the player, the database and the dashboard', () => {
  const sql = read('supabase/migrations/20261224150000_play_audience.sql');
  const kinds = (text) => [...text.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]).sort();
  const column = kinds(/add column if not exists device text\s+check \(device in \(([^)]*)\)/.exec(sql)[1]);
  const taken = kinds(/v_device text := case when p_device in \(([^)]*)\)/.exec(sql)[1]);
  assert.equal(column.length, 7);
  assert.deepEqual(taken, column);

  const counter = read('play-counter.js');
  const body = /function deviceKind[\s\S]*?\n  }/.exec(counter)[0];
  const sent = [...new Set([...body.matchAll(/return [^;]*?'([a-z_]+)'(?: : '([a-z_]+)')?;/g)].flatMap((match) => match.slice(1).filter(Boolean)))].sort();
  assert.deepEqual(sent, column);

  const dashboard = read('partners/partners.js');
  const shown = kinds(/const DEVICES = \[([\s\S]*?)\];/.exec(dashboard)[1].replace(/, '[^']*'\]/g, ']'));
  assert.deepEqual(shown, [...column, 'unknown'].sort());
});

test('the privacy page says what the counter keeps', () => {
  const html = read('privacy/index.html');
  for (const phrase of ['30 seconds', '90 days', 'every month', 'kind of device', 'the country', 'three different devices']) assert.ok(html.includes(phrase), `the privacy page does not mention "${phrase}"`);
});

test('the privacy page says Google Analytics counts visits', () => {
  const html = read('privacy/index.html');
  assert.ok(html.includes('Google Analytics'));
});
