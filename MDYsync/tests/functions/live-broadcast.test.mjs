// Phase 1 live detection. No network, no GitHub writes, no search.list.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  advanceLengthCheck,
  chooseLiveRecording,
  describeLiveVideo,
  hubFieldsFromUrl,
  leaseRenewalDue,
  parseAtomVideoIds,
  parseIsoDuration,
  selectRecording,
  shouldDispatchLiveAlignment,
  shouldDispatchLiveCaptions,
  shouldHighlightWords,
  videosListUrl,
  webSubVerification,
  WEBSUB_TOPIC,
} from '../../shared/live-broadcast.mjs';
import { buildTalmudLookup, parseChannelTitle } from '../../shared/mdy-channel.mjs';
import { ingestDescribed, planGroups, pollLive } from '../../shared/live-publish.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const lookup = buildTalmudLookup(JSON.parse(fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8')));
const NOW = new Date('2026-11-14T20:00:00Z');

const ENGLISH_LIVE = {
  id: 'aK6dGXjrTDw',
  snippet: {
    title: "Daf Yomi Bechoros Daf 57 by R' Eli Stefansky (unedited)",
    channelId: 'UCKwQa5DB_VR98ac_r-Wyl-g',
    publishedAt: '2026-11-13T13:15:11+00:00',
    liveBroadcastContent: 'live',
  },
  contentDetails: { duration: 'PT1H14M57S' },
  liveStreamingDetails: { actualStartTime: '2026-11-13T13:15:11Z' },
};

const HEBREW_LIVE = {
  id: 'Jm2dsXpe4KA',
  snippet: {
    title: 'מרכז דף יומי -  בכורות דף נח. - ר\' אלי סטפנסקי שליט"א (לא ערוך)',
    channelId: 'UCKwQa5DB_VR98ac_r-Wyl-g',
    publishedAt: '2026-11-14T20:33:00+00:00',
    liveBroadcastContent: 'live',
  },
  contentDetails: { duration: 'PT1H10M39S' },
  liveStreamingDetails: { actualStartTime: '2026-11-14T20:33:00Z' },
};

test('the real unedited titles parse as the main shiur, not Chazarah', () => {
  const english = parseChannelTitle(ENGLISH_LIVE.snippet.title, lookup);
  assert.deepEqual(
    { tractate: english.tractate, daf: english.daf, variant: english.variant, language: english.language },
    { tractate: 'Bekhorot', daf: 57, variant: 'regular', language: 'en' },
  );
  const hebrew = parseChannelTitle(HEBREW_LIVE.snippet.title, lookup);
  assert.equal(hebrew.daf, 58);
  assert.equal(hebrew.language, 'he');
  assert.equal(hebrew.variant, 'regular');
  const chazarah = parseChannelTitle('CHAZARAH - Bechoros Daf 56 | Nothing but the Daf', lookup);
  assert.equal(chazarah.variant, 'chazarah');
  assert.equal(planGroups([{ ...describeLiveVideo({
    id: 'chaz0000001',
    snippet: { title: chazarah && 'CHAZARAH - Bechoros Daf 56 | Nothing but the Daf', channelId: 'UCKwQa5DB_VR98ac_r-Wyl-g', liveBroadcastContent: 'live', publishedAt: NOW.toISOString() },
    liveStreamingDetails: { actualStartTime: NOW.toISOString() },
  }) }], lookup).length, 0);
});

test('videos.list describes a broadcast and ignores a normal upload', () => {
  const live = describeLiveVideo(ENGLISH_LIVE);
  assert.equal(live.liveStatus, 'live');
  assert.equal(live.durationSeconds, 1 * 3600 + 14 * 60 + 57);
  assert.equal(parseIsoDuration('PT45S'), 45);
  const upload = describeLiveVideo({ id: 'finalcut111', snippet: { liveBroadcastContent: 'none', title: 'edited' } });
  assert.equal(upload, null);
  assert.equal(videosListUrl(['aK6dGXjrTDw'], 'key').includes('search'), false);
  assert.match(videosListUrl(['aK6dGXjrTDw'], 'key'), /part=snippet,contentDetails,liveStreamingDetails,status/);
});

