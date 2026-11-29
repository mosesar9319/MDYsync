// The maggidei shiur registry (shared/maggidim.mjs) and everything that has to
// agree with it: the title parser for Lakewood Daf Yomi, the key scheme (mirrored
// by hand in app.js, index.html and publish_alignment.py), the catalog builder,
// the back-catalogue backfill and the hourly channel sync.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MAGGIDIM, maggidById, maggidByChannelId, maggidKeyPrefix, parseBornsteinTitle } from '../../shared/maggidim.mjs';
import { buildTalmudLookup, refKeyFor, refDisplay, parseChannelTitle } from '../../shared/mdy-channel.mjs';
import { backfill } from '../../tools/backfill-maggid-videos.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const lookup = buildTalmudLookup(JSON.parse(read('talmud_index.json')));

test('the registry: Mercaz Daf Yomi is the default and has no key prefix; Lakewood Daf Yomi has its own', () => {
  assert.equal(MAGGIDIM[0].id, 'stefansky');
  assert.equal(MAGGIDIM[0].keyPrefix, '');
  assert.equal(MAGGIDIM[0].marker, '');
  const bornstein = maggidById('bornstein');
  assert.equal(bornstein.name, "R' Sruly Bornstein");
  assert.equal(bornstein.channelId, 'UCyk5Q9nuhwqJC_-zrP2Ojcg');
  assert.equal(bornstein.keyPrefix, 'Bornstein-');
  assert.equal(maggidByChannelId('UCKwQa5DB_VR98ac_r-Wyl-g').id, 'stefansky');
  assert.equal(MAGGIDIM[0].follow, true);
  assert.equal(bornstein.follow, false, 'only the one video asked for is imported, by hand, for now');
  assert.equal(maggidKeyPrefix('bornstein'), 'Bornstein-');
  assert.equal(maggidKeyPrefix('stefansky'), '');
  assert.equal(maggidKeyPrefix('nobody'), '');
  assert.equal(new Set(MAGGIDIM.map((m) => m.keyPrefix).filter(Boolean)).size, MAGGIDIM.filter((m) => m.keyPrefix).length, 'prefixes are distinct');
});

test('Lakewood Daf Yomi titles: "<Tractate> <N>" and the older "<Tractate> Daf <N> by Sruly Bornstein"', () => {
  const daf = (title) => { const p = parseBornsteinTitle(title, lookup); return p && `${p.tractate} ${p.daf} ${p.variant} ${p.language}`; };
  assert.equal(daf('Bechoros 2'), 'Bekhorot 2 regular en');
  assert.equal(daf('Bechoros 22'), 'Bekhorot 22 regular en');
  assert.equal(daf('Chulin 100'), 'Chullin 100 regular en');
  assert.equal(daf('Menachos 89'), 'Menachot 89 regular en');
  assert.equal(daf('Yevamos 12'), 'Yevamot 12 regular en');
  assert.equal(daf('Yevamos Daf 6 by Sruly Bornstein'), 'Yevamot 6 regular en');
  assert.equal(daf('Yevamos Daf 6 by Sruly Bornstein'), 'Yevamot 6 regular en');
});

test('titles that are not a daf are left alone, not guessed at', () => {
  for (const title of [
    'Not All of Our Sages Were Created Equally', 'Rebbi Yehoshua the Shadlan Part 2', 'Kosher Gelatin? Coca Cola Part 1',
    'An Introduction to Maseches Bechoros', 'Just The Daf', 'ויחל משה', 'Bechoros', 'Bechoros 1', '', 'Kerisus 5', 'Bechoros 22 review',
  ]) {
    assert.equal(parseBornsteinTitle(title, lookup), null, title);
  }
  assert.equal(parseChannelTitle('Bechoros 22', lookup), null, "Mercaz Daf Yomi's parser does not read Lakewood's titles");
});

