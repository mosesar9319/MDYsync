import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPlacements, countWords, dafCopies, joinedPlacement, joinShortRuns, mergePlacements, movedPlacements, placementProblem, placementsFor, syncReport,
} from '../../sync-report.mjs';
import { HALACHA, NAME, alignment } from '../fixtures/sync-alignment.mjs';

const phrasesOf = (report) => report.phrases.map((p) => [p.from, p.to, p.status, p.start]);

test('every word is matched or not, and an unmatched run names its likely gap', () => {
  const report = syncReport(alignment());
  assert.deepEqual(countWords(report.words), { total: 11, matched: 6, manual: 0, unmatched: 5 });
  assert.deepEqual(phrasesOf(report), [
    [0, 2, 'matched', 10], [3, 5, 'unmatched', undefined], [6, 6, 'matched', 40], [7, 8, 'matched', 50], [9, 10, 'unmatched', undefined],
  ]);
  const [inner, last] = report.unmatched;
  assert.deepEqual([inner.gap.from, inner.gap.to, inner.gap.edge, inner.before, inner.after], [16, 40, null, 2, 6]);
  assert.deepEqual([last.gap.from, last.gap.to, last.gap.edge], [56, 100, 'end']);
  assert.equal(report.words[0].heard, 'amar rav huna');
});

test('a phrase matched out of the order of the daf is marked, and decides no gap', () => {
  const stray = alignment();
  stray.segments.splice(1, 1, { ref: 'Temurah 9a:1', w0: 3, w1: 3, start: 90, end: 92, he: 'הֲלָכָה' }, { ...stray.segments[1], w0: 4, he: 'כְּרַבִּי מֵאִיר' });
  const report = syncReport(stray);
  assert.equal(report.words[3].offOrder, true);
  assert.deepEqual([report.unmatched[0].gap.from, report.unmatched[0].gap.to], [16, 40]);
});

test('a dash standing alone is not counted as a word of the daf', () => {
  const dashed = alignment();
  dashed.segments[1].he = 'הֲלָכָה — מֵאִיר';
  assert.equal(countWords(syncReport(dashed).words).total, 10);
});

test('words synced by hand take their time, and their neighbours keep theirs', () => {
  const plain = alignment();
  const before = JSON.stringify(plain);
  const { alignment: out, placed, refused } = applyPlacements(plain, [HALACHA], '2026-12-28T10:00:00.000Z');
  assert.equal(JSON.stringify(plain), before, 'the engine\'s sync is not touched');
  assert.deepEqual([placed, refused], [1, []]);
  assert.deepEqual(out.manualSync, { count: 1, at: '2026-12-28T10:00:00.000Z' });
  assert.deepEqual(out.segments[1], { ref: HALACHA.ref, start: 20, end: 23, he: 'הֲלָכָה כְּרַבִּי מֵאִיר', w0: 3, w1: 5, manual: true });
  assert.deepEqual(out.wordTimeline.map((e) => [e.start, e.end, e.w0]), [[10, 20, 0], [20, 40, 3], [40, 50, 6], [50, 100, 0]]);
  assert.deepEqual(phrasesOf(syncReport(out)).slice(0, 3), [[0, 2, 'matched', 10], [3, 5, 'manual', 20], [6, 6, 'matched', 40]]);
});

test('only some of an unmatched run can be synced; the rest stays unmatched, in the smaller gap', () => {
  const words = syncReport(alignment()).words;
  const report = syncReport(applyPlacements(alignment(), placementsFor(words, 3, 4, 20, 22)).alignment);
  assert.deepEqual(report.unmatched.map((run) => [run.from, run.to, run.gap.from, run.gap.to]), [[5, 5, 22, 40], [9, 10, 56, 100]]);
});

test('a pick over two paragraphs shares its time out by the number of words', () => {
  const words = syncReport(alignment()).words;
  assert.deepEqual(placementsFor(words, 6, 8, 30, 33).map((p) => [p.ref, p.w0, p.w1, p.start, p.end]),
    [['Temurah 9a:1', 6, 6, 30, 31], ['Temurah 9a:2', 0, 1, 31, 33]]);
});

test('nudging moves that phrase and nothing else, and nudging again adds up', () => {
  let draft = [];
  let report = syncReport(alignment());
  for (const seconds of [0.5, 0.5, -0.1]) {
    draft = mergePlacements(draft, movedPlacements(report, 6, 6, seconds));
    report = syncReport(applyPlacements(alignment(), draft).alignment);
  }
  assert.equal(draft.length, 1);
  assert.equal(draft[0].was, 40, 'what it replaces is still the engine\'s own reading');
  assert.deepEqual(phrasesOf(report), [
    [0, 2, 'matched', 10], [3, 5, 'unmatched', undefined], [6, 6, 'manual', 40.9], [7, 8, 'matched', 50], [9, 10, 'unmatched', undefined],
  ]);
});