test('an edited link is never replaced, and two live ids keep the first', () => {
  const edited = { videoId: 'edit0000001', liveBroadcast: false };
  const first = { videoId: 'live0000001', liveStatus: 'live', durationSeconds: 600, liveBroadcast: true };
  const second = { videoId: 'live0000002', liveStatus: 'live', durationSeconds: 30, title: 'restart' };
  assert.equal(chooseLiveRecording(edited, second), 'keep');
  assert.equal(chooseLiveRecording(first, second), 'keep');
  assert.equal(selectRecording(edited, [second]).action, 'keep');
  const kept = selectRecording(first, [second]);
  assert.equal(kept.action, 'keep');
});

test('of two finished live recordings, the longer one wins', () => {
  const short = { videoId: 'short000001', liveStatus: 'finished', durationSeconds: 120, liveBroadcast: true, actualStartTime: '2026-11-14T20:00:00Z' };
  const long = { videoId: 'long0000001', liveStatus: 'finished', durationSeconds: 4200, title: 'full', actualStartTime: '2026-11-14T20:05:00Z', publishedAt: '2026-11-14T20:05:00Z' };
  assert.equal(chooseLiveRecording(short, long), 'replace');
  assert.equal(chooseLiveRecording(long, short), 'keep');
  assert.equal(selectRecording(short, [long]).video.videoId, 'long0000001');
});

test('a stream that is on the air replaces a finished restart, not the other way around', () => {
  const finished = { videoId: 'dead0000001', liveStatus: 'finished', durationSeconds: 90, liveBroadcast: true };
  const onAir = { videoId: 'onair000001', liveStatus: 'live', durationSeconds: 600, title: 'on air', actualStartTime: '2026-11-14T21:00:00Z' };
  assert.equal(chooseLiveRecording(finished, onAir), 'replace');
  assert.equal(chooseLiveRecording({ ...onAir, liveBroadcast: true }, { ...finished, title: 'done' }), 'keep');
});

test('words stay unhighlighted while live, and a different video\'s alignment is not used', () => {
  const source = { liveBroadcast: true, liveStatus: 'live', videoId: 'aK6dGXjrTDw' };
  assert.equal(shouldHighlightWords(source, null), false);
  assert.equal(shouldHighlightWords(source, { videoId: 'other000001', segments: [{ start: 1 }] }), false);
  assert.equal(shouldHighlightWords({ ...source, liveStatus: 'finished' }, { videoId: 'other000001', segments: [{ start: 1 }] }), false);
  assert.equal(shouldHighlightWords(
    { liveBroadcast: true, liveStatus: 'finished', videoId: 'aK6dGXjrTDw' },
    { videoId: 'aK6dGXjrTDw', segments: [{ start: 1 }] },
  ), true);
  assert.equal(shouldHighlightWords({ videoId: 'edit0000001' }, null), true);
  assert.equal(shouldDispatchLiveAlignment(source), false);
});

test('the hub challenge is echoed and a bad token is refused', () => {
  const url = `https://dafsync.netlify.app/api/youtube-live-webhook?hub.mode=subscribe&hub.topic=${encodeURIComponent(WEBSUB_TOPIC)}&hub.challenge=abc123&hub.verify_token=secret&hub.lease_seconds=432000`;
  const fields = hubFieldsFromUrl(url);
  assert.deepEqual(webSubVerification(fields, { verifyToken: 'secret' }), { ok: true, status: 200, body: 'abc123' });
  assert.equal(webSubVerification(fields, { verifyToken: 'other' }).status, 404);
  assert.equal(webSubVerification({ ...fields, topic: 'https://example.test/feed' }, { verifyToken: 'secret' }).status, 404);
  assert.deepEqual(parseAtomVideoIds('<feed><entry><yt:videoId>aK6dGXjrTDw</yt:videoId></entry></feed>'), ['aK6dGXjrTDw']);
});