// The day Eruchin began (19 November 2026) the channel's English shiur was titled
// "Daf Yomi Arachin Daf 2"; only "bechoros" was a known Ashkenazi spelling, so
// it was passed over while the Hebrew shiur of the same daf was linked.
test("Mercaz Daf Yomi's English titles are read in the Ashkenazi spelling of every masechta", () => {
  const read = (title) => parseChannelTitle(title, lookup);
  assert.deepEqual(read("Daf Yomi Arachin Daf 2 by R' Eli Stefansky"), { tractate: 'Arakhin', daf: 2, variant: 'regular', language: 'en' });
  assert.deepEqual(read('CHAZARAH - Arachin Daf 2 | "Nothing but the Daf" with R\' Eli Stefansky'),
    { tractate: 'Arakhin', daf: 2, variant: 'chazarah', language: 'en' });
  assert.equal(read("Daf Yomi Eruchin Daf 3 by R' Eli Stefansky").tractate, 'Arakhin');
  assert.equal(read("Daf Yomi Bechoros Daf 61 by R' Eli Stefansky").tractate, 'Bekhorot');
  // The masechtos still to come, and a two-word name.
  assert.equal(read("Daf Yomi Kereisos Daf 5 by R' Eli Stefansky").tractate, 'Keritot');
  assert.equal(read("Daf Yomi Bava Basra Daf 5 by R' Eli Stefansky").tractate, 'Bava Batra');
  assert.equal(read("Daf Yomi Temurah Daf 2 by R' Eli Stefansky").tractate, 'Temurah');
  // Sefaria's own spelling still reads; a spelling nobody listed is not guessed at.
  assert.equal(read("Daf Yomi Arakhin Daf 2 by R' Eli Stefansky").tractate, 'Arakhin');
  assert.equal(read("Daf Yomi Erchin Daf 2 by R' Eli Stefansky"), null);
  assert.equal(read('Give Hashem the Gift of Trust!'), null);
  // The Hebrew title never needed one.
  assert.deepEqual(read('מרכז דף יומי - ערכין דף ב. - ר\' אלי סטפנסקי שליט"א'), { tractate: 'Arakhin', daf: 2, variant: 'regular', language: 'he' });
});

test('keys: the maggid prefix goes first, ahead of the language and variant ones', () => {
  const base = { tractate: 'Bekhorot', daf: 2, amud: 'a', variant: 'regular', language: 'en' };
  assert.equal(refKeyFor(base), 'Bekhorot-2a');
  assert.equal(refKeyFor({ ...base, maggid: 'bornstein' }), 'Bornstein-Bekhorot-2a');
  assert.equal(refKeyFor({ ...base, maggid: 'stefansky' }), 'Bekhorot-2a');
  assert.equal(refKeyFor({ ...base, maggid: 'bornstein', language: 'he', variant: 'chazarah' }), 'Bornstein-Hebrew-Chazarah-Daf-Bekhorot-2a');
  assert.equal(refDisplay({ ...base, maggid: 'bornstein' }), 'Bekhorot 2a (Bornstein)');
  assert.equal(refDisplay(base), 'Bekhorot 2a');
});

