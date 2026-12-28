// What a published sync says about each word of the daf, and how a word synced
// by hand is put into it.
//
// Used by three callers, so that all three mean the same thing by "matched",
// "gap" and "synced by hand":
//   studio/sync/sync.js                     the sync dashboard
//   netlify/functions/save-manual-syncs.mjs publishes what was synced there
//   tools/apply-manual-syncs.mjs            puts it back after a shiur is synced
//                                           again (run by the sync workflows)
//
// A published sync (dafsync-alignment-v2) holds the same shiur twice:
//   segments      every word of every daf it covers, in reading order, as short
//                 phrases. A phrase nothing was matched to is `estimated`: its
//                 time is only a placeholder. The player highlights from these.
//   wordTimeline  what was matched, moment by moment, with what was heard or
//                 read off the screen.
// So a word is matched when a phrase that is not estimated holds it, and the
// timeline says at which moment. A word the timeline alone has is one the engine
// placed and then dropped as a stray: no viewer sees it lit, so it is unmatched.
//
// No dependencies: it runs in the browser, in a Netlify function and in Node.

export const MANUAL_SCHEMA = 'dafsync-manual-syncs-v1';

// How a stretch of the timeline came to be placed (its `source`), in words.
const SOURCES = [
  [/^manual$/, 'Synced by hand'],
  [/^joined$/, 'Joined by hand to the words beside them'],
  [/^claude-read$/, 'Placed by Claude from the transcript'],
  [/^claude-explained$/, 'Explained, not read (placed by Claude)'],
  [/^path-bridge$/, 'Filled in between two matched phrases'],
  [/^path-hebrew/, 'Heard in Hebrew'],
  [/^path-latin/, 'Heard, written in English letters'],
  [/./, 'Heard'],
];

export function sourceLabel(source, generator = '') {
  if (!source) return generator === 'voice_align.py' ? 'Heard' : 'Read from the captions on screen';
  return SOURCES.find(([pattern]) => pattern.test(source))[1];
}

const round = (n) => Math.round(n * 100) / 100;
const paragraphOf = (ref) => Number(String(ref).split(/[:.]/)[1]) || 0;
export const amudOf = (ref) => String(ref).split(/[:.]/)[0].trim();
const wordsOf = (segment) => String(segment.he || '').split(/\s+/).filter(Boolean);
const hasRange = (row) => Number.isInteger(row.w0) && Number.isInteger(row.w1) && row.w1 >= row.w0;

// Only the letters: vowel points and punctuation differ between editions of the text.
export const lettersOf = (text) => String(text || '').normalize('NFKD').replace(/[^א-ת\s]/g, '').replace(/\s+/g, ' ').trim();

// Every word of the dapim a sync covers, in reading order.
export function dafWords(alignment) {
  const paragraphs = new Map();
  for (const segment of alignment.segments || []) {
    if (!hasRange(segment)) continue;
    if (!paragraphs.has(segment.ref)) paragraphs.set(segment.ref, []);
    const row = paragraphs.get(segment.ref);
    wordsOf(segment).forEach((text, n) => { row[segment.w0 + n] = text; });
  }
  const covered = alignment.coveredRefs || [];
  const place = (ref) => {
    const at = covered.indexOf(amudOf(ref));
    return at < 0 ? covered.length : at;
  };
  const refs = [...paragraphs.keys()].sort((a, b) => place(a) - place(b)
    || amudOf(a).localeCompare(amudOf(b)) || paragraphOf(a) - paragraphOf(b));
  const words = [];
  for (const ref of refs) {
    const row = paragraphs.get(ref);
    // A dash standing on its own is counted by the text as a word, and never read.
    for (let w = 0; w < row.length; w += 1) if (row[w]) words.push({ i: words.length, ref, w, text: row[w], ...(lettersOf(row[w]) ? {} : { mark: true }) });
  }
  return words;
}