test('the lease is renewed only in the three daily windows', () => {
  assert.equal(leaseRenewalDue(new Date('2026-11-14T04:00:00Z')), true);
  assert.equal(leaseRenewalDue(new Date('2026-11-14T04:07:00Z')), false);
  assert.equal(leaseRenewalDue(new Date('2026-11-14T12:00:00Z')), true);
  assert.equal(leaseRenewalDue(new Date('2026-11-14T15:00:00Z')), false);
});

function githubFetch({ files, puts, calls }) {
  return async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    calls.push({ url, method });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('talmud_index.json')) {
      return new Response(fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8'));
    }
    if (url.includes('settings.json')) return json({ autoSyncNewUploads: false });
    if (url.includes('googleapis.com/youtube/v3/search')) throw new Error('search.list must not be called');
    if (url.includes('/dispatches')) throw new Error('live ingest must not dispatch a job');
    if (url.includes('pubsubhubbub')) return new Response('', { status: 202 });
    if (url.includes('playlist_id=UULV')) {
      return new Response(`<feed><entry><yt:videoId>aK6dGXjrTDw</yt:videoId><title>${ENGLISH_LIVE.snippet.title}</title><published>${ENGLISH_LIVE.snippet.publishedAt}</published></entry><entry><yt:videoId>old00000001</yt:videoId><title>Daf Yomi Menachos daf 10</title><published>2018-01-01T00:00:00Z</published></entry></feed>`);
    }
    if (url.includes('googleapis.com/youtube/v3/playlistItems')) return json({ items: [] });
    if (url.includes('googleapis.com/youtube/v3/videos')) {
      assert.match(url, /part=snippet,contentDetails,liveStreamingDetails,status/);
      assert.match(url, /aK6dGXjrTDw/);
      assert.equal(url.includes('old00000001'), false);
      return json({ items: [ENGLISH_LIVE] });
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
      puts.push({ path: decodeURIComponent(contents[1]), decoded, message: body.message, branch: body.branch });
      return json({ ok: true });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
}

test('a recent English live id is linked for both amudim and does not start OCR', async () => {
  const puts = [];
  const calls = [];
  const files = {};
  const described = describeLiveVideo(ENGLISH_LIVE);
  const result = await ingestDescribed([described], {
    fetchImpl: githubFetch({ files, puts, calls }),
    token: 'token',
    lookup,
    now: NOW,
  });
  assert.deepEqual(result.dispatched, []);
  assert.equal(calls.some((call) => call.url.includes('/dispatches')), false);
  const links = puts.filter((put) => put.path.startsWith('video-links/'));
  assert.deepEqual(links.map((put) => put.path).sort(), [
    'video-links/Bekhorot-57a.json',
    'video-links/Bekhorot-57b.json',
  ]);
  assert.equal(links[0].decoded.liveBroadcast, true);
  assert.equal(links[0].decoded.liveStatus, 'live');
  assert.equal(links[0].decoded.videoId, 'aK6dGXjrTDw');
  assert.equal(links[0].decoded.locked, false);
  assert.equal(links[0].branch, 'results');
  assert.equal(links.some((put) => put.path.includes('56')), false);
  const catalog = puts.find((put) => put.path === 'catalog.json');
  const row = catalog.decoded.tractates.Bekhorot.find((item) => item.daf === 57);
  assert.equal(row.regularEn.liveBroadcast, true);
  assert.equal(row.regularEn.liveStatus, 'live');
  assert.equal(row.regularEn.videoId, 'aK6dGXjrTDw');
});

test('the poll verifies with videos.list and leaves an edited link in place', async () => {
  const puts = [];
  const calls = [];
  const files = {
    'video-links/Bekhorot-57a.json': { videoId: 'edit0000001', label: 'edited', source: 'channel-auto' },
    'video-links/Bekhorot-57b.json': { videoId: 'edit0000001', label: 'edited', source: 'channel-auto' },
    'catalog.json': { tractates: { Bekhorot: [{ daf: 57, regularEn: { videoId: 'edit0000001', label: 'edited', amud: 'a' } }] } },
  };
  const result = await pollLive({
    fetchImpl: githubFetch({ files, puts, calls }),
    token: 'token',
    apiKey: 'test-key',
    callback: 'https://dafsync.netlify.app/api/youtube-live-webhook',
    verifyToken: 'secret',
    now: new Date('2026-11-14T04:00:00Z'),
  });
  assert.equal(result.renewed, true);
  assert.deepEqual(result.dispatched, []);
  assert.equal(calls.some((call) => call.url.includes('/youtube/v3/search')), false);
  assert.equal(calls.some((call) => call.url.includes('/dispatches')), false);
  assert.ok(calls.some((call) => call.url.includes('pubsubhubbub') && call.method === 'POST'));
  assert.deepEqual(result.checked, ['aK6dGXjrTDw']);
  assert.equal(puts.some((put) => put.path.startsWith('video-links/')), false);
  assert.ok(result.skipped.some((item) => item.reason === 'edited upload stays'));
});

test('length has to agree for ten minutes before a kept finished recording is aligned once', async () => {
  const first = advanceLengthCheck(null, 4497, new Date('2026-11-14T19:40:00Z'));
  assert.equal(first.stable, false);
  const tooSoon = advanceLengthCheck(first.lengthCheck, 4498, new Date('2026-11-14T19:45:00Z'));
  assert.equal(tooSoon.stable, false);
  const held = advanceLengthCheck(first.lengthCheck, 4497, new Date('2026-11-14T19:50:00Z'));
  assert.equal(held.stable, true);
  assert.equal(advanceLengthCheck(first.lengthCheck, 4600, new Date('2026-11-14T20:00:00Z')).stable, false);
  const base = {
    autoSync: true, liveStatus: 'finished', actualEndTime: '2026-11-14T14:30:00Z',
    lengthStable: true, isKept: true,
  };
  assert.equal(shouldDispatchLiveAlignment(base), true);
  assert.equal(shouldDispatchLiveAlignment({ ...base, autoSync: false }), false);
  assert.equal(shouldDispatchLiveAlignment({ ...base, isKept: false }), false);
  assert.equal(shouldDispatchLiveAlignment({ ...base, alreadyAligned: true }), false);
  assert.equal(shouldDispatchLiveAlignment({ ...base, outcome: 'rejected-captions' }), false);
  assert.equal(shouldDispatchLiveAlignment({ ...base, liveStatus: 'live' }), false);

  const puts = [];
  const dispatches = [];
  const finished = describeLiveVideo({
    ...ENGLISH_LIVE,
    snippet: { ...ENGLISH_LIVE.snippet, liveBroadcastContent: 'none' },
    liveStreamingDetails: { actualStartTime: '2026-11-13T13:15:11Z', actualEndTime: '2026-11-13T14:30:08Z' },
  });
  const link = {
    videoId: 'aK6dGXjrTDw', liveBroadcast: true, liveStatus: 'finished',
    durationSeconds: finished.durationSeconds, label: ENGLISH_LIVE.snippet.title,
    lengthCheck: { seconds: finished.durationSeconds, firstSeenAt: '2026-11-14T19:40:00Z' },
  };
  const files = {
    'video-links/Bekhorot-57a.json': link,
    'video-links/Bekhorot-57b.json': { ...link },
  };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/dispatches')) {
      dispatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    return githubFetch({ files, puts, calls: [] })(input, init);
  };
  const result = await ingestDescribed([finished], {
    fetchImpl, token: 'token', lookup, autoSync: true, now: new Date('2026-11-14T20:00:00Z'),
  });
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].event_type, 'run-ocr-job');
  assert.equal(dispatches[0].client_payload.liveRecording, true);
  assert.equal(dispatches[0].client_payload.expectedDurationSeconds, finished.durationSeconds);
  assert.equal(dispatches[0].client_payload.youtubeUrl.includes('aK6dGXjrTDw'), true);
  assert.ok(dispatches[0].client_payload.refs.includes('Bekhorot 57a'));
  assert.equal(result.dispatched[0].videoId, 'aK6dGXjrTDw');
  const written = puts.find((put) => put.path === 'video-links/Bekhorot-57a.json').decoded;
  files['video-links/Bekhorot-57a.json'] = written;
  files['video-links/Bekhorot-57b.json'] = puts.find((put) => put.path === 'video-links/Bekhorot-57b.json').decoded;
  const again = await ingestDescribed([finished], {
    fetchImpl, token: 'token', lookup, autoSync: true, now: new Date('2026-11-14T20:10:00Z'),
  });
  assert.equal(dispatches.length, 1);
  assert.deepEqual(again.dispatched, []);
});