test('app.js, index.html and publish_alignment.py mirror the registry', () => {
  const app = read('app.js');
  const block = /const MAGGIDIM = \[([\s\S]*?)\n\];/.exec(app)[1];
  const fromApp = [...block.matchAll(/\{ id: '([^']+)', keyPrefix: '([^']*)', marker: '([^']*)' \}/g)].map((m) => ({ id: m[1], keyPrefix: m[2], marker: m[3] }));
  assert.deepEqual(fromApp, MAGGIDIM.map(({ id, keyPrefix, marker }) => ({ id, keyPrefix, marker })), 'app.js');

  const index = read('index.html');
  const indexBlock = /const MAGGIDIM = \[([\s\S]*?)\n\s*\];/.exec(index)[1];
  const indexEntries = [...indexBlock.matchAll(/\{ id: "([^"]+)", name: "([^"]+)"/g)].map((m) => ({ id: m[1], name: m[2].replace('’', "'") }));
  assert.deepEqual(indexEntries, MAGGIDIM.map(({ id, name }) => ({ id, name })), 'index.html');
  // The picture and the words about each maggid are the same on his page and in the list.
  for (const m of MAGGIDIM) {
    assert.ok(m.portrait && fs.existsSync(path.join(ROOT, m.portrait)), `${m.id}: a picture`);
    for (const value of [m.portrait, m.about, m.aboutHe]) assert.ok(value && indexBlock.includes(JSON.stringify(value)), `${m.id}: index.html has ${value?.slice(0, 30)}`);
  }

  const py = read('tools/caption-sync/publish_alignment.py');
  const pyMap = /MAGGID_KEY_PREFIXES = \{([^}]*)\}/.exec(py)[1];
  const fromPy = Object.fromEntries([...pyMap.matchAll(/'([^']+)': '([^']+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(fromPy, Object.fromEntries(MAGGIDIM.filter((m) => m.keyPrefix).map((m) => [m.id, m.keyPrefix])), 'publish_alignment.py');
});

function tmpResults() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'maggid-results-'));
}

test('the backfill links every daf video behind the maggid prefix, lists the rest, and marks the test shiur', () => {
  const dir = tmpResults();
  const videos = [
    { id: 'g7VSmqB8Xlk', title: 'Bechoros 22' },
    { id: 'Zsy7oDUP6Pw', title: 'Bechoros 2' },
    { id: 'FvMHzatB_9Y', title: 'Not All of Our Sages Were Created Equally' },
    { id: 'aaaaaaaaaaa', title: 'Bechoros 22' }, // an older upload of the same daf: the newest wins
  ];
  const result = backfill({ maggidId: 'bornstein', videos, lookup, resultsDir: dir, testVideoId: 'Zsy7oDUP6Pw', log: () => {} });
  assert.equal(result.listed, 4);
  const link = (key) => JSON.parse(fs.readFileSync(path.join(dir, 'video-links', `${key}.json`), 'utf8'));
  assert.equal(link('Bornstein-Bekhorot-22a').videoId, 'g7VSmqB8Xlk');
  assert.equal(link('Bornstein-Bekhorot-22b').videoId, 'g7VSmqB8Xlk');
  assert.equal(link('Bornstein-Bekhorot-22a').maggid, 'bornstein');
  assert.deepEqual(link('Bornstein-Bekhorot-22a').coveredRefs, ['Bekhorot 22a', 'Bekhorot 22b']);
  const test2a = link('Bornstein-Bekhorot-2a');
  assert.equal(test2a.videoId, 'Zsy7oDUP6Pw');
  assert.equal(test2a.testShiur, true);
  assert.equal(test2a.locked, true, 'never swapped for a re-upload by the hourly sync');
  assert.equal(link('Bornstein-Bekhorot-22a').testShiur, undefined);
  // Bekhorot is the tractate's first daf: it has both amudim, but nothing before it.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'video-links')).sort(), [
    'Bornstein-Bekhorot-22a.json', 'Bornstein-Bekhorot-22b.json', 'Bornstein-Bekhorot-2a.json', 'Bornstein-Bekhorot-2b.json',
  ]);
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'maggidim', 'bornstein.json'), 'utf8'));
  assert.equal(list.videos.length, 4);
  assert.equal(list.videos.find((v) => v.videoId === 'FvMHzatB_9Y').daf, undefined);
  assert.equal(list.videos.find((v) => v.videoId === 'Zsy7oDUP6Pw').daf, 2);
});

test('the backfill leaves a maggid\'s hand-saved or locked link alone', () => {
  const dir = tmpResults();
  fs.mkdirSync(path.join(dir, 'video-links'));
  fs.writeFileSync(path.join(dir, 'video-links', 'Bornstein-Bekhorot-5a.json'), JSON.stringify({ videoId: 'manualvideo', source: 'manual' }));
  backfill({ maggidId: 'bornstein', videos: [{ id: 'g7VSmqB8Xlk', title: 'Bechoros 5' }], lookup, resultsDir: dir, log: () => {} });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'video-links', 'Bornstein-Bekhorot-5a.json'), 'utf8')).videoId, 'manualvideo');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'video-links', 'Bornstein-Bekhorot-5b.json'), 'utf8')).videoId, 'manualvideo' === 'x' ? '' : 'g7VSmqB8Xlk');
});