// One time per word, so that the times go forward with the daf: of all the
// matched moments, the longest run of them in reading order. A maggid goes back
// over a line and an engine makes a stray match, and neither may decide where
// the words around it are looked for. `moments` is [[{ at, ... }]], one list per
// word; answers the chosen moment of each word, or undefined.
function readingPath(moments) {
  const tails = []; // tails[n]: the earliest end of a run of n + 1 words
  const all = [];
  moments.forEach((list, word) => {
    // Latest first, so a word is never followed by itself.
    for (const moment of [...list].sort((a, b) => b.at - a.at)) {
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (all[tails[mid]].moment.at <= moment.at) lo = mid + 1; else hi = mid;
      }
      // Two moments of one word at the same time would chain; they are one.
      if (lo > 0 && all[tails[lo - 1]].word === word) continue;
      all.push({ word, moment, before: lo > 0 ? tails[lo - 1] : -1 });
      tails[lo] = all.length - 1;
    }
  });
  const chosen = [];
  for (let n = tails.length ? tails[tails.length - 1] : -1; n >= 0; n = all[n].before) chosen[all[n].word] = all[n].moment;
  return chosen;
}

// A phrase is cut short where the next one starts, so what was matched of it can
// be in the timeline a little past its end.
const NEAR_SECONDS = 15;