test('a reader is started for a stream that is on the air: once, and again only if it went silent', () => {
  const at = (minutes) => new Date(Date.parse('2026-11-14T20:00:00Z') + minutes * 60000);
  const base = { autoSync: true, liveStatus: 'live', isKept: true };
  assert.equal(shouldDispatchLiveCaptions(base, at(0)), true);
  assert.equal(shouldDispatchLiveCaptions({ ...base, autoSync: false }, at(0)), false);
  assert.equal(shouldDispatchLiveCaptions({ ...base, liveStatus: 'finished' }, at(0)), false);
  assert.equal(shouldDispatchLiveCaptions({ ...base, liveStatus: 'upcoming' }, at(0)), false);
  assert.equal(shouldDispatchLiveCaptions({ ...base, isKept: false }, at(0)), false);
  assert.equal(shouldDispatchLiveCaptions(null, at(0)), false);
  const started = { ...base, dispatchedAt: at(0).toISOString() };
  // A job takes a few minutes to install and join; it is given that long.
  assert.equal(shouldDispatchLiveCaptions({ ...started, readerHeardAt: null }, at(5)), false);
  // Never heard from at all after that: start another.
  assert.equal(shouldDispatchLiveCaptions({ ...started, readerHeardAt: null }, at(9)), true);
  // Heard from a moment ago: it is running.
  assert.equal(shouldDispatchLiveCaptions({ ...started, readerHeardAt: at(8.5).toISOString() }, at(9)), false);
  // Heard from, then nothing for three minutes: it stopped.
  assert.equal(shouldDispatchLiveCaptions({ ...started, readerHeardAt: at(20).toISOString() }, at(24)), true);
  // Where nobody can say whether it is running, one start is all there is.
  assert.equal(shouldDispatchLiveCaptions(started, at(60)), false);
});