test('the catalog builder files each maggid\'s videos under their own section and leaves the default rows as they were', () => {
  const dir = tmpResults();
  const links = path.join(dir, 'video-links');
  fs.mkdirSync(links);
  const put = (key, body) => fs.writeFileSync(path.join(links, `${key}.json`), JSON.stringify(body));
  put('Bekhorot-2a', { videoId: 'CNu3Ba5XCao', label: "Daf Yomi Bechoros Daf 2 by R' Eli Stefansky" });
  put('Hebrew-Bekhorot-2a', { videoId: 'PXjUf4aUXs0', label: 'עברית' });
  put('Bornstein-Bekhorot-2a', { videoId: 'Zsy7oDUP6Pw', label: 'Bechoros 2', testShiur: true });
  put('Bornstein-Bekhorot-2b', { videoId: 'Zsy7oDUP6Pw', label: 'Bechoros 2', testShiur: true });
  put('Bornstein-Chullin-100a', { videoId: 'cccccccccc1', label: 'Chulin 100', published: '2026-08-02T04:10:00.000Z' });
  execFileSync('node', [path.join(ROOT, 'tools', 'build-video-catalog.mjs'), '--results', dir], { stdio: 'pipe' });
  const catalog = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'));
  assert.deepEqual(Object.keys(catalog.tractates), ['Bekhorot'], 'no "Bornstein Bekhorot" tractate among the default maggid\'s');
  assert.deepEqual(catalog.tractates.Bekhorot, [{
    daf: 2,
    regularEn: { videoId: 'CNu3Ba5XCao', label: "Daf Yomi Bechoros Daf 2 by R' Eli Stefansky", amud: 'a' },
    regularHe: { videoId: 'PXjUf4aUXs0', label: 'עברית', amud: 'a' },
  }]);
  assert.deepEqual(catalog.maggidim.bornstein.tractates.Bekhorot, [{
    daf: 2, regularEn: { videoId: 'Zsy7oDUP6Pw', label: 'Bechoros 2', amud: 'a', testShiur: true },
  }]);
  assert.equal(catalog.maggidim.bornstein.tractates.Chullin[0].daf, 100);
  // A link that says when the shiur was posted keeps that in its row; one that does not has none.
  assert.equal(catalog.maggidim.bornstein.tractates.Chullin[0].regularEn.published, '2026-08-02T04:10:00.000Z');
});

test('a livestream on amud a does not beat a finished upload on amud b', () => {
  const dir = tmpResults();
  fs.mkdirSync(path.join(dir, 'video-links'));
  fs.writeFileSync(path.join(dir, 'video-links', 'Bekhorot-4a.json'), JSON.stringify({
    videoId: 'livepast111', label: 'unedited', liveBroadcast: true,
  }));
  fs.writeFileSync(path.join(dir, 'video-links', 'Bekhorot-4b.json'), JSON.stringify({
    videoId: 'finalcut111', label: 'Daf Yomi Bechoros Daf 4',
  }));
  execFileSync('node', [path.join(ROOT, 'tools', 'build-video-catalog.mjs'), '--results', dir], { stdio: 'pipe' });
  const catalog = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'));
  assert.deepEqual(catalog.tractates.Bekhorot, [{
    daf: 4,
    regularEn: { videoId: 'finalcut111', label: 'Daf Yomi Bechoros Daf 4', amud: 'b' },
  }]);
});

