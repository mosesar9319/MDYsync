// Phase 3: the edit replaces the live video, at once unless the live video is
// highlighted and the edit is not yet (then within three hours). Never let a live id take the daf back, and never write a lead-in onto the
// previous daf.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decideUpload,
  EDIT_HOLD_LIMIT_MS,
  editedLinkFrom,
  linkReadingsOnly,
  pendingEditRecord,
  unavailableVideoIds,
} from '../../shared/live-edit-swap.mjs';
import { readingsForVideo, buildTalmudLookup, parseChannelTitle } from '../../shared/mdy-channel.mjs';
import { chooseLiveRecording, describeLiveVideo } from '../../shared/live-broadcast.mjs';
import { pollLive, publishGroups, planGroups, swapPendingEdits } from '../../shared/live-publish.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const lookup = buildTalmudLookup(JSON.parse(fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8')));

test('a highlighted live recording waits for the edit alignment, then a live id cannot undo it', () => {
  const live = { videoId: 'live0000001', liveBroadcast: true, liveStatus: 'finished' };
  const now = new Date('2026-11-15T12:00:00Z');
  assert.equal(decideUpload({ existing: live, videoId: 'edit0000001', aligned: false, liveAligned: true, now }).action, 'hold');
  assert.equal(decideUpload({ existing: live, videoId: 'edit0000001', aligned: false, liveAligned: true, now }).dispatch, true);
  const held = {
    ...live,
    pendingEdit: { videoId: 'edit0000001', dispatchedAt: '2026-11-15T12:00:00Z' },
  };
  const again = decideUpload({ existing: held, videoId: 'edit0000001', aligned: false, liveAligned: true, now: new Date('2026-11-15T12:10:00Z') });
  assert.equal(again.action, 'hold');
  assert.equal(again.dispatch, false);
  assert.equal(decideUpload({ existing: held, videoId: 'edit0000001', aligned: true, now }).action, 'swap');
  const swapped = editedLinkFrom(held, { videoId: 'edit0000001', label: 'edited' });
  assert.equal(swapped.videoId, 'edit0000001');
  assert.equal(swapped.liveBroadcast, undefined);
  assert.equal(chooseLiveRecording(swapped, { videoId: 'live0000001', liveStatus: 'live' }), 'keep');
  assert.equal(decideUpload({ existing: { videoId: 'edit0000001' }, videoId: 'edit0000001', aligned: true, now }).action, 'same');
});

test('a live recording with no highlight of its own gives way as soon as the edit is posted', () => {
  const live = { videoId: 'live0000001', liveBroadcast: true, liveStatus: 'finished' };
  const now = new Date('2026-12-20T12:00:00Z');
  assert.deepEqual(decideUpload({ existing: live, videoId: 'edit0000001', aligned: false, liveAligned: false, now }), { action: 'swap', dispatch: true });
  const held = { ...live, pendingEdit: { videoId: 'edit0000001', dispatchedAt: '2026-12-20T11:00:00Z' } };
  assert.deepEqual(decideUpload({ existing: held, videoId: 'edit0000001', aligned: false, liveAligned: false, now }), { action: 'swap', dispatch: false });
  // One that is on the air is not pulled from under its viewers.
  assert.equal(decideUpload({ existing: { ...live, liveStatus: 'live' }, videoId: 'edit0000001', aligned: false, now }).action, 'hold');
});

test('the wait for the edit alignment ends, and sending its job again does not restart it', () => {
  const live = { videoId: 'live0000001', liveBroadcast: true, liveStatus: 'finished' };
  const start = new Date('2026-12-20T12:00:00Z');
  const first = pendingEditRecord('edit0000001', 'edited', [], { now: start });
  const later = new Date(start.getTime() + EDIT_HOLD_LIMIT_MS);
  const again = pendingEditRecord('edit0000001', 'edited', [], { previous: first, now: later });
  assert.equal(again.firstSeenAt, first.firstSeenAt);
  const decide = (now) => decideUpload({ existing: { ...live, pendingEdit: again }, videoId: 'edit0000001', aligned: false, liveAligned: true, now }).action;
  assert.equal(decide(new Date(later.getTime() - 60000)), 'hold');
  assert.equal(decide(later), 'swap');
  // A different edit starts its own wait.
  assert.equal(pendingEditRecord('edit0000002', 'edited', [], { previous: first, now: later }).firstSeenAt, later.toISOString());
});