test('the poll starts the reader when a stream goes live, records it on the link, and does not start a second one', async () => {
  const puts = [];
  const dispatches = [];
  const files = {};
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/dispatches')) {
      dispatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    return githubFetch({ files, puts, calls: [] })(input, init);
  };
  const keep = () => {
    for (const put of puts.splice(0)) files[put.path] = put.decoded;
  };
  const live = describeLiveVideo(ENGLISH_LIVE);
  const at = (minutes) => new Date(NOW.getTime() + minutes * 60000);
  const heard = { at: null, asked: 0 };
  const liveReaderHeardAt = async (videoId) => {
    assert.equal(videoId, 'aK6dGXjrTDw');
    heard.asked += 1;
    return heard.at;
  };
  const run = (minutes, extra = {}) => ingestDescribed([live], {
    fetchImpl, token: 'token', lookup, autoSync: true, now: at(minutes), liveReaderHeardAt, ...extra,
  });

  const first = await run(0);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].event_type, 'run-live-caption-job');
  assert.deepEqual(dispatches[0].client_payload, {
    videoId: 'aK6dGXjrTDw',
    refs: ['Bekhorot 56b', 'Bekhorot 57a', 'Bekhorot 57b'],
  });
  assert.deepEqual(first.dispatched, [{ videoId: 'aK6dGXjrTDw', liveCaptions: true }]);
  assert.equal(heard.asked, 0); // nothing to ask about before the first start
  const link = puts.find((put) => put.path === 'video-links/Bekhorot-57a.json').decoded;
  assert.equal(link.liveCaptionsDispatchedAt, at(0).toISOString());
  assert.equal(link.liveStatus, 'live');
  assert.equal(link.alignmentDispatchedAt, undefined);
  keep();

  // Two minutes on the job is still installing: nothing is started or written.
  const soon = await run(2);
  assert.equal(dispatches.length, 1);
  assert.deepEqual(soon.dispatched, []);
  assert.equal(puts.length, 0);

  // Ten minutes on and the reader is sending: left alone.
  heard.at = at(9.5).toISOString();
  await run(10);
  assert.equal(dispatches.length, 1);
  assert.equal(puts.length, 0);

  // It then goes quiet for three minutes: another is started, and the link
  // remembers when.
  await run(13);
  assert.equal(dispatches.length, 2);
  assert.equal(puts.find((put) => put.path === 'video-links/Bekhorot-57a.json').decoded.liveCaptionsDispatchedAt, at(13).toISOString());
  keep();

  // A lookup that fails is not a reason to start readers.
  await run(40, { liveReaderHeardAt: async () => { throw new Error('store is down'); } });
  assert.equal(dispatches.length, 2);
  // Nor is having no lookup at all.
  await run(41, { liveReaderHeardAt: null });
  assert.equal(dispatches.length, 2);

  // The setting off: no reader, whatever the link says.
  await run(60, { autoSync: false });
  assert.equal(dispatches.length, 2);

  // When the stream is over the time stays on the link and nothing more starts.
  const finished = describeLiveVideo({
    ...ENGLISH_LIVE,
    snippet: { ...ENGLISH_LIVE.snippet, liveBroadcastContent: 'none' },
    liveStreamingDetails: { actualStartTime: '2026-11-13T13:15:11Z', actualEndTime: '2026-11-13T14:30:08Z' },
  });
  await ingestDescribed([finished], { fetchImpl, token: 'token', lookup, autoSync: true, now: at(90), liveReaderHeardAt });
  assert.equal(dispatches.filter((body) => body.event_type === 'run-live-caption-job').length, 2);
  const after = puts.find((put) => put.path === 'video-links/Bekhorot-57a.json').decoded;
  assert.equal(after.liveStatus, 'finished');
  assert.equal(after.liveCaptionsDispatchedAt, at(13).toISOString());
});