// Everything the dashboard shows of one sync.
//   words     dafWords, each with status ('matched' | 'manual' | 'unmatched'),
//             start, end, source, heard, times (every moment it was matched) and
//             offOrder (matched, but not in the order of the daf)
//   phrases   the words again, as the stretches that were matched together
//   unmatched the runs of unmatched words, each with the gap in the recording
//             they most likely belong to
export function syncReport(alignment) {
  const words = dafWords(alignment);
  const at = new Map(words.map((word) => [`${word.ref}|${word.w}`, word.i]));
  const duration = Number(alignment.duration) || 0;
  const timeline = (alignment.wordTimeline || []).filter(hasRange);
  const byRef = new Map();
  for (const entry of timeline) {
    if (!byRef.has(entry.ref)) byRef.set(entry.ref, []);
    byRef.get(entry.ref).push(entry);
  }

  const moments = words.map(() => []);
  for (const segment of alignment.segments || []) {
    if (segment.estimated || !hasRange(segment)) continue;
    // How far the entry is from the phrase, in seconds: 0 when they overlap.
    const away = (entry) => Math.max(0, entry.start - segment.end, segment.start - entry.end);
    const near = (byRef.get(segment.ref) || []).filter((entry) => entry.w0 <= segment.w1 && entry.w1 >= segment.w0
      && away(entry) <= NEAR_SECONDS && (entry.source === 'manual') === Boolean(segment.manual));
    for (let w = segment.w0; w <= segment.w1; w += 1) {
      const i = at.get(`${segment.ref}|${w}`);
      if (i === undefined) continue;
      const entry = near.filter((e) => w >= e.w0 && w <= e.w1)
        .reduce((best, e) => (!best || (away(e) > 2 && away(e) < away(best)) || (away(best) > 2 && away(e) <= 2) ? e : best), null);
      moments[i].push({
        at: entry ? Math.max(entry.start, Math.min(segment.start, entry.end)) : segment.start,
        // Where the reading of it stops: a timeline entry runs on until the next
        // one, however long the maggid explains, and the phrase does not.
        end: Math.max(segment.end, entry && !segment.manual ? Math.min(entry.end, segment.end) : segment.end),
        entry: entry || null,
        manual: Boolean(segment.manual),
        joined: Boolean(segment.joined?.some(([w0, w1]) => w >= w0 && w <= w1)),
      });
    }
  }
  // What was synced by hand is what the word's time is, whatever else was matched.
  const path = readingPath(moments.map((list) => (list.some((m) => m.manual) ? list.filter((m) => m.manual) : list)));
  words.forEach((word, i) => {
    const list = [...moments[i]].sort((a, b) => a.at - b.at);
    if (!list.length) { word.status = 'unmatched'; return; }
    const moment = path[i] || list.find((m) => m.manual) || list[0];
    word.status = moment.manual || moment.joined ? 'manual' : 'matched';
    word.start = moment.at;
    word.end = Math.max(moment.at, moment.end);
    word.source = moment.joined ? 'joined' : moment.manual ? 'manual' : moment.entry?.source || '';
    word.heard = moment.entry?.heardText || '';
    word.times = [...new Set(list.map((m) => round(m.at)))];
    word.offOrder = !path[i];
  });

  // A dash goes with the word before it (after it, at the head of a paragraph).
  const beside = (i, n) => (words[n] && words[n].ref === words[i].ref ? words[n] : null);
  const take = (word, from) => {
    if (!from) return;
    for (const key of ['status', 'start', 'end', 'source', 'heard', 'times', 'offOrder']) word[key] = from[key];
  };
  words.forEach((word, i) => { if (word.mark) take(word, beside(i, i - 1)); });
  for (let i = words.length - 1; i >= 0; i -= 1) if (words[i].mark && !beside(i, i - 1)) take(words[i], beside(i, i + 1));

  // The stretches that were matched together: words side by side with one time.
  const phrases = [];
  for (const word of words) {
    const last = phrases[phrases.length - 1];
    if (last && last.status === word.status && last.ref === word.ref && last.start === word.start && last.offOrder === Boolean(word.offOrder)
      && (last.source === 'joined') === (word.source === 'joined')) {
      last.to = word.i;
      last.end = Math.max(last.end ?? 0, word.end ?? 0);
      continue;
    }
    phrases.push({
      ref: word.ref, status: word.status, from: word.i, to: word.i, start: word.start, end: word.end,
      source: word.source, heard: word.heard, offOrder: Boolean(word.offOrder),
    });
  }
  // A phrase ends, at the latest, where the next one in the reading starts.
  const read = phrases.filter((p) => p.status !== 'unmatched' && !p.offOrder);
  read.forEach((phrase, n) => {
    if (read[n + 1]) phrase.end = Math.max(phrase.start, Math.min(phrase.end, read[n + 1].start));
  });

  // The last word before, and the first after, that the reading path holds.
  const unmatched = [];
  const phraseOf = new Map();
  for (const phrase of read) for (let i = phrase.from; i <= phrase.to; i += 1) phraseOf.set(i, phrase);
  const heardLoose = alignment.matchStats?.unmatched || [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].status !== 'unmatched') continue;
    let to = i;
    while (to + 1 < words.length && words[to + 1].status === 'unmatched') to += 1;
    let before = i - 1;
    while (before >= 0 && !phraseOf.has(before)) before -= 1;
    let after = to + 1;
    while (after < words.length && !phraseOf.has(after)) after += 1;
    const left = before >= 0 ? phraseOf.get(before) : null;
    const right = after < words.length ? phraseOf.get(after) : null;
    const gapTo = right ? right.start : duration;
    let gapFrom = left ? Math.min(left.end, gapTo) : 0;
    // No room between the two: they were said along with the words before them.
    const tight = Boolean(left && right && gapTo - gapFrom < 0.5);
    if (tight) gapFrom = left.start;
    const strays = [];
    for (let n = i; n <= to; n += 1) {
      for (const entry of byRef.get(words[n].ref) || []) {
        if (words[n].w >= entry.w0 && words[n].w <= entry.w1 && !strays.includes(entry.start)) strays.push(entry.start);
      }
    }
    unmatched.push({
      from: i,
      to,
      count: words.slice(i, to + 1).filter((word) => !word.mark).length,
      gap: {
        from: round(gapFrom), to: round(gapTo), tight,
        edge: !left && !right ? 'none' : !left ? 'start' : !right ? 'end' : null,
      },
      before: left ? before : null,
      after: right ? after : null,
      strays: strays.sort((a, b) => a - b),
      // Voice syncs keep what sounded like the daf and fitted nowhere.
      heard: heardLoose.filter((h) => h.end > gapFrom && h.start < gapTo).map((h) => ({ start: h.start, end: h.end, text: h.text })),
    });
    i = to;
  }

  return { words, phrases, unmatched, duration };
}

