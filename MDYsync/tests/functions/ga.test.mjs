// Google Analytics 4 is on every page people open, including the pages
// seo-pages.mjs builds for search engines. The measurement ID is the one
// wired for dafsync.com.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { masechtaPage, shiurPage, shiurimFromCatalog } from '../../netlify/functions/seo-pages.mjs';
import { masechtaBySlug } from '../../shared/masechtos.mjs';

const root = new URL('../../', import.meta.url).pathname;
const ID = 'G-76E94HBP3Y';
const TAG = `https://www.googletagmanager.com/gtag/js?id=${ID}`;

function pages() {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      if (['node_modules', 'tests', 'supabase', '.netlify', 'docs'].includes(name)) continue;
      const path = join(dir, name);
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else if (name.endsWith('.html')) found.push(path);
    }
  };
  walk('.');
  return found;
}

test('every published HTML page loads the GA4 tag', () => {
  const found = pages();
  assert.ok(found.includes('index.html'));
  assert.ok(found.includes('player/index.html'));
  assert.ok(found.includes('partners/index.html'));
  for (const page of found) {
    const html = readFileSync(join(root, page), 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));
    assert.ok(head.includes(TAG), `${page} is missing the gtag.js loader`);
    assert.ok(head.includes(`gtag('config', '${ID}')`), `${page} is missing gtag config`);
  }
});

test('pages people open still load the language script first', () => {
  for (const page of ['index.html', 'player/index.html', 'browse/index.html', 'privacy/index.html']) {
    const html = readFileSync(join(root, page), 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));
    const first = head.indexOf('<script');
    assert.ok(head.slice(first, first + 40).includes('src="/i18n.js'), page);
  }
});

test('search-engine pages and shiur pages carry the same tag', () => {
  const catalog = {
    tractates: { Bekhorot: [{ daf: 58, regularEn: { videoId: '0n7fE-jS0NE', label: "Daf Yomi Bechoros Daf 58 by R' Eli Stefansky", amud: 'a' } }] },
  };
  const shiurim = shiurimFromCatalog(catalog);
  const masechta = masechtaPage(masechtaBySlug('bechoros'), shiurim);
  assert.ok(masechta.includes(TAG));
  assert.ok(masechta.includes(`gtag('config', '${ID}')`));
  const player = readFileSync(join(root, 'player/index.html'), 'utf8');
  const shiur = shiurPage(player, shiurim[0]);
  assert.ok(shiur.includes(TAG));
  const source = readFileSync(join(root, 'netlify/functions/seo-pages.mjs'), 'utf8');
  assert.ok(source.includes(TAG));
});

test('the privacy page says Google Analytics is used', () => {
  const html = readFileSync(join(root, 'privacy/index.html'), 'utf8');
  assert.ok(html.includes('Google Analytics'));
  assert.ok(html.includes('Google Search'));
});

test('site headers do not set a Content-Security-Policy that would block the tag', () => {
  for (const file of ['netlify.toml', '../netlify.toml']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(text, /Content-Security-Policy/i);
  }
});