test('a catalog with only the default maggid has no maggidim section', () => {
  const dir = tmpResults();
  fs.mkdirSync(path.join(dir, 'video-links'));
  fs.writeFileSync(path.join(dir, 'video-links', 'Bekhorot-2a.json'), JSON.stringify({ videoId: 'CNu3Ba5XCao', label: 'x' }));
  execFileSync('node', [path.join(ROOT, 'tools', 'build-video-catalog.mjs'), '--results', dir], { stdio: 'pipe' });
  assert.equal('maggidim' in JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')), false);
});

// ---- The hourly channel sync ---------------------------------------------------------------------------

function feedXml(entries) {
  return `<feed>${entries.map((e) => `<entry><yt:videoId>${e.id}</yt:videoId><title>${e.title}</title><published>${e.published}</published></entry>`).join('')}</feed>`;
}

// `followBornstein` turns the maggid's `follow` flag on for the run (it is off by default).
async function runSync({ mdyFeed = [], bornsteinFeed = [], bornsteinStatus = 200, existing = {}, files = {}, followBornstein = true }) {
  const puts = [];
  const bornstein = maggidById('bornstein');
  const wasFollowing = bornstein.follow;
  bornstein.follow = followBornstein;
  const talmud = read('talmud_index.json');
  globalThis.Netlify = { env: { get: (k) => (k === 'GITHUB_DISPATCH_TOKEN' ? 'token' : undefined) } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('talmud_index.json')) return new Response(talmud);
    if (url.includes('settings.json')) return json({});
    // Mercaz Daf Yomi is polled on its Videos tab. The Live tab is consulted
    // only when no YouTube Data API key is set; an empty feed means none of
    // the candidates are livestreams.
    if (url.includes('playlist_id=UULFKwQa5DB_VR98ac_r-Wyl-g') || url.includes('channel_id=UCKwQa5DB_VR98ac_r-Wyl-g')) return new Response(feedXml(mdyFeed));
    if (url.includes('playlist_id=UULVKwQa5DB_VR98ac_r-Wyl-g')) return new Response(feedXml([]));
    if (url.includes('channel_id=UCyk5Q9nuhwqJC_-zrP2Ojcg')) return new Response(feedXml(bornsteinFeed), { status: bornsteinStatus });
    if (url.includes('/git/trees/results')) return json({ tree: Object.keys(existing).map((k) => ({ type: 'blob', path: `video-links/${k}.json` })) });
    const contents = /\/contents\/([^?]+)/.exec(url);
    if (contents && method === 'GET') {
      const file = files[contents[1]];
      if (!file) return json({ message: 'Not Found' }, 404);
      return json({ sha: 'sha1', content: Buffer.from(JSON.stringify(file)).toString('base64') });
    }
    if (contents && method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push({ path: contents[1], content: JSON.parse(Buffer.from(body.content, 'base64').toString('utf8')), message: body.message });
      return json({ ok: true });
    }
    if (url.endsWith('/dispatches')) { puts.push({ path: 'dispatch', content: JSON.parse(init.body) }); return new Response(null, { status: 204 }); }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
  try {
    const { default: handler } = await import(`../../netlify/functions/youtube-channel-sync.mjs?${Math.random()}`);
    const response = await handler(new Request('https://example.test/'));
    return { response: await response.json(), puts };
  } finally {
    globalThis.fetch = realFetch;
    bornstein.follow = wasFollowing;
  }
}

test('by default the channel sync does not touch Lakewood Daf Yomi at all', async () => {
  const { puts } = await runSync({
    followBornstein: false,
    mdyFeed: [],
    bornsteinFeed: [{ id: 'g7VSmqB8Xlk', title: 'Bechoros 22', published: '2026-10-09T10:00:00+00:00' }],
  });
  assert.equal(puts.some((p) => p.path.includes('Bornstein') || p.path.startsWith('maggidim/')), false);
});

test('the channel sync links a new Lakewood Daf Yomi video behind the Bornstein prefix, under its own daf only', async () => {
  const { response, puts } = await runSync({
    bornsteinFeed: [
      { id: 'g7VSmqB8Xlk', title: 'Bechoros 22', published: '2026-10-09T10:00:00+00:00' },
      { id: 'FvMHzatB_9Y', title: 'Not All of Our Sages Were Created Equally', published: '2026-09-28T10:00:00+00:00' },
    ],
  });
  const links = puts.filter((p) => p.path.startsWith('video-links/'));
  assert.deepEqual(links.map((p) => p.path).sort(), ['video-links/Bornstein-Bekhorot-22a.json', 'video-links/Bornstein-Bekhorot-22b.json'],
    'no tail reading of the previous daf, and nothing for the video that is not a daf');
  assert.equal(links[0].content.maggid, 'bornstein');
  assert.equal(links[0].content.videoId, 'g7VSmqB8Xlk');
  assert.deepEqual(response.published.map((p) => p.ref).sort(), ['Bekhorot 22a (Bornstein)', 'Bekhorot 22b (Bornstein)']);
  const catalog = puts.find((p) => p.path === 'catalog.json').content;
  // With the day the channel posted it, which the shiur's pages and the sitemap give.
  assert.equal(links[0].content.published, '2026-10-09T10:00:00+00:00');
  assert.deepEqual(catalog.maggidim.bornstein.tractates.Bekhorot, [{ daf: 22, regularEn: { videoId: 'g7VSmqB8Xlk', label: 'Bechoros 22', amud: 'a', published: '2026-10-09T10:00:00+00:00' } }]);
  assert.deepEqual(catalog.tractates, {}, 'the default maggid\'s rows are untouched');
  const list = puts.find((p) => p.path === 'maggidim/bornstein.json').content;
  assert.deepEqual(list.videos.map((v) => [v.videoId, v.daf ?? null]), [['g7VSmqB8Xlk', 22], ['FvMHzatB_9Y', null]]);
  assert.equal(puts.some((p) => p.path === 'dispatch'), false, 'no caption-OCR job for a video with no captions');
});

test('the channel sync still handles Mercaz Daf Yomi exactly as before, beside the new channel', async () => {
  const { puts } = await runSync({
    mdyFeed: [{ id: 'CNu3Ba5XCao', title: "Daf Yomi Bechoros Daf 2 by R' Eli Stefansky", published: '2026-10-01T10:00:00+00:00' }],
    bornsteinFeed: [{ id: 'Zsy7oDUP6Pw', title: 'Bechoros 2', published: '2026-10-01T11:00:00+00:00' }],
  });
  const keys = puts.filter((p) => p.path.startsWith('video-links/')).map((p) => p.path).sort();
  assert.deepEqual(keys, [
    'video-links/Bekhorot-2a.json', 'video-links/Bekhorot-2b.json',
    'video-links/Bornstein-Bekhorot-2a.json', 'video-links/Bornstein-Bekhorot-2b.json',
    // The shiur opens on Chullin 142, but that amud keeps its own link.
  ]);
  const catalog = puts.find((p) => p.path === 'catalog.json').content;
  assert.equal(catalog.tractates.Bekhorot[0].regularEn.videoId, 'CNu3Ba5XCao');
  assert.equal(catalog.maggidim.bornstein.tractates.Bekhorot[0].regularEn.videoId, 'Zsy7oDUP6Pw');
});

test('a maggid\'s feed being down skips that maggid but not the default one', async () => {
  const { response, puts } = await runSync({
    mdyFeed: [{ id: 'CNu3Ba5XCao', title: "Daf Yomi Bechoros Daf 2 by R' Eli Stefansky", published: '2026-10-01T10:00:00+00:00' }],
    bornsteinStatus: 500,
  });
  assert.ok(puts.some((p) => p.path === 'video-links/Bekhorot-2a.json'));
  assert.equal(puts.some((p) => p.path.includes('Bornstein')), false);
  assert.deepEqual(response.skipped.filter((s) => s.maggid), [{ maggid: 'bornstein', reason: 'YouTube feed returned 500' }]);
});