test('nudging far takes the engine\'s own reading out, so the words are not lit twice', () => {
  const report = syncReport(alignment());
  const out = applyPlacements(alignment(), movedPlacements(report, 6, 6, -15)).alignment;
  assert.deepEqual(out.segments.filter((s) => s.ref === 'Temurah 9a:1' && s.w0 === 6).map((s) => [s.start, s.manual]), [[25, true]]);
  assert.equal(out.wordTimeline.filter((e) => e.ref === 'Temurah 9a:1' && e.w0 === 6).length, 1);
});

test('the timeline keeps no holes, and no phrase runs over one synced by hand', () => {
  const report = syncReport(alignment());
  const out = applyPlacements(alignment(), [HALACHA, ...movedPlacements(report, 7, 8, -8)]).alignment;
  out.wordTimeline.forEach((entry, n) => { if (n) assert.equal(entry.start, out.wordTimeline[n - 1].end); });
  const lit = out.segments.filter((s) => !s.estimated).sort((a, b) => a.start - b.start);
  lit.forEach((s, n) => { if (n) assert.ok(lit[n - 1].end <= s.start, `${lit[n - 1].end} <= ${s.start}`); });
});

test('a placement that does not fit the sync is refused, with the reason', () => {
  const why = (change) => placementProblem(alignment(), { ...HALACHA, ...change });
  assert.equal(why({}), null);
  assert.match(why({ end: 20 }), /end must come after/);
  assert.match(why({ end: 150 }), /after the shiur does/);
  assert.match(why({ w1: 40 }), /not in this sync/);
  assert.match(why({ text: 'מילים אחרות לגמרי' }), /text of the daf has changed/);
  assert.match(why({ ref: 5 }), /does not name words/);
});

test('with nothing synced by hand the answer is the engine\'s own sync', () => {
  const plain = alignment();
  assert.equal(applyPlacements(plain, []).alignment, plain);
});

test('the daf files a sync may be copied to', () => {
  assert.deepEqual(dafCopies(`Hebrew-${NAME}`, alignment()), ['by-ref/Hebrew-Temurah-9a.json']);
  assert.deepEqual(dafCopies('Hebrew-zzzzzzzzzzz', alignment()), []);
});

test('words joined to the phrase before are lit with it, and nothing else changes', () => {
  const report = syncReport(alignment());
  const join = joinedPlacement(report, 3, 4, 'before');
  assert.deepEqual([join.ref, join.w0, join.w1, join.start, join.join], ['Temurah 9a:1', 3, 4, 10, 'before']);
  const out = applyPlacements(alignment(), [join]).alignment;
  assert.deepEqual(out.segments[0], { ref: 'Temurah 9a:1', w0: 0, w1: 4, start: 10, end: 16, he: 'אָמַר רַב הוּנָא הֲלָכָה כְּרַבִּי', joined: [[3, 4]] });
  assert.deepEqual([out.segments[1].w0, out.segments[1].w1, out.segments[1].he, out.segments[1].estimated], [5, 5, 'מֵאִיר', true]);
  assert.deepEqual(out.segments.slice(2), alignment().segments.slice(2));
  assert.deepEqual(phrasesOf(syncReport(out)).slice(0, 4), [[0, 2, 'matched', 10], [3, 4, 'manual', 10], [5, 5, 'unmatched', undefined], [6, 6, 'matched', 40]]);
});

test('one missing word can be joined back and the other forward', () => {
  const report = syncReport(alignment());
  const out = applyPlacements(alignment(), [joinedPlacement(report, 3, 4, 'before'), joinedPlacement(report, 5, 5, 'after')]).alignment;
  assert.deepEqual(out.segments.map((s) => [s.w0, s.w1, s.start]), [[0, 4, 10], [5, 6, 40], [0, 1, 50], [2, 3, 56]]);
  assert.equal(countWords(syncReport(out).words).unmatched, 2);
});

test('words are joined only to matched words of their own paragraph', () => {
  const report = syncReport(alignment());
  assert.equal(joinedPlacement(report, 9, 10, 'after'), null, 'nothing comes after');
  assert.equal(joinedPlacement(report, 4, 5, 'before'), null, 'the word before is not matched');
  assert.equal(joinedPlacement(report, 5, 6, 'before'), null, 'a matched word is not joined');
});

