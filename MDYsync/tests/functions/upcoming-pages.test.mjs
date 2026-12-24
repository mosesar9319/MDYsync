import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dayNumber } from '../../shared/daf-yomi.mjs';
import { upcomingRanges } from '../../tools/upcoming-pages.mjs';

const from = (y, m, d) => upcomingRanges(dayNumber(y, m, d));

test('yesterday through two weeks ahead, in the masechta being learned', () => {
  assert.deepEqual(from(2026, 12, 24), [{ tractate: 'Temurah', start: 3, end: 18 }]);
});

test('a new masechta is prepared before its first shiur', () => {
  assert.deepEqual(from(2026, 12, 15), [
    { tractate: 'Arakhin', start: 27, end: 34 },
    { tractate: 'Temurah', start: 2, end: 9 },
  ]);
});

test('masechtos with no pages on the site are left out', () => {
  // Meilah 22, then Kinnim, Tamid and Middos, then Niddah.
  assert.deepEqual(from(2027, 3, 13), [{ tractate: 'Meilah', start: 22, end: 22 }]);
  assert.deepEqual(from(2027, 3, 20), [{ tractate: 'Niddah', start: 2, end: 8 }]);
});

test('the command prints one tab-separated line per masechta', () => {
  const script = fileURLToPath(new URL('../../tools/upcoming-pages.mjs', import.meta.url));
  assert.equal(execFileSync('node', [script, '2026-12-15'], { encoding: 'utf8' }),
    'Arakhin\t27\t34\nTemurah\t2\t9\n');
});