test('a reader that cannot be started does not undo the live link', async () => {
  const puts = [];
  const fetchImpl = async (input, init = {}) => {
    if (String(input).includes('/dispatches')) return new Response('no', { status: 500 });
    return githubFetch({ files: {}, puts, calls: [] })(input, init);
  };
  const result = await ingestDescribed([describeLiveVideo(ENGLISH_LIVE)], {
    fetchImpl, token: 'token', lookup, autoSync: true, now: NOW,
  });
  assert.deepEqual(result.dispatched, []);
  assert.ok(result.skipped.some((item) => /live caption dispatch returned 500/.test(item.reason)));
  assert.deepEqual(puts.filter((put) => put.path.startsWith('video-links/')).map((put) => put.path).sort(), [
    'video-links/Bekhorot-57a.json',
    'video-links/Bekhorot-57b.json',
  ]);
  assert.equal(result.published.length, 2);
});

test('a finished live id still gets aligned after it leaves the Live-tab feed', async () => {
  const now = new Date('2026-11-15T07:00:00Z');
  const title = "Daf Yomi Bechoros Daf 58 by R' Eli Stefansky (unedited)";
  const link = {
    videoId: 'T70KGQVCsCw', liveBroadcast: true, liveStatus: 'finished',
    durationSeconds: 4450, label: title, source: 'live-auto',
    actualEndTime: '2026-11-15T06:22:56Z',
    lengthCheck: { seconds: 4450, firstSeenAt: '2026-11-15T06:25:01.334Z' },
  };
  const files = {
    'catalog.json': {
      tractates: { Bekhorot: [{ daf: 58, regularEn: { videoId: 'T70KGQVCsCw', label: title, amud: 'a', liveBroadcast: true, liveStatus: 'finished' } }] },
    },
    'video-links/Bekhorot-58a.json': link,
    'video-links/Bekhorot-58b.json': { ...link },
  };
  const dispatches = [];
  const puts = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('playlist_id=UULV')) return new Response('missing', { status: 404 });
    if (url.includes('talmud_index.json')) return new Response(fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8'));
    if (url.includes('settings.json')) return json({ autoSyncNewUploads: true });
    if (url.includes('googleapis.com/youtube/v3/videos')) {
      assert.match(url, /T70KGQVCsCw/);
      return json({ items: [{
        id: 'T70KGQVCsCw',
        status: { privacyStatus: 'public' },
        snippet: {
          title, channelId: 'UCKwQa5DB_VR98ac_r-Wyl-g',
          publishedAt: '2026-11-15T05:08:45Z', liveBroadcastContent: 'none',
        },
        contentDetails: { duration: 'PT1H14M10S' },
        liveStreamingDetails: { actualStartTime: '2026-11-15T05:08:45Z', actualEndTime: '2026-11-15T06:22:56Z' },
      }] });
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
      puts.push({ path: decodeURIComponent(contents[1]), decoded: JSON.parse(Buffer.from(body.content, 'base64').toString('utf8')) });
      return json({ ok: true });
    }
    if (url.includes('pubsubhubbub')) return new Response('', { status: 202 });
    throw new Error(`unexpected ${method} ${url}`);
  };
  const result = await pollLive({
    fetchImpl, token: 'token', apiKey: 'key', now,
  });
  assert.equal(result.feedError, 'YouTube live feed returned 404');
  assert.deepEqual(result.checked, ['T70KGQVCsCw']);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].client_payload.liveRecording, true);
  assert.equal(dispatches[0].client_payload.youtubeUrl.includes('T70KGQVCsCw'), true);
  assert.equal(dispatches[0].client_payload.expectedDurationSeconds, 4450);
  const written = puts.find((put) => put.path === 'video-links/Bekhorot-58a.json');
  assert.equal(written.decoded.alignmentDispatchedAt, now.toISOString());
  assert.equal(written.decoded.videoId, 'T70KGQVCsCw');
});