test('a lead-in is not a video link for the previous daf', () => {
  const parsed = parseChannelTitle("Daf Yomi Bechoros Daf 4 by R' Eli Stefansky", lookup);
  const readings = readingsForVideo(parsed, lookup);
  const linked = linkReadingsOnly(parsed, readings);
  assert.ok(readings.some((reading) => reading.daf === 3 && reading.amud === 'b'));
  assert.deepEqual(linked.map((reading) => `${reading.daf}${reading.amud}`), ['4a', '4b']);
});

test('a private or missing live id is not a video we can link', () => {
  assert.deepEqual(
    unavailableVideoIds(['gone0000001', 'still000001'], [
      { id: 'still000001', status: { privacyStatus: 'public' } },
      { id: 'priv0000001', status: { privacyStatus: 'private' } },
    ]).sort(),
    ['gone0000001', 'priv0000001'],
  );
  assert.equal(describeLiveVideo({
    id: 'priv0000001',
    status: { privacyStatus: 'private' },
    snippet: { liveBroadcastContent: 'none', title: 'old' },
    liveStreamingDetails: { actualEndTime: '2026-11-14T00:00:00Z' },
  }), null);
});

function feedXml(entries) {
  return `<feed>${entries.map((entry) => `<entry><yt:videoId>${entry.id}</yt:videoId><title>${entry.title}</title><published>${entry.published}</published></entry>`).join('')}</feed>`;
}

