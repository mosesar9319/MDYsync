// Recent uploads whose caption job failed are sent again, a few at a time,
// and only one an hour while nothing is getting through.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  daysUntilDaf, FIRST_WAIT_MS, JOBS_PER_RUN, MAX_TRIES, planRetries, RETRY_WAIT_MS, unsyncedUploads,
} from '../../shared/missed-syncs.mjs';
import { buildTalmudLookup } from '../../shared/mdy-channel.mjs';
import { retryMissedSyncs } from '../../netlify/functions/retry-missed-syncs.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const talmud = fs.readFileSync(path.join(ROOT, 'talmud_index.json'), 'utf8');
const lookup = buildTalmudLookup(JSON.parse(talmud));
const NOW = new Date('2026-12-22T08:41:00Z');
const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3600000;

const CATALOG = {
  tractates: {
    Bekhorot: [{ daf: 2, regularEn: { videoId: 'old00000001', label: "Daf Yomi Bechoros Daf 2 by R' Eli Stefansky" } }],
    Arakhin: [
      {
        daf: 30,
        regularEn: { videoId: 'missed00001', label: "Daf Yomi Arachin Daf 30 by R' Eli Stefansky" },
        chazarahEn: { videoId: 'synced00001', label: "Chazarah Daf Yomi Arachin Daf 30 by R' Eli Stefansky" },
      },
      { daf: 32, regularEn: { videoId: 'live0000001', label: 'Daf Yomi Arachin Daf 32 by R’ Eli Stefansky (unedited)', liveBroadcast: true } },
      { daf: 33, regularEn: { videoId: 'byhand00001', label: 'A shiur somebody linked' } },
    ],
  },
};

test('the day of a daf follows the cycle', () => {
  assert.equal(daysUntilDaf('Temurah', 2, NOW), 0);
  assert.equal(daysUntilDaf('Arakhin', 34, NOW), -1);
  assert.equal(daysUntilDaf('Nothing', 2, NOW), null);
});

test('only recent finished uploads with no alignment of their own are waiting', () => {
  const aligned = new Set(['Chazarah-Daf-synced00001.json']);
  assert.deepEqual(unsyncedUploads({ catalog: CATALOG, aligned, lookup, now: NOW }), [
    { videoId: 'missed00001', variant: 'regular', language: 'en', refs: ['Arakhin 29b', 'Arakhin 30a', 'Arakhin 30b'] },
  ]);
});

const videos = (count) => Array.from({ length: count }, (_, i) => ({ videoId: `video${i}`, refs: [] }));

test('one just noticed is given time for its first job, then sent', () => {
  const missing = videos(5);
  const first = planRetries({ missing, record: null, now: NOW });
  assert.deepEqual(first.send, []);
  assert.equal(first.changed, true);
  const later = planRetries({ missing, record: first.record, now: new Date(NOW.getTime() + FIRST_WAIT_MS) });
  assert.equal(later.send.length, JOBS_PER_RUN);
  assert.equal(later.record.videos.video0.tries, 1);
  assert.equal(later.record.videos.video4.tries, 0);
});

test('while nothing gets through, one is sent an hour, each time another; a success opens it up', () => {
  const missing = videos(4);
  const noticed = { lastAt: ago(20 * HOUR), tries: 0 };
  const videosNow = { video0: { lastAt: ago(3 * HOUR), tries: 1 }, video1: noticed, video2: noticed, video3: noticed };
  const stuck = planRetries({ missing, record: { videos: videosNow }, now: NOW });
  assert.equal(stuck.failing, true);
  assert.deepEqual(stuck.send.map((video) => video.videoId), ['video1']);
  const working = planRetries({ missing: missing.slice(1), record: { videos: videosNow }, now: NOW });
  assert.equal(working.failing, false);
  assert.equal(working.send.length, 3);
  assert.ok(working.record.videos.video0);   // kept for now, as the sign that jobs get through
});

test('a video is not sent for ever, and a synced one is forgotten', () => {
  const record = { videos: {
    video0: { lastAt: ago(RETRY_WAIT_MS), tries: MAX_TRIES },
    gone: { lastAt: ago(RETRY_WAIT_MS), tries: 2 },
  } };
  const plan = planRetries({ missing: videos(1), record, now: NOW });
  assert.deepEqual(plan.send, []);
  assert.deepEqual(Object.keys(plan.record.videos), ['video0']);
});

function site({ autoSync = true, record = null, putStatus = 200 } = {}) {
  const puts = [];
  const dispatches = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const file = (body) => json({ sha: 'sha-1', content: Buffer.from(JSON.stringify(body)).toString('base64') });
    if (url.includes('talmud_index.json')) return new Response(talmud);
    if (url.includes('settings.json')) return json({ autoSyncNewUploads: autoSync });
    if (url.endsWith('/git/trees/results:by-video')) return json({ tree: [{ path: 'Chazarah-Daf-synced00001.json' }] });
    if (url.endsWith('/dispatches')) { dispatches.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
    if (init.method === 'PUT') { puts.push(url); return json({}, putStatus); }
    if (url.includes('catalog.json')) return file(CATALOG);
    if (url.includes('missed-syncs.json')) return record ? file(record) : json({}, 404);
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, puts, dispatches };
}

test('the hourly function sends the caption job for what is due', async () => {
  const record = { videos: { missed00001: { lastAt: ago(5 * HOUR), tries: 0 } } };
  const due = site({ record });
  const result = await retryMissedSyncs({ fetchImpl: due.fetchImpl, token: 'token', now: NOW });
  assert.deepEqual(result.sent, ['missed00001']);
  assert.equal(due.dispatches[0].event_type, 'run-ocr-job');
  assert.deepEqual(due.dispatches[0].client_payload.refs, ['Arakhin 29b', 'Arakhin 30a', 'Arakhin 30b']);
  assert.equal(due.puts.length, 1);
  // Not counted, not sent.
  const unsaved = site({ record, putStatus: 409 });
  await assert.rejects(retryMissedSyncs({ fetchImpl: unsaved.fetchImpl, token: 'token', now: NOW }));
  assert.equal(unsaved.dispatches.length, 0);
  // Off with the same switch as new uploads.
  const off = site({ record, autoSync: false });
  await retryMissedSyncs({ fetchImpl: off.fetchImpl, token: 'token', now: NOW });
  assert.equal(off.dispatches.length + off.puts.length, 0);
});
