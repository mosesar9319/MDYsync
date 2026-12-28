#!/usr/bin/env node
// Keeps what was synced by hand (studio/sync/) when a shiur is synced again.
//
//   node apply-manual-syncs.mjs --results <results checkout>
//   node apply-manual-syncs.mjs --results <results checkout> --undo
//
// Without --undo: goes over manual-syncs/. A shiur whose published sync does not
// have its hand-synced words in it has just been synced again: that new sync is
// kept as manual-plain/<name>.json and the words are put into it, in by-video/
// and in the by-ref/ files that hold the same sync. The workflows that publish a
// sync run this before they commit. A word whose text has changed on Sefaria is
// left out, and said so.
//
// --undo puts the engine's own sync back in those files, for a tool that changes
// a published sync in place (caption-patch.yml, straighten-voice-syncs.yml): it
// works on the engine's sync, and the words are put in again after it.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPlacements, dafCopies, pathsOf, sameSync } from '../sync-report.mjs';

export function applyAll(results, { undo = false, log = console.log } = {}) {
  const folder = join(results, 'manual-syncs');
  if (!existsSync(folder)) return [];
  const read = (path) => (existsSync(join(results, path)) ? JSON.parse(readFileSync(join(results, path), 'utf8')) : null);
  const write = (path, document) => {
    mkdirSync(dirname(join(results, path)), { recursive: true });
    writeFileSync(join(results, path), `${JSON.stringify(document, null, 2)}\n`);
  };
  const changed = [];
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.json')).sort()) {
    const name = basename(file, '.json');
    const paths = pathsOf(name);
    const published = read(paths.video);
    const { placements = [], savedAt = null } = read(paths.manual) || {};
    if (!published || !placements.length || Boolean(published.manualSync) !== undo) continue;
    let next;
    if (undo) {
      next = read(paths.plain);
      if (!next) { log(`${name}: the engine's own sync was not kept; left as it is`); continue; }
    } else {
      const { alignment, placed, refused } = applyPlacements(published, placements, savedAt);
      for (const { placement, why } of refused) log(`${name}: ${placement.ref} words ${placement.w0}-${placement.w1} left out. ${why}`);
      write(paths.plain, published);
      next = alignment;
      log(`${name}: ${placed} of ${placements.length} phrases synced by hand put back`);
    }
    for (const path of dafCopies(name, published)) if (sameSync(read(path), published)) write(path, next);
    write(paths.video, next);
    changed.push(name);
  }
  return changed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--results');
  if (at < 0 || !process.argv[at + 1]) {
    console.error('Usage: apply-manual-syncs.mjs --results <results checkout> [--undo]');
    process.exit(2);
  }
  applyAll(process.argv[at + 1], { undo: process.argv.includes('--undo') });
}