test('the hourly sync does not give the previous daf this shiur, and holds a live link until the edit is synced', async () => {
  const puts = [];
  const dispatches = [];
  const files = {
    'video-links/Bekhorot-4a.json': {
      type: 'youtube', videoId: 'live0000001', liveBroadcast: true, liveStatus: 'finished',
      label: 'unedited', source: 'live-auto',
    },
    'video-links/Bekhorot-4b.json': {
      type: 'youtube', videoId: 'live0000001', liveBroadcast: true, liveStatus: 'finished',
      label: 'unedited', source: 'live-auto',
    },
    'by-video/live0000001.json': { videoId: 'live0000001', segments: [{}] },
  };
  const talmud = fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8');
  globalThis.Netlify = { env: { get: (key) => (key === 'GITHUB_DISPATCH_TOKEN' ? 'token' : key === 'YOUTUBE_API_KEY' ? 'key' : '') } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('talmud_index.json')) return new Response(talmud);
    if (url.includes('settings.json')) return json({ autoSyncNewUploads: true });
    if (url.includes('playlist_id=UULF')) {
      return new Response(feedXml([{
        id: 'edit0000001',
        title: "Daf Yomi Bechoros Daf 4 by R' Eli Stefansky",
        published: '2026-11-15T18:00:00Z',
      }]));
    }
    if (url.includes('googleapis.com/youtube/v3/videos')) return json({ items: [] });
    if (url.includes('/git/trees/results')) {
      return json({
        tree: Object.keys(files).map((file) => ({ type: 'blob', path: file })),
      });
    }
    if (url.includes('/dispatches')) {
      dispatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    const contents = /\/contents\/([^?]+)/.exec(url);
    if (contents && method === 'GET') {
      const file = files[decodeURIComponent(contents[1])];
      if (!file) return json({ message: 'Not Found' }, 404);
      return json({ sha: 'sha-1', content: Buffer.from(JSON.stringify(file)).toString('base64') });
    }
    if (contents && method === 'PUT') {
      const body = JSON.parse(init.body);
      const decoded = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      puts.push({ path: decodeURIComponent(contents[1]), decoded });
      files[decodeURIComponent(contents[1])] = decoded;
      return json({ ok: true });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  try {
    const { default: handler } = await import(`../../netlify/functions/youtube-channel-sync.mjs?hold=${Date.now()}`);
    const held = await handler(new Request('https://example.test/'));
    assert.equal(held.status, 200);
    assert.equal(puts.some((put) => put.path.includes('Bekhorot-3')), false);
    const link = puts.find((put) => put.path === 'video-links/Bekhorot-4a.json');
    assert.equal(link.decoded.videoId, 'live0000001');
    assert.equal(link.decoded.pendingEdit.videoId, 'edit0000001');
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].client_payload.liveRecording, undefined);
    assert.equal(dispatches[0].client_payload.youtubeUrl.includes('edit0000001'), true);
    assert.ok(dispatches[0].client_payload.refs.includes('Bekhorot 3b'));
    assert.equal(puts.some((put) => put.path === 'catalog.json'), false);

    // Remembered already: the next run has nothing to write or start.
    puts.length = 0;
    const { default: unchanged } = await import(`../../netlify/functions/youtube-channel-sync.mjs?same=${Date.now()}`);
    await unchanged(new Request('https://example.test/'));
    assert.deepEqual(puts, []);
    assert.equal(dispatches.length, 1);

    files['by-video/edit0000001.json'] = { videoId: 'edit0000001', segments: [{}] };
    puts.length = 0;
    const { default: again } = await import(`../../netlify/functions/youtube-channel-sync.mjs?swap=${Date.now()}`);
    await again(new Request('https://example.test/'));
    const swapped = puts.filter((put) => put.path === 'video-links/Bekhorot-4a.json').at(-1);
    assert.equal(swapped.decoded.videoId, 'edit0000001');
    assert.equal(swapped.decoded.liveBroadcast, undefined);
    assert.equal(swapped.decoded.published, '2026-11-15T18:00:00Z');
    assert.equal(dispatches.length, 1);
    const catalog = puts.find((put) => put.path === 'catalog.json');
    assert.equal(catalog.decoded.tractates.Bekhorot.find((row) => row.daf === 4).regularEn.videoId, 'edit0000001');
    assert.equal(catalog.decoded.tractates.Bekhorot.find((row) => row.daf === 4).regularEn.liveBroadcast, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// The results branch as the live poll sees it.
function resultsBranch(files, { videos = [], feedStatus = 200 } = {}) {
  const puts = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('talmud_index.json')) return new Response(fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8'));
    if (url.includes('settings.json')) return json({ autoSyncNewUploads: true });
    if (url.includes('playlist_id=UULV')) return new Response(feedStatus === 200 ? feedXml([]) : '', { status: feedStatus });
    if (url.includes('googleapis.com/youtube/v3/videos')) return json({ items: videos });
    const contents = /\/contents\/([^?]+)/.exec(url);
    if (contents) {
      const name = decodeURIComponent(contents[1]);
      if (method === 'PUT') {
        files[name] = JSON.parse(Buffer.from(JSON.parse(init.body).content, 'base64').toString('utf8'));
        puts.push(name);
        return json({ ok: true });
      }
      if (!files[name]) return json({ message: 'Not Found' }, 404);
      return json({ sha: 'sha-1', content: Buffer.from(JSON.stringify(files[name])).toString('base64') });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { fetchImpl, puts };
}

// As it stood on 22 December 2026: the edit was six days old, had left the
// 15-item feed, and its caption job had never succeeded.
function heldArakhin29() {
  const held = {
    type: 'youtube', videoId: 'Mc30Vp2Mqqc', label: 'Daf Yomi Arachin Daf 29 by R’ Eli Stefansky (unedited)',
    source: 'live-auto', liveBroadcast: true, liveStatus: 'finished', durationSeconds: 3853,
    actualEndTime: '2026-12-16T06:16:30Z', locked: false,
    pendingEdit: {
      videoId: 'VYkiOPpzIL0', label: "Daf Yomi Arachin Daf 29 by R' Eli Stefansky",
      coveredRefs: ['Arakhin 28b', 'Arakhin 29a', 'Arakhin 29b'], dispatchedAt: '2026-12-19T23:01:29.430Z',
    },
  };
  return {
    'video-links/Arakhin-29a.json': held,
    'video-links/Arakhin-29b.json': structuredClone(held),
    'catalog.json': {
      tractates: { Arakhin: [{ daf: 29, regularEn: { videoId: 'Mc30Vp2Mqqc', label: held.label, amud: 'a', liveBroadcast: true, liveStatus: 'finished' } }] },
    },
  };
}

test('an edit that left every feed is still swapped in by the poll, even while YouTube does not answer', async () => {
  const files = heldArakhin29();
  const { fetchImpl } = resultsBranch(files, { feedStatus: 503 });
  const now = new Date('2026-12-22T08:00:00Z');
  const result = await pollLive({ fetchImpl, token: 'token', apiKey: 'key', callback: '', now });
  assert.deepEqual(result.swaps.swapped, [{ ref: 'Arakhin 29a', videoId: 'Mc30Vp2Mqqc', editId: 'VYkiOPpzIL0' }]);
  for (const amud of ['a', 'b']) {
    assert.equal(files[`video-links/Arakhin-29${amud}.json`].videoId, 'VYkiOPpzIL0');
    assert.equal(files[`video-links/Arakhin-29${amud}.json`].liveBroadcast, undefined);
  }
  const row = files['catalog.json'].tractates.Arakhin[0].regularEn;
  assert.equal(row.videoId, 'VYkiOPpzIL0');
  assert.equal(row.liveBroadcast, undefined);
});

test('the poll swaps before it asks YouTube, so an unreachable YouTube cannot stop it', async () => {
  const files = heldArakhin29();
  const { fetchImpl } = resultsBranch(files);
  const down = async (input, init) => {
    if (String(input).includes('youtube.com/feeds')) throw new TypeError('fetch failed');
    return fetchImpl(input, init);
  };
  await assert.rejects(pollLive({ fetchImpl: down, token: 'token', apiKey: 'key', callback: '', now: new Date('2026-12-22T08:00:00Z') }));
  assert.equal(files['catalog.json'].tractates.Arakhin[0].regularEn.videoId, 'VYkiOPpzIL0');
});

test('a live recording stays when no edit of that shiur is known', async () => {
  const files = heldArakhin29();
  for (const amud of ['a', 'b']) delete files[`video-links/Arakhin-29${amud}.json`].pendingEdit;
  const { fetchImpl, puts } = resultsBranch(files);
  const entries = [{ videoId: 'Mc30Vp2Mqqc', title: files['video-links/Arakhin-29a.json'].label }];
  const result = await swapPendingEdits(entries, { fetchImpl, token: 'token', lookup, now: new Date('2026-12-22T08:00:00Z') });
  assert.deepEqual(result, { swapped: [], problems: [] });
  assert.deepEqual(puts, []);
});

test('a swap that stopped half way is finished on the next poll', async () => {
  const files = heldArakhin29();
  files['video-links/Arakhin-29a.json'] = editedLinkFrom(files['video-links/Arakhin-29a.json']);
  const { fetchImpl } = resultsBranch(files);
  const entries = [{ videoId: 'Mc30Vp2Mqqc', title: files['video-links/Arakhin-29b.json'].label }];
  await swapPendingEdits(entries, { fetchImpl, token: 'token', lookup });
  assert.equal(files['video-links/Arakhin-29b.json'].videoId, 'VYkiOPpzIL0');
  assert.equal(files['catalog.json'].tractates.Arakhin[0].regularEn.videoId, 'VYkiOPpzIL0');
});

test('rewriting a live link keeps the edit it is waiting on', async () => {
  const files = heldArakhin29();
  files['by-video/Mc30Vp2Mqqc.json'] = { videoId: 'Mc30Vp2Mqqc', segments: [{}] };
  const now = new Date('2026-12-16T08:00:00Z');
  for (const amud of ['a', 'b']) files[`video-links/Arakhin-29${amud}.json`].pendingEdit.dispatchedAt = '2026-12-16T07:30:00Z';
  const { fetchImpl, puts } = resultsBranch(files);
  // YouTube now reports another length, so the link is written again.
  const groups = planGroups([{
    videoId: 'Mc30Vp2Mqqc', title: files['video-links/Arakhin-29a.json'].label, liveStatus: 'finished',
    durationSeconds: 3900, actualEndTime: '2026-12-16T06:16:30Z',
  }], lookup);
  await publishGroups({ groups, fetchImpl, token: 'token', lookup, now });
  assert.ok(puts.includes('video-links/Arakhin-29a.json'));
  assert.equal(files['video-links/Arakhin-29a.json'].durationSeconds, 3900);
  assert.equal(files['video-links/Arakhin-29a.json'].pendingEdit.videoId, 'VYkiOPpzIL0');
});