// How many of the words were matched, of the amudim given (all without any).
export function countWords(words, amudim = null) {
  const counted = words.filter((word) => !word.mark && (!amudim || amudim.includes(amudOf(word.ref))));
  const manual = counted.filter((word) => word.status === 'manual').length;
  const matched = counted.filter((word) => word.status === 'matched').length;
  return { total: counted.length, matched, manual, unmatched: counted.length - matched - manual };
}

// A run of words, as reading-order positions, split where a paragraph ends:
// a sync names words as (ref, first, last).
export function spansOf(words, from, to) {
  const spans = [];
  for (let i = from; i <= to; i += 1) {
    const word = words[i];
    const last = spans[spans.length - 1];
    if (last && last.ref === word.ref && last.w1 === word.w - 1) { last.w1 = word.w; last.text += ` ${word.text}`; } else spans.push({ ref: word.ref, w0: word.w, w1: word.w, text: word.text });
  }
  return spans;
}

// The words picked, with the time marked for them, as what is saved. A pick that
// runs over the end of a paragraph shares its time out by the number of words.
export function placementsFor(words, from, to, start, end) {
  const spans = spansOf(words, from, to);
  const total = to - from + 1;
  let done = 0;
  return spans.map((span) => {
    const count = span.w1 - span.w0 + 1;
    const placed = {
      ...span,
      start: round(start + ((end - start) * done) / total),
      end: round(start + ((end - start) * (done + count)) / total),
    };
    done += count;
    return placed;
  });
}

// Matched words moved by `seconds`: each phrase among them keeps its distance
// from the others. `was` is where the sync had it, so that reading, and not
// another reading of the same words, is the one replaced (applyPlacements).
const SHORTEST = 0.3;
export function movedPlacements(report, from, to, seconds) {
  const out = [];
  const moved = report.phrases.filter((phrase) => phrase.to >= from && phrase.from <= to && phrase.status !== 'unmatched');
  // Joined words go along with the phrase they hang on; alone, they leave it.
  const alone = moved.every((phrase) => phrase.source === 'joined');
  for (const phrase of moved) {
    if (phrase.source === 'joined' && !alone) continue;
    const start = round(Math.max(0, phrase.start + seconds));
    const span = Math.max(SHORTEST, phrase.end - phrase.start);
    for (const placed of placementsFor(report.words, Math.max(from, phrase.from), Math.min(to, phrase.to), start, start + span)) {
      out.push({ ...placed, was: round(phrase.start) });
    }
  }
  return out;
}

// Unmatched words that were left out of a sentence, or not picked up in it, joined
// to the matched words right before or right after them (`side`): they are lit
// with those, and no time of their own is kept. Null when there are none to join
// to: a phrase does not run over the end of a paragraph. With `inOrder`, words
// matched out of the order of the daf are none to join to either.
export function joinedPlacement(report, from, to, side, inOrder = false) {
  const { words } = report;
  const step = side === 'before' ? -1 : 1;
  let i = side === 'before' ? from - 1 : to + 1;
  while (words[i]?.mark) i += step; // a dash is no word to join to
  const beside = words[i];
  if (!beside || beside.ref !== words[from].ref || beside.ref !== words[to].ref) return null;
  if (beside.status === 'unmatched' || (inOrder && beside.offOrder)) return null;
  for (let n = from; n <= to; n += 1) if (words[n].status !== 'unmatched') return null;
  const [span] = spansOf(words, from, to);
  return { ...span, start: round(beside.start), end: round(Math.max(beside.end, beside.start + SHORTEST)), join: side };
}