test('a stream is found through the uploads list while the feed is down', async () => {
  const puts = [];
  const calls = [];
  const base = githubFetch({ files: {}, puts, calls });
  const uploads = { items: [
    { contentDetails: { videoId: 'aK6dGXjrTDw', videoPublishedAt: ENGLISH_LIVE.snippet.publishedAt }, snippet: { title: ENGLISH_LIVE.snippet.title } },
    { contentDetails: { videoId: 'old00000001', videoPublishedAt: '2018-01-01T00:00:00Z' }, snippet: { title: 'Daf Yomi Menachos daf 10' } },
  ] };
  const poll = (listing) => pollLive({
    fetchImpl: async (input, init) => {
      if (String(input).includes('playlist_id=UULV')) return new Response('down', { status: 503 });
      if (String(input).includes('/playlistItems')) return listing(String(input));
      return base(input, init);
    },
    token: 'token', apiKey: 'test-key', now: NOW,
  });
  const found = await poll((url) => {
    assert.match(url, /playlistId=UUKwQa5DB_VR98ac_r-Wyl-g&/);
    return Response.json(uploads);
  });
  assert.equal(found.feedError, 'YouTube live feed returned 503');
  assert.deepEqual(found.checked, ['aK6dGXjrTDw']);
  assert.ok(puts.some((put) => put.path === 'video-links/Bekhorot-57a.json' && put.decoded.liveStatus === 'live'));

  // Both roads down: nothing is found, and the poll says why.
  const nothing = await poll(() => new Response('no', { status: 403 }));
  assert.equal(nothing.uploadsError, 'YouTube uploads list returned 403');
  assert.deepEqual(nothing.checked, []);
});

test('the webhook repeats the hub challenge as plain text', async () => {
  globalThis.Netlify = { env: { get: (key) => (key === 'YOUTUBE_WEBSUB_TOKEN' ? 'secret' : '') } };
  const { default: handler } = await import(`../../netlify/functions/youtube-live-webhook.mjs?${Date.now()}`);
  const url = `https://dafsync.netlify.app/api/youtube-live-webhook?hub.mode=subscribe&hub.topic=${encodeURIComponent(WEBSUB_TOPIC)}&hub.challenge=challenge-token&hub.verify_token=secret`;
  const response = await handler(new Request(url));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'challenge-token');
  assert.match(response.headers.get('content-type'), /text\/plain/);
});