test('joined words follow their phrase when it is moved, and leave it when moved alone', () => {
  let draft = [joinedPlacement(syncReport(alignment()), 3, 5, 'after')];
  const now = () => syncReport(applyPlacements(alignment(), draft).alignment);
  draft = mergePlacements(draft, movedPlacements(now(), 6, 6, 1));
  assert.deepEqual([now().words[3].start, now().words[6].start], [41, 41]);
  draft = mergePlacements(draft, movedPlacements(now(), 3, 6, 1));
  assert.deepEqual([now().words[3].start, now().words[6].start], [42, 42]);
  draft = mergePlacements(draft, movedPlacements(now(), 3, 5, -10));
  assert.deepEqual([now().words[3].start, now().words[6].start], [32, 42]);
});

test('a join that no longer fits a new sync is left out, with the reason', () => {
  const join = joinedPlacement(syncReport(alignment()), 3, 5, 'before');
  const read = alignment();
  delete read.segments[1].estimated;
  assert.match(applyPlacements(read, [join]).refused[0].why, /matched now/);
  const lost = alignment();
  lost.segments[0].estimated = true;
  const { alignment: out, refused } = applyPlacements(lost, [join]);
  assert.match(refused[0].why, /not matched any more/);
  assert.equal(out, lost);
});

// One section of the daf, `[` and `]` around each stretch that was not read.
function reading(text) {
  let w = 0; let start = 10;
  const segments = text.split(/[[\]]/).map((part, n) => {
    const he = part.trim();
    if (!he) return null;
    const w0 = w; w += he.split(/\s+/).length; start += 10;
    return { ref: 'Temurah 9a:1', w0, w1: w - 1, start, end: start + 5, he, ...(n % 2 ? { estimated: true } : {}) };
  }).filter(Boolean);
  return alignment({ segments, wordTimeline: segments.filter((s) => !s.estimated).map(({ ref, w0, w1, start: at, end }) => ({ ref, w0, w1, start: at, end })) });
}

test('short runs are joined to the side that the punctuation of Sefaria puts them on', () => {
  const cases = [
    ['א ב [ג] ד ה', [[2, 2, 'before']], 'no stop'],
    ['א ב. [ג] ד ה', [[2, 2, 'after']], 'it opens a sentence'],
    ['א ב [ג.] ד ה', [[2, 2, 'before']], 'it ends a sentence'],
    ['א ב, [ג:] ד ה', [[2, 2, 'before']], 'a full stop parts more than a comma'],
    ['א ״ב?״ [ג,] ד ה', [[2, 2, 'after']], 'a stop inside a quote'],
    ['א ב — [ג] ד ה', [[3, 3, 'after']], 'a dash'],
    ['א ב [ג. ד] ה', [[2, 2, 'before'], [3, 3, 'after']], 'one to each side'],
    ['א ב [ג — ד] ה', [[2, 3, 'before'], [4, 4, 'after']], 'one to each side of a dash'],
    ['א ב, [ג ד,] ה', [[2, 3, 'before']], 'two alike'],
    ['[א] ב ג', [[0, 0, 'after']], 'the head of a section'],
    ['א ב, [ג]', [[2, 2, 'before']], 'the end of a section'],
    ['א ב [ג ד ה] ו', [], 'three words are not a short run'],
  ];
  for (const [text, joins, why] of cases) {
    const read = reading(text);
    const found = joinShortRuns(syncReport(read));
    assert.deepEqual(found.map((p) => [p.w0, p.w1, p.join]), joins, why);
    const { alignment: out, refused } = applyPlacements(read, found);
    assert.deepEqual(refused, [], why);
    if (joins.length) assert.equal(countWords(syncReport(out).words).unmatched, 0, why);
  }
});

test('short runs stay in their own section, and other dapim can be left out', () => {
  const report = syncReport(alignment());
  assert.deepEqual(joinShortRuns(report).map((p) => [p.ref, p.w0, p.join]), [['Temurah 9a:2', 2, 'before']]);
  assert.deepEqual(joinShortRuns(report, 2, (ref) => ref !== 'Temurah 9a:2'), []);
});

test('every caption that reaches the joined words holds them, so they do not flash', () => {
  const read = alignment();
  read.wordTimeline.splice(0, 1,
    { ref: 'Temurah 9a:1', w0: 0, w1: 2, start: 10, end: 11 }, { ref: 'Temurah 9a:1', w0: 0, w1: 1, start: 11, end: 12 },
    { ref: 'Temurah 9a:1', w0: 1, w1: 2, start: 12, end: 40 });
  const { alignment: out } = applyPlacements(read, [joinedPlacement(syncReport(read), 3, 3, 'before')]);
  assert.deepEqual(out.wordTimeline.slice(0, 3).map((e) => [e.w0, e.w1]), [[0, 3], [0, 1], [1, 3]]);
});