// How much of a stop Sefaria's text makes after a word: the end of a sentence, a
// dash or a semicolon, a comma, or none. A quote or bracket may close after it.
function stopAfter(text) {
  const end = String(text).replace(/[\s"'”’״׳)\]]+$/, '').slice(-1);
  return /[.:?!]/.test(end) ? 3 : /[;…—–-]/.test(end) ? 2 : end === ',' ? 1 : 0;
}

// Every run of at most `most` unmatched words, joined to the words it belongs with
// as Sefaria divides the text: never into another of its sections, and within one
// parted at the strongest stop in or around the run, with what comes before that
// joined back and what comes after it joined forward. With no stop, or two alike,
// to the words before. A side with nothing matched in it leaves the other.
export function joinShortRuns(report, most = 2, wanted = () => true) {
  const { words } = report;
  const out = [];
  for (const run of report.unmatched) {
    if (run.count > most) continue;
    for (let from = run.from, to; from <= run.to; from = to + 1) {
      to = from;
      while (to < run.to && words[to + 1].ref === words[from].ref) to += 1; // a run can go over into the next section
      const spoken = words.slice(from, to + 1).filter((word) => !word.mark).map((word) => word.i);
      if (!wanted(words[from].ref) || !spoken.length) continue;
      // The stop just before word i: what the word before it ends with, or a dash.
      const stopBefore = (i) => {
        if (words[i]?.ref !== words[from].ref) return Infinity;
        let stop = 0;
        for (let n = i - 1; ; n -= 1) {
          if (words[n]?.ref !== words[from].ref) return Infinity;
          stop = Math.max(stop, stopAfter(words[n].text));
          if (!words[n].mark) return stop;
        }
      };
      let next = to + 1;
      while (words[next]?.mark && words[next].ref === words[from].ref) next += 1;
      const cut = [...spoken, next].reduce((best, i) => (stopBefore(i) >= stopBefore(best) ? i : best));
      const back = cut === spoken[0] ? null : [from, cut === next ? to : cut - 1];
      const forward = cut === next ? null : [back ? cut : from, to];
      const joins = [back && joinedPlacement(report, ...back, 'before', true), forward && joinedPlacement(report, ...forward, 'after', true)];
      if ((back && !joins[0]) || (forward && !joins[1])) {
        const sides = forward && joins[1] ? ['after', 'before'] : ['before', 'after'];
        const whole = sides.map((side) => joinedPlacement(report, from, to, side, true)).find(Boolean);
        out.push(...(whole ? [whole] : []));
      } else out.push(...joins.filter(Boolean));
    }
  }
  return out;
}

// What was synced by hand before, with more of it. A word is in one place: the
// newer one. An older placement keeps the words the newer ones did not take.
export function mergePlacements(old, added) {
  let kept = [...(old || [])];
  for (const next of added) {
    let was = next.was;
    kept = kept.flatMap((p) => {
      if (p.ref !== next.ref || p.w1 < next.w0 || p.w0 > next.w1) return [p];
      // Moved a second time: what it replaces is still where the engine had it.
      was = p.was;
      const words = String(p.text || '').split(/\s+/).filter(Boolean);
      const each = (p.end - p.start) / (p.w1 - p.w0 + 1);
      const piece = (w0, w1) => ({ ...p, w0, w1, text: words.slice(w0 - p.w0, w1 - p.w0 + 1).join(' '),
        start: round(p.start + each * (w0 - p.w0)), end: round(p.start + each * (w1 + 1 - p.w0)) });
      return [...(p.w0 < next.w0 ? [piece(p.w0, next.w0 - 1)] : []), ...(p.w1 > next.w1 ? [piece(next.w1 + 1, p.w1)] : [])];
    });
    const { was: _, ...rest } = next;
    kept.push({ ...rest, ...(Number.isFinite(was) ? { was } : {}) });
  }
  return kept.sort((a, b) => a.start - b.start);
}

export const placementId = (p) => `${p.ref}|${p.w0}-${p.w1}`;

// Why a placement cannot go into this sync, or null.
export function placementProblem(alignment, placement, words = dafWords(alignment)) {
  const p = placement || {};
  if (typeof p.ref !== 'string' || !hasRange(p) || p.w0 < 0) return 'It does not name words of the daf.';
  if (!Number.isFinite(p.start) || !Number.isFinite(p.end) || p.start < 0 || p.end <= p.start) return 'Its end must come after its start.';
  if (p.join !== undefined && p.join !== 'before' && p.join !== 'after') return 'It does not say which words to join.';
  if (alignment.duration && p.end > Number(alignment.duration) + 1) return 'It ends after the shiur does.';
  const there = words.filter((word) => word.ref === p.ref && word.w >= p.w0 && word.w <= p.w1);
  if (there.length !== p.w1 - p.w0 + 1) return 'Those words are not in this sync.';
  // Sefaria corrects its text now and then, and the words move along.
  if (typeof p.text === 'string' && lettersOf(p.text) !== lettersOf(there.map((word) => word.text).join(' '))) return 'The text of the daf has changed there.';
  return null;
}

// Is this the reading of the words that a placement stands for? The engine's
// own time for them near the new one, or near where it was moved from. The same
// words read again minutes later are another reading, and stay.
const SAME_READING_SECONDS = 5;
function sameReading(row, placement) {
  const near = (t) => Number.isFinite(t) && t >= row.start - SAME_READING_SECONDS && t <= row.end + SAME_READING_SECONDS;
  return near(placement.start) || near(placement.was);
}

// One placement into the phrases. A placeholder that held its words, or the
// engine's own reading of them there, gives them up; what is left of that phrase
// stays, on its own side. `startOf(phrase, w)` says when a word of a matched
// phrase was reached.
function placeInSegments(segments, placement, startOf) {
  const { ref, w0, w1, start, end, text } = placement;
  const row = { ref, start, end, he: text, w0, w1, manual: true };
  const out = [];
  let placed = false;
  const put = () => { if (!placed) { out.push(row); placed = true; } };
  for (const segment of segments) {
    const holds = segment.ref === ref && hasRange(segment) && !segment.manual && segment.w1 >= w0 && segment.w0 <= w1
      && (segment.estimated || sameReading(segment, placement));
    if (!holds) {
      // Reading order: before the first phrase of this paragraph that comes after it.
      if (!placed && segment.ref === ref && hasRange(segment) && segment.w0 > w1) put();
      out.push(segment);
      continue;
    }
    const held = wordsOf(segment);
    if (segment.w0 < w0) {
      const left = { ...segment, he: held.slice(0, w0 - segment.w0).join(' '), w1: w0 - 1 };
      if (segment.estimated) { left.start = Math.min(segment.start, start); left.end = Math.min(segment.end, start); }
      out.push(left);
    }
    put();
    if (segment.w1 > w1) {
      const from = segment.estimated ? Math.max(segment.start, end) : startOf(segment, w1 + 1);
      out.push({ ...segment, he: held.slice(w1 + 1 - segment.w0).join(' '), w0: w1 + 1, start: from, end: Math.max(segment.end, from) });
    }
  }
  if (!placed) {
    let last = -1;
    out.forEach((segment, n) => { if (segment.ref === ref) last = n; });
    out.splice(last + 1, 0, row);
  }
  return out;
}

// The engine's reading of those words, taken out of the timeline: an entry that
// also holds other words keeps them, and the time of one that held no others
// goes to the entry before it.
function liftFromTimeline(timeline, placement) {
  const { ref, w0, w1 } = placement;
  const out = [];
  for (const entry of timeline) {
    if (entry.ref !== ref || entry.source === 'manual' || !hasRange(entry) || entry.w1 < w0 || entry.w0 > w1 || !sameReading(entry, placement)) {
      out.push(entry);
    } else if (entry.w0 < w0 && entry.w1 > w1) {
      const middle = round((entry.start + entry.end) / 2);
      out.push({ ...entry, w1: w0 - 1, end: middle }, { ...entry, w0: w1 + 1, start: middle });
    } else if (entry.w0 < w0) out.push({ ...entry, w1: w0 - 1 });
    else if (entry.w1 > w1) out.push({ ...entry, w0: w1 + 1 });
    else if (out.length) out[out.length - 1] = { ...out[out.length - 1], end: Math.max(out[out.length - 1].end, entry.end) };
  }
  return out;
}

// One placement into the timeline, which has no holes: an entry runs until the
// next one starts. The one playing when this starts ends there.
function placeInTimeline(timeline, placement, duration) {
  const { ref, w0, w1, start, end } = placement;
  const at = timeline.findIndex((entry) => entry.start > start);
  const n = at < 0 ? timeline.length : at;
  const before = timeline.slice(0, n).map((entry) => (entry.end > start && entry.start < start ? { ...entry, end: start } : entry));
  const until = at < 0 ? Math.min(duration || Infinity, end + 2) : timeline[at].start;
  return [...before, { start, end: round(Math.max(start, until)), ref, w0, w1, heardText: '', source: 'manual' }, ...timeline.slice(n)];
}

// Words joined to the phrase beside them (joinedPlacement), whichever one that is
// by now: the engine's own, or one synced or moved by hand. Answers why not, or null.
function joinToPhrase(segments, timeline, placement, words) {
  const { ref, w0, w1, start, text, join } = placement;
  const row = words.filter((word) => word.ref === ref);
  const only = (a, b) => row.every((word) => word.w < a || word.w > b || word.mark); // nothing but dashes there
  const touches = (r) => r.ref === ref && hasRange(r) && (join === 'before' ? r.w1 < w0 && only(r.w1 + 1, w0 - 1) : r.w0 > w1 && only(w1 + 1, r.w0 - 1));
  const nearest = (rows) => rows.reduce((best, r) => (!best || Math.abs(r.start - start) < Math.abs(best.start - start) ? r : best), null);
  if (segments.some((s) => !s.estimated && s.ref === ref && hasRange(s) && s.w1 >= w0 && s.w0 <= w1)) return 'Those words are matched now.';
  const phrase = nearest(segments.filter((s) => !s.estimated && touches(s)));
  if (!phrase) return 'The words beside them are not matched any more.';
  // A caption sync has an entry every third of a second or so: each that reaches
  // the joined words has to hold them, or they would only flash.
  const entries = timeline.filter((e) => touches(e) && e.start <= phrase.end + NEAR_SECONDS && e.end >= phrase.start - NEAR_SECONDS);

  const from = join === 'before' ? phrase.w1 + 1 : w0;
  const to = join === 'before' ? w1 : phrase.w0 - 1;
  const he = from === w0 && to === w1 ? text : row.filter((word) => word.w >= from && word.w <= to).map((word) => word.text).join(' ');
  // The placeholders that held them keep the rest of their words.
  for (let n = segments.length - 1; n >= 0; n -= 1) {
    const s = segments[n];
    if (!s.estimated || s.ref !== ref || !hasRange(s) || s.w1 < from || s.w0 > to) continue;
    const held = wordsOf(s);
    segments.splice(n, 1,
      ...(s.w0 < from ? [{ ...s, he: held.slice(0, from - s.w0).join(' '), w1: from - 1 }] : []),
      ...(s.w1 > to ? [{ ...s, he: held.slice(to + 1 - s.w0).join(' '), w0: to + 1 }] : []));
  }
  phrase.he = join === 'before' ? `${phrase.he} ${he}` : `${he} ${phrase.he}`;
  phrase.joined = [...(phrase.joined || []), [w0, w1]];
  for (const r of [phrase, ...entries]) { if (join === 'before') r.w1 = to; else r.w0 = from; }
  return null;
}

// A sync as its engine made it (`plain`), with what was synced by hand put in.
// Answers { alignment, placed, refused: [{ placement, why }] }. `plain` is not
// changed. With nothing to place the answer is the plain sync itself.
export function applyPlacements(plain, placements, at = null) {
  const words = dafWords(plain);
  const refused = [];
  const good = [];
  for (const placement of placements || []) {
    const why = placementProblem(plain, placement, words);
    if (why) { refused.push({ placement, why }); continue; }
    const text = words.filter((w) => w.ref === placement.ref && w.w >= placement.w0 && w.w <= placement.w1).map((w) => w.text).join(' ');
    good.push({ ref: placement.ref, w0: placement.w0, w1: placement.w1, start: round(placement.start), end: round(placement.end), text, was: placement.was, join: placement.join, placement });
  }
  if (!good.length) return { alignment: plain, placed: 0, refused };
  good.sort((a, b) => a.start - b.start);

  let segments = (plain.segments || []).map((segment) => ({ ...segment }));
  let timeline = (plain.wordTimeline || []).map((entry) => ({ ...entry }));
  // When the engine reached word w of a phrase of its own: the timeline knows,
  // and a phrase it says nothing about is taken to be read evenly.
  const startOf = (segment, w) => {
    const entry = (plain.wordTimeline || []).find((e) => e.ref === segment.ref && w >= e.w0 && w <= e.w1
      && e.start >= segment.start && e.start <= segment.end + 2);
    const even = segment.start + ((segment.end - segment.start) * (w - segment.w0)) / (segment.w1 - segment.w0 + 1);
    return round(entry ? entry.start : even);
  };
  for (const placement of good.filter((p) => !p.join)) {
    segments = placeInSegments(segments, placement, startOf);
    timeline = placeInTimeline(liftFromTimeline(timeline, placement), placement, Number(plain.duration));
  }
  // Joined last, the nearest to its phrase first, so that they follow it wherever
  // it was moved, and one joined word can hold the next.
  const joins = good.filter((p) => p.join).sort((a, b) => (a.join === b.join ? (a.join === 'before' ? a.w0 - b.w0 : b.w0 - a.w0) : a.join === 'before' ? -1 : 1));
  for (const { placement, ...join } of joins) {
    const why = joinToPhrase(segments, timeline, join, words);
    if (why) refused.push({ placement, why });
  }
  const placed = good.length - joins.filter((join) => refused.some((entry) => entry.placement === join.placement)).length;
  if (!placed) return { alignment: plain, placed, refused };
  // The highlight stays on a phrase until its end, or the next one's start. So a
  // phrase still running when one placed by hand starts ends there, and that one
  // gives way to a phrase that starts before it ends: it never steps back.
  const starts = segments.filter((segment) => !segment.estimated && hasRange(segment)).map((segment) => segment.start);
  for (const hand of segments.filter((segment) => segment.manual)) {
    const next = Math.min(...starts.filter((start) => start > hand.start + 0.06));
    hand.end = Math.min(hand.end, next);
    for (const segment of segments) {
      if (!segment.estimated && segment.start < hand.start && segment.end > hand.start) segment.end = hand.start;
    }
  }
  return {
    alignment: { ...plain, segments, wordTimeline: timeline, manualSync: { count: placed, ...(at ? { at } : {}) } },
    placed,
    refused,
  };
}

// The files that hold one shiur's sync, by its name ("Hebrew-ZwkLSufkd-w").
export const SYNC_NAME = /^(?:[A-Za-z]+-)*[A-Za-z0-9_-]{11}$/;
export const pathsOf = (name) => ({
  video: `by-video/${name}.json`,
  // What was synced by hand, and the sync as its engine made it.
  manual: `manual-syncs/${name}.json`,
  plain: `manual-plain/${name}.json`,
});

// The daf files that may hold a copy of it (publish_alignment.py). Whether one
// does is for the caller to see: its videoId and generator are this sync's.
export function dafCopies(name, alignment) {
  const id = String(alignment.videoId || '');
  if (!id || !name.endsWith(id)) return [];
  const prefix = name.slice(0, -id.length);
  return (alignment.primaryRefs || []).map((ref) => `by-ref/${prefix}${String(ref).trim().replace(/\s+/g, '-')}.json`);
}
export const sameSync = (a, b) => Boolean(a && b && a.videoId === b.videoId && a.generator === b.generator);
