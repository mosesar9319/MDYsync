import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// .github/scripts/mdy-video.sh decides whether the caption job reads MDY's own
// copy of a shiur or YouTube's. curl, yt-dlp and ffprobe are stand-ins here.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../../../.github/scripts/mdy-video.sh');

function run({ youtube = '3931.7 not_live 1', type = 'video/mp4', seconds = '3931.73', codec = 'h264',
  title = "Daf Yomi Temurah Daf 4 by R' Eli Stefansky" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mdy-video-'));
  const tool = (name, body) => { writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, name), 0o755); };
  tool('curl', `echo "$*" >> "${dir}/curl.log"
case "$*" in
  *oembed*) printf '%s' '${JSON.stringify({ title }).replace(/'/g, "'\\''")}' ;;
  *content_type*) printf '%s' '${type}' ;;
  *) while [ $# -gt 0 ]; do [ "$1" = "-o" ] && echo video > "$2"; shift; done ;;
esac`);
  tool('yt-dlp', youtube ? `echo '${youtube}'` : "echo \"ERROR: Sign in to confirm you're not a bot\" >&2; exit 1");
  tool('ffprobe', `case "$*" in *format=duration*) echo '${seconds}' ;; *) echo '${codec}' ;; esac`);
  const out = join(dir, 'video.mp4');
  const log = execFileSync('bash', [SCRIPT, out], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary'), MDY_VIDEO_TRIES: '2', MDY_VIDEO_WAIT: '0',
      YOUTUBE_URL: 'https://www.youtube.com/watch?v=evDf4IJd0Lg', YOUTUBE_COOKIES: 'x',
      REFS_JSON: '["Temurah 3b","Temurah 4a","Temurah 4b"]', VARIANT: 'regular', LANGUAGE: 'en',
    },
  });
  return {
    log, dir, kept: existsSync(out), source: readFileSync(join(dir, 'output'), 'utf8').trim(),
    asked: readFileSync(join(dir, 'curl.log'), 'utf8'),
  };
}

test('an edited shiur of the same length is read from MDY\u2019s server', () => {
  const got = run();
  assert.equal(got.source, 'source=mdy');
  assert.ok(got.kept);
  assert.match(got.asked, /cdn\.mdydaf\.com\/shiur\/english\/temurah\/720\/4\.mp4/);
});

test('a YouTube that refuses the sign-in does not stop it, and is recorded for the notice', () => {
  const got = run({ youtube: '' });
  assert.equal(got.source, 'source=mdy');
  assert.match(readFileSync(join(got.dir, 'yt-dlp-length.log'), 'utf8'), /Sign in to confirm you/);
  assert.equal(existsSync(join(got.dir, 'youtube-length.txt')), false);
});

test('anything else is left to YouTube, with no half file in the way', () => {
  const cases = {
    'a page in place of the file': { type: 'text/plain;charset=UTF-8' },
    'another recording': { seconds: '3900.0' },
    'a livestream': { youtube: '3931.7 was_live 1' },
    'a format the runner cannot decode': { codec: 'av1' },
    'a file that is not a video': { seconds: '' },
    'another maggid': { title: 'Temurah 4 - R\u2019 Sruly Bornstein' },
  };
  for (const [name, options] of Object.entries(cases)) {
    const got = run(options);
    assert.equal(got.source, 'source=youtube', name);
    assert.equal(got.kept, false, name);
  }
});

test('only a new upload is waited for', () => {
  const page = { type: 'text/plain' };
  assert.match(run({ ...page, youtube: '3931.7 not_live 1' }).log, /try 1 of 1/);
  assert.match(run({ ...page, youtube: `3931.7 not_live ${Math.floor(Date.now() / 1000) - 60}` }).log, /try 2 of 2/);
});
