#!/usr/bin/env python3
"""The bench for smoothing an MDY caption sync in a Claude Code session.

A caption sync (caption_ocr_align.py) records when each phrase was LIT on the
screen. A person sets that highlight while the shiur goes out, so it is where
he was, not where the Rabbi was: he is a second or two behind, now and then he
drifts, and words the Rabbi reads quickly are never lit at all. Measured on
English Arachin 11 against a voice transcript, a phrase was lit within one
second of being said one time in five.

What was said is in the shiur's transcript (caption-transcript.yml, the free
local model). No engine can match that transcript to the daf: the Gemara's
words come out spelled by ear. Claude can read it. This puts the steps either
side of the reading in one place (.claude/skills/patch-caption-sync/SKILL.md
is the procedure):

    python3 caption_patch.py list      --results <results checkout>
    python3 caption_patch.py questions --results <results checkout> --video-id 4DFg5PNMlBg --out <dir>
    python3 caption_patch.py check     --results <results checkout> --video-id 4DFg5PNMlBg --out <dir>
    python3 caption_patch.py apply     --sync plain.json --transcript heard.json.gz --answers answers.json --out patched.json
    python3 caption_patch.py publish   --results <results checkout> --video-id 4DFg5PNMlBg [--answers answers.json] [--write]
    python3 caption_patch.py restore   --results <results checkout> --video-id 4DFg5PNMlBg [--write]

list       the caption shiurim that have a transcript and no answers yet, one
           JSON object a line.
questions  writes, in <dir>: INSTRUCTIONS.md (how to answer), heard.txt (the
           whole transcript, every word numbered, and in it, at the second
           each was lit, the phrases P<n> and after them the runs of words
           never lit, U<n>) and base.json (what the sync holds before).
check      applies <dir>/answers.json to the sync and says what it did with
           each answer; fails when a word that was lit would no longer be, or
           the rows would not be in order; writes <dir>/patched.json and
           <dir>/answers-input.txt (the answers on one line).
apply      the same patching, file to file.
publish    what caption-patch.yml runs in a results checkout: patches the plain
           sync with the answers given (or the ones kept for the shiur) and,
           with --write, puts the patched sync where the plain one is
           published, keeps the plain one as caption-plain/<same name> and the
           answers as caption-patch-answers/<video id>.json. Without --write
           it only reports. It commits and pushes nothing; the workflow does.
restore    the opposite: with --write, puts the kept plain sync back.

Two kinds of answer. A START says at which heard word the Rabbi begins a lit
phrase; the phrase's highlight is moved to that word's time. A PLACEMENT says
which heard words are his reading of words that were never lit; a highlight is
added there. Nothing else in the sync changes, and a sync patched with no
answers is the sync it was.

What keeps a wrong answer small:
  - a start may move a phrase at most EARLIER_SECONDS back or LATER_SECONDS on;
  - the phrases keep their order: a start can not carry a phrase past the one
    lit before it or the one lit after it;
  - a placement must fall in the stretch between its neighbours on the page;
  - a word that was lit is still lit afterwards, or the answer is refused.

Stdlib only. No audio is read and nothing is transcribed or paid for.
"""
import argparse
import bisect
import glob
import gzip
import json
import math
import os
import re
import sys

VIDEO_ID = re.compile(r'^[A-Za-z0-9_-]{11}$')
ANSWERS_SCHEMA = 'dafsync-caption-patch-answers-v1'
PATCH_SCHEMA = 'dafsync-caption-patch-v1'
# publish_alignment.key_prefix for a caption sync (never the voice engine's).
PREFIXES = ('', 'Hebrew-', 'Chazarah-Daf-', 'Hebrew-Chazarah-Daf-')
TRANSCRIPTS = 'caption-transcripts'      # saved_transcripts.CAPTION_FOLDER
ANSWERS = 'caption-patch-answers'
PLAIN = 'caption-plain'                  # the sync as the captions alone made it

# How far a start may move a phrase from the second it was lit. The highlight
# trails the Rabbi far more often than it leads him.
EARLIER_SECONDS = 30.0
LATER_SECONDS = 15.0
# A phrase whose start was not answered stays where the captions put it, and a
# neighbour that is moved leaves it at least this long on the screen.
MIN_SHOW_SECONDS = 1.0
# Two answered phrases, one after the other, start at least this far apart.
MIN_GAP_SECONDS = 0.3
MIN_CONFIDENCE = 0.7
# A reading may not claim much more speech than the words take to say.
HEARD_WORDS_A_DAF_WORD = 4
# Where a run of never-lit words may be placed: from a little before the words
# ahead of it on the page were lit to a little after the words behind it were.
RUN_BEFORE_SECONDS = 10.0
RUN_AFTER_SECONDS = 20.0
RUN_WIDEST_SECONDS = 240.0
RUN_ALONE_SECONDS = 120.0
# A long placement is lit a phrase at a time, like the rest of the sync.
CHUNK_WORDS = 8
CHUNK_MIN_SECONDS = 0.6
ZERO = 0.05


# ---------------------------------------------------------------- reading a sync

class Page:
    """The text a sync covers, in page order: words[g] = (ref, word, text)."""

    def __init__(self, sync):
        text, self.refs = {}, []
        for seg in sync.get('segments') or []:
            ref = seg['ref']
            if ref not in text:
                text[ref] = {}
                self.refs.append(ref)
            parts = (seg.get('he') or '').split()
            for k, w in enumerate(range(int(seg['w0']), int(seg['w1']) + 1)):
                if k < len(parts):
                    text[ref].setdefault(w, parts[k])
        self.base, self.words = {}, []
        for ref in self.refs:
            self.base[ref] = len(self.words)
            count = max(text[ref]) + 1 if text[ref] else 0
            self.words.extend((ref, w, text[ref].get(w, '')) for w in range(count))
        self.size = {ref: (self.base[self.refs[i + 1]] if i + 1 < len(self.refs) else len(self.words)) - self.base[ref]
                     for i, ref in enumerate(self.refs)}

    def g(self, ref, w):
        return self.base[ref] + int(w)

    def has(self, ref, w):
        return ref in self.base and 0 <= int(w) < self.size[ref]

    def say(self, lo, hi):
        return ' '.join(self.words[g][2] for g in range(lo, hi + 1))

    def rows(self, lo, hi, start, end, heard='', source=''):
        """Words lo..hi as wordTimeline rows: one a ref, as the engine splits a
        highlight that runs over the end of a line."""
        out = []
        for g in range(lo, hi + 1):
            ref, w, _ = self.words[g]
            if out and out[-1]['ref'] == ref:
                out[-1]['w1'] = w
            else:
                out.append({'start': start, 'end': end, 'ref': ref, 'w0': w, 'w1': w,
                            'heardText': heard, 'source': source})
        return out


def states(sync, page):
    """The highlight as a viewer sees it: [{start, end, a, b, rows}] in time
    order, a and b the first and last word lit (numbered down the page). Rows
    of one moment (a highlight over the end of a line) are one state."""
    rows = [r for r in sync.get('wordTimeline') or []
            if r.get('w1') is not None and page.has(r.get('ref'), r['w0']) and page.has(r['ref'], r['w1'])]
    out = []
    for row in sorted(rows, key=lambda r: r['start']):
        a, b = page.g(row['ref'], row['w0']), page.g(row['ref'], row['w1'])
        if out and out[-1]['start'] == row['start'] and out[-1]['end'] == row['end']:
            last = out[-1]
            last['a'], last['b'] = min(last['a'], a), max(last['b'], b)
            last['rows'].append(row)
        else:
            out.append({'start': float(row['start']), 'end': float(row['end']), 'a': a, 'b': b, 'rows': [row]})
    return out


def phrases(sts):
    """The phrases a start can be given for, and which states follow each.

    A state is a new phrase when it lights two words or more that were never
    lit, or one such word somewhere other than the phrase before it. Its first
    new word is the one asked about. A state that only wavers on the phrase
    before it, or adds a word to its end, is a member of that phrase and moves
    with it. Any other state (the Rabbi going back to a line) belongs to no
    phrase and keeps its own time."""
    lit, out, parent = set(), [], None
    for i, st in enumerate(sts):
        new = [g for g in range(st['a'], st['b'] + 1) if g not in lit]
        overlaps = parent is not None and st['a'] <= parent['b'] and st['b'] >= parent['a']
        if new and (len(new) >= 2 or not overlaps):
            parent = {'id': f'P{len(out) + 1:03d}', 'state': i, 'first': new[0], 'a': st['a'], 'b': st['b'],
                      'time': st['start'], 'members': []}
            out.append(parent)
        elif overlaps:
            parent['members'].append(i)
            parent['b'] = max(parent['b'], st['b'])
        lit.update(range(st['a'], st['b'] + 1))
    return out


def first_lit(sts):
    """{word: the state that first lit it}."""
    first = {}
    for i, st in enumerate(sts):
        for g in range(st['a'], st['b'] + 1):
            first.setdefault(g, i)
    return first


def unlit_runs(page, sts):
    """The runs of words no state lit, with lit words on both sides of them on
    the page: [{id, lo, hi, after, before, look: (from, to)}]. The words ahead
    of the first lit word and behind the last one are another shiur's and are
    left out."""
    first = first_lit(sts)
    out, g, total = [], 0, len(page.words)
    while g < total:
        if g in first:
            g += 1
            continue
        hi = g
        while hi + 1 < total and hi + 1 not in first:
            hi += 1
        if g > 0 and hi + 1 < total:
            ahead, behind = sts[first[g - 1]]['start'], sts[first[hi + 1]]['start']
            if 0 <= behind - ahead <= RUN_WIDEST_SECONDS:
                look = (ahead - RUN_BEFORE_SECONDS, behind + RUN_AFTER_SECONDS)
            else:
                look = (ahead - RUN_BEFORE_SECONDS, ahead + RUN_ALONE_SECONDS)
            out.append({'id': f'U{len(out) + 1:03d}', 'lo': g, 'hi': hi, 'at': ahead,
                        'look': (round(max(0.0, look[0]), 2), round(look[1], 2))})
        g = hi + 1
    return out


def transcript_words(data):
    """[[text, start, end], ...]: the first witness of a saved transcripts file,
    or a plain {"words": [...]} transcript."""
    if isinstance(data, dict) and data.get('witnesses'):
        rows = data['witnesses'][0].get('words') or []
    else:
        rows = data.get('words', []) if isinstance(data, dict) else data
    out = []
    for r in rows:
        if isinstance(r, dict):
            r = [r.get('text', ''), r.get('start'), r.get('end')]
        if len(r) >= 3 and r[1] is not None:
            out.append([str(r[0]).strip(), float(r[1]), float(r[2] if r[2] is not None else r[1])])
    return out


# ------------------------------------------------------------------- the questions

def _clock(seconds):
    return f'{int(seconds // 60)}:{int(seconds % 60):02d}'


def render(sync, words, per_line=10, section_seconds=300):
    """heard.txt: the transcript with the highlight's own account laid in it."""
    page = Page(sync)
    sts = states(sync, page)
    phs = phrases(sts)
    runs = unlit_runs(page, sts)
    marks = []
    for ph in phs:
        note = ''
        last = max([ph['state']] + ph['members'])
        shown = sts[last]['end'] - ph['time']
        if shown < MIN_SHOW_SECONDS:
            note = f'   (on the screen {shown:.1f}s)'
        marks.append((ph['time'], 0, f">> {ph['id']}  lit at {ph['time']:.1f}s  D{ph['first']}-D{ph['b']}:  "
                                     f"{page.say(ph['first'], ph['b'])}{note}"))
    for run in runs:
        marks.append((run['at'], 1, f"   .. {run['id']}  never lit  D{run['lo']}-D{run['hi']}:  {page.say(run['lo'], run['hi'])}"
                                    f"   (look from {run['look'][0]:.0f}s to {run['look'][1]:.0f}s)"))
    marks.sort(key=lambda m: (m[0], m[1]))
    lines, m, section = [], 0, None
    for i in range(0, len(words), per_line):
        row = words[i:i + per_line]
        if section is None or row[0][1] >= section + section_seconds:
            section = (row[0][1] // section_seconds) * section_seconds
            lines.append(f'\n## {_clock(section)} to {_clock(section + section_seconds)}')
        while m < len(marks) and marks[m][0] <= row[-1][1]:
            lines.append(marks[m][2])
            m += 1
        lines.append(f'[{i} {row[0][1]:.1f}] ' + ' '.join(w[0] for w in row))
    lines.extend(mark[2] for mark in marks[m:])
    return '\n'.join(lines).lstrip('\n') + '\n', phs, runs


def instructions(video_id, phs, runs):
    return f'''# Smoothing a caption sync: how to answer

You are given heard.txt: everything a speech model heard in one Daf Yomi shiur, word
by word, and, laid into it, what the caption sync knows.

## What you are looking at

- A line like `[5300 1695.2] w w w ...` is ten heard words. The first number is the
  number of the first word on the line (the next is 5301, and so on). The second is
  the second of the recording at which that word starts.
- The Rabbi reads the Gemara aloud and explains it, in English or in Hebrew. The
  model writes the explanation well. It writes his READING badly: the Hebrew and
  Aramaic words come out spelled by ear, in Ashkenazi pronunciation, run together or
  split, sometimes as English or Hebrew words that merely sound alike.
- `>> P012  lit at 1702.3s  D1234-D1240:  words` is a phrase of the daf, and the
  second a person watching the shiur put the highlight on it. It stands in the text
  at that second. He is usually a second or two behind the Rabbi, sometimes much
  more, now and then ahead.
- `   .. U007  never lit  D1241-D1249:  words   (look from 1690s to 1735s)` is a run
  of the daf's words that were never highlighted. It stands after the phrase before
  it on the page. The Rabbi may have read it quickly, between the two phrases around
  it, or not at all.
- D numbers count the daf's words down the page.

## What to answer

**For a phrase (P):** the number of the heard word at which the Rabbi STARTS reading
that phrase. Look a little before the mark (up to {EARLIER_SECONDS:.0f} seconds) and a little after it
(up to {LATER_SECONDS:.0f}). If he reads it more than once there, take the reading nearest the mark.
If the mark already stands at the right word, answer that word: it costs nothing.

**For a run never lit (U):** which heard words are his reading of which of its words,
as one or more placements. A placement may cover the whole run or a part of it.
If the words after the run were lit before he had finished reading the run, answer
their phrase's start as well, so that the two do not overlap.

**Leave out** whatever you cannot find. A phrase you do not answer stays exactly where
the captions put it. A confident wrong answer is worse than none: it moves a
highlight that was nearly right. Answers with confidence under {MIN_CONFIDENCE} are not used.

If a run was plainly not read in this shiur (he skips it, or only says what it means),
you may list it under "unread". That is recorded and changes nothing yet.

## What to hand in

Write answers.json in this folder:

{{"schema": "{ANSWERS_SCHEMA}", "videoId": "{video_id}",
 "starts": [
   {{"phrase": "P012", "heard": 5316, "confidence": 0.9, "why": "a few words: what he says there"}}
 ],
 "placements": [
   {{"daf": [1241, 1249], "heard": [5290, 5301], "confidence": 0.8, "why": "a few words"}}
 ],
 "unread": [
   {{"run": "U031", "why": "a few words"}}
 ]}}

A placement's D numbers must lie inside one run, and its heard words inside that
run's "look from ... to ..." seconds. It may not claim much more speech than the
words take to say (about {HEARD_WORDS_A_DAF_WORD} heard words for each daf word at most).

This shiur has {len(phs)} phrases and {len(runs)} runs never lit.
'''


# ------------------------------------------------------------------- the patching

def _refuse(report, kind, what, why):
    report['refused'].append({'kind': kind, 'what': what, 'why': why})


def _confident(entry):
    c = entry.get('confidence')
    return c is None or (isinstance(c, (int, float)) and not isinstance(c, bool) and c >= MIN_CONFIDENCE)


def _heard_index(value, words):
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value < len(words)


def _increasing(items):
    """The largest set of answered phrases whose times rise with their order,
    and of two as large the one that moves its phrases least: indexes into
    items = [(order, time, seconds moved)], already sorted by order."""
    best, back = [(1, -abs(it[2])) for it in items], [-1] * len(items)
    for i in range(len(items)):
        for j in range(i):
            if items[j][1] + MIN_GAP_SECONDS <= items[i][1]:
                reach = (best[j][0] + 1, best[j][1] - abs(items[i][2]))
                if reach > best[i]:
                    best[i], back[i] = reach, j
    if not items:
        return set()
    i = max(range(len(items)), key=lambda k: best[k])
    keep = set()
    while i >= 0:
        keep.add(i)
        i = back[i]
    return keep


def _phrase_times(phs, wanted):
    """Where each phrase starts once the answers in `wanted` ({phrase index:
    time}) are used: an answered phrase at its answer, held between the
    unanswered phrases either side of it; an unanswered one where it was.
    Returns ({index: time}, {index: why it was refused}, how many were held)."""
    wanted, refused = dict(wanted), {}
    while True:
        order = sorted(wanted)
        keep = _increasing([(i, wanted[i], wanted[i] - phs[i]['time']) for i in order])
        crossed = [order[k] for k in range(len(order)) if k not in keep]
        for i in crossed:
            refused[i] = 'its answer is out of order with the answers for the phrases around it'
            del wanted[i]
        times, held, squeezed = {}, 0, []
        for i in sorted(wanted):
            lo = hi = None
            for j in range(i - 1, -1, -1):
                if j not in wanted:
                    lo = phs[j]['time'] + MIN_SHOW_SECONDS
                    break
            for j in range(i + 1, len(phs)):
                if j not in wanted:
                    hi = phs[j]['time'] - MIN_SHOW_SECONDS
                    break
            t = wanted[i]
            if lo is not None and hi is not None and lo > hi:
                squeezed.append(i)
                continue
            if lo is not None and t < lo:
                t, held = lo, held + 1
            if hi is not None and t > hi:
                t, held = hi, held + 1
            times[i] = t
        for i in squeezed:
            refused[i] = 'the phrases either side of it were not answered and leave it no room'
            del wanted[i]
        if not crossed and not squeezed:
            # Holding can bring two answered phrases together: let the later give way.
            late = [i for a, i in zip(sorted(times), sorted(times)[1:]) if times[i] < times[a] + MIN_GAP_SECONDS]
            if not late:
                return times, refused, held
            for i in late:
                refused[i] = 'held between its neighbours it would start with the phrase before it'
                del wanted[i]


def _warp(xs, ys, t):
    """The patched time of a moment of the plain sync: the states' own moves,
    with a straight line between two states."""
    j = bisect.bisect_right(xs, t) - 1
    if j < 0:
        return ys[0]
    if j >= len(xs) - 1:
        return ys[-1] + (t - xs[-1])      # after the last highlight: carried with it
    if xs[j + 1] <= xs[j]:
        return ys[j]
    return ys[j] + (ys[j + 1] - ys[j]) * (t - xs[j]) / (xs[j + 1] - xs[j])


def _lit(sts):
    out = set()
    for st in sts:
        if st['end'] - st['start'] > ZERO:
            out.update(range(st['a'], st['b'] + 1))
    return out


def _move(sts, phs, times):
    """The states with every phrase at times[its index]. Members move with
    their phrase; a state of no phrase stays; all are held inside their phrase's
    stretch, so the order of the states is never changed."""
    final = [st['start'] for st in sts]
    owner, moves = {}, {}
    for k, ph in enumerate(phs):
        owner[ph['state']] = k
        for i in ph['members']:
            moves[i] = k
    starts = [times.get(k, ph['time']) for k, ph in enumerate(phs)]
    k = -1
    for i, st in enumerate(sts):
        if i in owner:
            k = owner[i]
            final[i] = starts[k]
            continue
        target = st['start']
        if i in moves:
            target += starts[moves[i]] - phs[moves[i]]['time']
        lo = starts[k] if k >= 0 else 0.0
        hi = starts[k + 1] if k + 1 < len(phs) else float('inf')
        final[i] = min(max(target, lo), hi)
    for i in range(1, len(final)):
        final[i] = max(final[i], final[i - 1])
    xs = [0.0] + [st['start'] for st in sts]
    ys = [0.0] + final
    out = []
    for i, st in enumerate(sts):
        if i + 1 < len(sts) and abs(st['end'] - sts[i + 1]['start']) < 0.011:
            end = final[i + 1]
        else:
            end = max(final[i], final[i] + (st['end'] - st['start']))
            if i + 1 < len(sts):
                end = max(final[i], min(end, max(final[i + 1], _warp(xs, ys, st['end']))))
        if end - final[i] < ZERO <= st['end'] - st['start']:
            continue      # held to nothing between two phrases: its words are lit by them
        out.append({**st, 'start': final[i], 'end': end,
                    'rows': [{**r, 'start': final[i], 'end': end} for r in st['rows']]})
    return out, xs, ys


def _place(sts, page, run, placement, words, duration):
    """The states with one placement laid over them, or None with the reason."""
    d0, d1 = placement['daf']
    h0, h1 = placement['heard']
    t0, t1 = words[h0][1], max(words[h1][2], words[h1][1])
    if t1 - t0 < ZERO:
        t1 = t0 + CHUNK_MIN_SECONDS
    starts = [st['start'] for st in sts]
    at = bisect.bisect_right(starts, t0) - 1          # the state on the screen when he begins
    after = bisect.bisect_right(starts, t1) - 1       # and when he ends
    resume = after >= 0 and sts[after]['a'] > d1 and sts[after]['end'] > t1 + ZERO
    if resume:
        end = t1
    elif after + 1 < len(sts):
        end = sts[after + 1]['start']
    else:
        end = min(duration, max(t1, sts[-1]['end'] if sts else t1))
    if end - t0 < ZERO:
        return None, 'no time is left for it there'
    n = d1 - d0 + 1
    pieces = max(1, min(math.ceil(n / CHUNK_WORDS), int((t1 - t0) / CHUNK_MIN_SECONDS) or 1))
    added = []
    for p in range(pieces):
        lo = d0 + (n * p) // pieces
        hi = d0 + (n * (p + 1)) // pieces - 1
        ha = h0 + ((h1 - h0 + 1) * p) // pieces
        hb = h0 + ((h1 - h0 + 1) * (p + 1)) // pieces - 1
        start = t0 if p == 0 else max(t0, words[ha][1])
        added.append({'start': start, 'end': end, 'a': lo, 'b': hi, 'saidUntil': max(words[max(hb, ha)][2], start),
                      'rows': page.rows(lo, hi, start, end, ' '.join(w[0] for w in words[ha:max(hb, ha) + 1]),
                                        'caption-patch')})
    for a, b in zip(added, added[1:]):
        if b['start'] <= a['start']:
            b['start'] = min(end, a['start'] + ZERO * 2)
        a['end'] = b['start']
    for st in added:
        for r in st['rows']:
            r['start'], r['end'] = st['start'], st['end']
    out = []
    for i, st in enumerate(sts):
        if st['end'] <= t0 or st['start'] >= end:
            out.append(st)
            continue
        if st['start'] < t0:
            out.append({**st, 'end': t0, 'rows': [{**r, 'end': t0} for r in st['rows']]})
        if st['end'] > end and (st['start'] >= t0 or (resume and i == after)):
            out.append({**st, 'start': end, 'rows': [{**r, 'start': end} for r in st['rows']]})
    out.extend(added)
    out.sort(key=lambda s: s['start'])
    return out, None


def _segments(sync, page, xs, ys, placed):
    """The phrase rows: every time carried by the same moves as the highlight,
    and the estimated rows a placement read given the time it was read at."""
    time_of = {}
    for st in placed:
        n = st['b'] - st['a'] + 1
        said = max(0.0, min(st['end'], st.get('saidUntil', st['end'])) - st['start'])
        for k, g in enumerate(range(st['a'], st['b'] + 1)):
            time_of[g] = (st['start'] + said * k / n, st['start'] + said * (k + 1) / n)
    out = []
    for seg in sync.get('segments') or []:
        seg = dict(seg)
        seg['start'] = round(_warp(xs, ys, float(seg['start'])), 2)
        seg['end'] = round(max(seg['start'], _warp(xs, ys, float(seg['end']))), 2)
        if not seg.get('estimated') or not page.has(seg['ref'], seg['w0']):
            out.append(seg)
            continue
        base = page.base[seg['ref']]
        parts, w = (seg.get('he') or '').split(), int(seg['w0'])
        while w <= int(seg['w1']):
            read = base + w in time_of
            last = w
            while last + 1 <= int(seg['w1']) and (base + last + 1 in time_of) == read:
                last += 1
            piece = {**seg, 'w0': w, 'w1': last,
                     'he': ' '.join(parts[w - int(seg['w0']):last - int(seg['w0']) + 1])}
            if read:
                piece.pop('estimated', None)
                piece['start'] = round(time_of[base + w][0], 2)
                piece['end'] = round(max(piece['start'], time_of[base + last][1]), 2)
            out.append(piece)
            w = last + 1
    return out


def apply(sync, words, answers):
    """(the patched sync, a report). `sync` is the plain caption sync."""
    if sync.get('captionPatch'):
        raise ValueError('that sync is already patched: patch the plain one')
    page = Page(sync)
    sts = states(sync, page)
    phs = phrases(sts)
    runs = unlit_runs(page, sts)
    duration = float(sync.get('duration') or (sts[-1]['end'] if sts else 0.0))
    report = {'phrases': len(phs), 'runs': len(runs), 'runWords': sum(r['hi'] - r['lo'] + 1 for r in runs),
              'startsHandedIn': len(answers.get('starts') or []),
              'placementsHandedIn': len(answers.get('placements') or []),
              'unread': len(answers.get('unread') or []), 'refused': []}

    by_id = {ph['id']: k for k, ph in enumerate(phs)}
    wanted = {}
    for entry in answers.get('starts') or []:
        k = by_id.get(entry.get('phrase'))
        what = entry.get('phrase')
        if k is None:
            _refuse(report, 'start', what, 'no such phrase')
        elif k in wanted:
            _refuse(report, 'start', what, 'answered twice')
        elif not _heard_index(entry.get('heard'), words):
            _refuse(report, 'start', what, 'not the number of a heard word')
        elif not _confident(entry):
            _refuse(report, 'start', what, f'confidence under {MIN_CONFIDENCE}')
        else:
            t = words[entry['heard']][1]
            if not phs[k]['time'] - EARLIER_SECONDS <= t <= phs[k]['time'] + LATER_SECONDS:
                _refuse(report, 'start', what, f"{t - phs[k]['time']:+.0f}s from where it was lit is further than a start may move it")
            else:
                wanted[k] = t

    before = _lit(sts)
    while True:
        times, crossed, held = _phrase_times(phs, wanted)
        moved, xs, ys = _move(sts, phs, times)
        lost = before - _lit(moved)
        if not lost:
            break
        # A word went dark: give up the answers around the state that lit it.
        first = first_lit(sts)
        blame = set()
        for g in lost:
            k = max((k for k, ph in enumerate(phs) if ph['state'] <= first[g]), default=None)
            blame.update(j for j in (k, None if k is None else k + 1) if j in times)
        if not blame:
            blame = set(times)
        for k in blame:
            wanted.pop(k, None)
            crossed[k] = 'with it a word that was lit would no longer be'
    for k, why in sorted(crossed.items()):
        _refuse(report, 'start', phs[k]['id'], why)
    report['startsUsed'] = len(times)
    report['startsHeld'] = held
    shifts = sorted(times[k] - phs[k]['time'] for k in times)
    report['startsMoved'] = {
        'earlierOver1s': sum(1 for s in shifts if s < -1), 'laterOver1s': sum(1 for s in shifts if s > 1),
        'within1s': sum(1 for s in shifts if abs(s) <= 1),
        'median': round(shifts[len(shifts) // 2], 2) if shifts else None,
        'most': round(max(shifts, key=abs), 2) if shifts else None,
    }

    used, taken = 0, set()
    for entry in answers.get('placements') or []:
        daf, heard = entry.get('daf'), entry.get('heard')
        what = f'D{daf[0]}-D{daf[1]}' if isinstance(daf, list) and len(daf) == 2 else str(daf)
        if not (isinstance(daf, list) and len(daf) == 2 and all(isinstance(d, int) and not isinstance(d, bool) for d in daf)
                and daf[0] <= daf[1]):
            _refuse(report, 'placement', what, '"daf" is not [first D number, last D number]')
            continue
        run = next((r for r in runs if r['lo'] <= daf[0] and daf[1] <= r['hi']), None)
        if run is None:
            _refuse(report, 'placement', what, 'those words are not inside one run of never-lit words')
        elif not (isinstance(heard, list) and len(heard) == 2 and all(_heard_index(h, words) for h in heard)
                  and heard[0] <= heard[1]):
            _refuse(report, 'placement', what, '"heard" is not [first heard number, last heard number]')
        elif not _confident(entry):
            _refuse(report, 'placement', what, f'confidence under {MIN_CONFIDENCE}')
        elif taken & set(range(daf[0], daf[1] + 1)):
            _refuse(report, 'placement', what, 'some of those words were placed by an earlier answer')
        elif heard[1] - heard[0] + 1 > HEARD_WORDS_A_DAF_WORD * (daf[1] - daf[0] + 1) + HEARD_WORDS_A_DAF_WORD:
            _refuse(report, 'placement', what, 'more speech than those words take to say')
        elif not run['look'][0] <= words[heard[0]][1] <= words[heard[1]][1] <= run['look'][1]:
            _refuse(report, 'placement', what, f"outside the seconds its run may be placed in ({run['look'][0]:.0f} to {run['look'][1]:.0f})")
        else:
            tried, why = _place(moved, page, run, {'daf': daf, 'heard': heard}, words, duration)
            if tried is None:
                _refuse(report, 'placement', what, why)
            elif before - _lit(tried):
                _refuse(report, 'placement', what, 'it would cover a phrase that was lit for that moment only')
            else:
                moved, used = tried, used + 1
                taken.update(range(daf[0], daf[1] + 1))
    placed = [st for st in moved if 'saidUntil' in st]
    report['placementsUsed'] = used
    report['wordsPlaced'] = len(taken)

    timeline = []
    for st in moved:
        for r in st['rows']:
            timeline.append({**r, 'start': round(st['start'], 2), 'end': round(st['end'], 2)})
    after = _lit(moved)
    report['wordsLitBefore'] = len(before)
    report['wordsLitAfter'] = len(after)
    report['wordsLost'] = len(before - after)
    report['rowsOutOfOrder'] = sum(1 for a, b in zip(timeline, timeline[1:]) if b['start'] < a['start']) \
        + sum(1 for r in timeline if r['end'] < r['start'])

    patched = {k: v for k, v in sync.items() if k not in ('segments', 'wordTimeline')}
    patched['segments'] = _segments(sync, page, xs, ys, placed)
    patched['wordTimeline'] = timeline
    patched['captionPatch'] = {
        'schema': PATCH_SCHEMA,
        'answeredBy': answers.get('answeredBy'),
        'starts': report['startsUsed'], 'placements': used, 'wordsPlaced': len(taken),
    }
    return patched, report


# ------------------------------------------------------------- a results checkout

def sync_path(results, video_id):
    """The caption sync of a video in a results checkout, or None."""
    for prefix in PREFIXES:
        path = os.path.join(results, 'by-video', f'{prefix}{video_id}.json')
        if os.path.exists(path):
            return path
    return None


def plain_sync(results, video_id):
    """The sync as the captions alone made it: the kept copy if the published
    one has been patched since."""
    path = sync_path(results, video_id)
    if path is None:
        raise SystemExit(f'No caption sync is published for {video_id}.')
    with open(path, encoding='utf-8') as f:
        sync = json.load(f)
    if sync.get('generator') != 'caption_ocr_align.py':
        raise SystemExit(f'{os.path.basename(path)} was not made from captions.')
    if not sync.get('captionPatch'):
        return sync
    kept = os.path.join(results, PLAIN, os.path.basename(path))
    if not os.path.exists(kept):
        raise SystemExit(f'{video_id} is patched and its plain sync was not kept.')
    with open(kept, encoding='utf-8') as f:
        return json.load(f)


def heard_words(results, video_id):
    path = os.path.join(results, TRANSCRIPTS, f'{video_id}.json.gz')
    if not os.path.exists(path):
        raise SystemExit(f'No transcript is kept for {video_id} (caption-transcript.yml makes one).')
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return transcript_words(json.load(f))


def unpatched(results):
    """[{videoId, refs, sync}] for every caption shiur with a transcript and no
    answers, oldest transcript first."""
    out = []
    for path in sorted(glob.glob(os.path.join(results, TRANSCRIPTS, '*.json.gz')), key=os.path.getmtime):
        video_id = os.path.basename(path)[:-len('.json.gz')]
        if not VIDEO_ID.match(video_id) or os.path.exists(os.path.join(results, ANSWERS, f'{video_id}.json')):
            continue
        sync = sync_path(results, video_id)
        if sync is None:
            continue
        try:
            with open(sync, encoding='utf-8') as f:
                refs = json.load(f).get('primaryRefs') or []
        except (OSError, ValueError):
            continue
        out.append({'videoId': video_id, 'refs': refs, 'sync': os.path.relpath(sync, results)})
    return out


def _read(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def _write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)      # as publish_alignment.py writes a sync


def _daf_copies(results, published, video_id):
    """The by-ref files that hold this same shiur's caption sync. A daf's file
    belongs to whichever recording was synced for it last: one that now holds
    another video's sync, or a voice sync, is not this shiur's and is left."""
    name = os.path.basename(published)
    prefix = name[:-len(f'{video_id}.json')]
    out = []
    for ref in _read(published).get('primaryRefs') or []:
        path = os.path.join(results, 'by-ref', prefix + re.sub(r'\s+', '-', str(ref).strip()) + '.json')
        try:
            there = _read(path)
        except (OSError, ValueError):
            continue
        if there.get('videoId') == video_id and there.get('generator') == 'caption_ocr_align.py':
            out.append(path)
    return out


def publish(results, video_id, answers=None, write=False):
    """Patches a shiur in a results checkout. Returns the report, with the
    files written (or that would be) under "files", relative to the checkout."""
    published = sync_path(results, video_id)
    if published is None:
        raise SystemExit(f'No caption sync is published for {video_id}.')
    name = os.path.basename(published)
    kept_answers = os.path.join(results, ANSWERS, f'{video_id}.json')
    if answers is None:
        if not os.path.exists(kept_answers):
            raise SystemExit(f'No answers were given and none are kept for {video_id}.')
        answers = _read(kept_answers)
    if answers.get('schema') != ANSWERS_SCHEMA or answers.get('videoId') != video_id:
        raise SystemExit(f'The answers must have "schema": "{ANSWERS_SCHEMA}" and "videoId": "{video_id}".')
    plain = plain_sync(results, video_id)
    patched, report = apply(plain, heard_words(results, video_id), answers)
    report = {'videoId': video_id, **report, 'problems': problems(report)}
    report['ok'] = not report['problems']
    copies = _daf_copies(results, published, video_id)
    report['files'] = [os.path.relpath(p, results) for p in
                       [published] + copies + [os.path.join(results, PLAIN, name), kept_answers]]
    report['written'] = bool(write and report['ok'])
    if report['written']:
        _write(os.path.join(results, PLAIN, name), plain)
        for path in [published] + copies:
            _write(path, patched)
        _write(kept_answers, answers)
    return report


def restore(results, video_id, write=False):
    """Puts a patched shiur's plain sync back where it is published. The kept
    answers stay, so publish can patch it again."""
    published = sync_path(results, video_id)
    if published is None:
        raise SystemExit(f'No caption sync is published for {video_id}.')
    if not _read(published).get('captionPatch'):
        return {'videoId': video_id, 'patched': False, 'files': [], 'written': False}
    plain = plain_sync(results, video_id)
    paths = [published] + _daf_copies(results, published, video_id)
    if write:
        for path in paths:
            _write(path, plain)
    return {'videoId': video_id, 'patched': True, 'files': [os.path.relpath(p, results) for p in paths],
            'written': bool(write)}


def answers_input(answers):
    """An answers file on one line, as the publishing workflow's input takes it.
    The reasons are for a reader and are left out if the line would be long."""
    line = json.dumps(answers, ensure_ascii=False, separators=(',', ':'))
    if len(line) > 40000:
        slim = {**answers, **{key: [{k: v for k, v in e.items() if k != 'why'} for e in answers.get(key) or []]
                              for key in ('starts', 'placements', 'unread')}}
        line = json.dumps(slim, ensure_ascii=False, separators=(',', ':'))
    return line


def problems(report):
    out = []
    if report['wordsLost']:
        out.append(f"{report['wordsLost']} word(s) that were lit would no longer be")
    if report['rowsOutOfOrder']:
        out.append(f"{report['rowsOutOfOrder']} row(s) of the highlight would be out of order")
    if report['startsHandedIn'] + report['placementsHandedIn'] and not report['startsUsed'] + report['placementsUsed']:
        out.append('none of the answers handed in was used')
    return out


def write_questions(results, video_id, out):
    sync, words = plain_sync(results, video_id), heard_words(results, video_id)
    if not words:
        raise SystemExit(f'The transcript of {video_id} holds no words.')
    os.makedirs(out, exist_ok=True)
    text, phs, runs = render(sync, words)
    with open(os.path.join(out, 'heard.txt'), 'w', encoding='utf-8') as f:
        f.write(text)
    with open(os.path.join(out, 'INSTRUCTIONS.md'), 'w', encoding='utf-8') as f:
        f.write(instructions(video_id, phs, runs))
    base = {'videoId': video_id, 'phrases': len(phs), 'runs': len(runs),
            'runWords': sum(r['hi'] - r['lo'] + 1 for r in runs), 'heardWords': len(words),
            'lines': text.count('\n')}
    with open(os.path.join(out, 'base.json'), 'w', encoding='utf-8') as f:
        json.dump(base, f)
    return base


def check_answers(results, video_id, out):
    path = os.path.join(out, 'answers.json')
    with open(path, encoding='utf-8') as f:
        answers = json.load(f)
    if answers.get('schema') != ANSWERS_SCHEMA or answers.get('videoId') != video_id:
        raise SystemExit(f'{path} must have "schema": "{ANSWERS_SCHEMA}" and "videoId": "{video_id}".')
    patched, report = apply(plain_sync(results, video_id), heard_words(results, video_id), answers)
    report = {'videoId': video_id, **report, 'problems': problems(report)}
    report['ok'] = not report['problems']
    if report['ok']:
        with open(os.path.join(out, 'patched.json'), 'w', encoding='utf-8') as f:
            json.dump(patched, f, ensure_ascii=False, indent=2)
        with open(os.path.join(out, 'answers-input.txt'), 'w', encoding='utf-8') as f:
            f.write(answers_input(answers))
    return report


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='command', required=True)
    for name in ('list', 'questions', 'check'):
        s = sub.add_parser(name)
        s.add_argument('--results', required=True, help='A checkout of the results branch.')
        if name != 'list':
            s.add_argument('--video-id', required=True)
            s.add_argument('--out', required=True, help='A working folder for this shiur.')
    for name in ('publish', 'restore'):
        s = sub.add_parser(name)
        s.add_argument('--results', required=True, help='A checkout of the results branch.')
        s.add_argument('--video-id', required=True)
        s.add_argument('--write', action='store_true', help='Change the files. Without it, only report.')
        if name == 'publish':
            s.add_argument('--answers', help='An answers file. Left out: the answers kept for the shiur.')
    s = sub.add_parser('apply')
    s.add_argument('--sync', required=True, help='The plain caption sync (by-video/<id>.json).')
    s.add_argument('--transcript', required=True, help='Its transcript (.json or .json.gz).')
    s.add_argument('--answers', required=True)
    s.add_argument('--out', required=True, help='Where the patched sync is written.')
    args = p.parse_args(argv)
    if args.command == 'list':
        for shiur in unpatched(args.results):
            print(json.dumps(shiur, ensure_ascii=False))
        return 0
    if args.command == 'apply':
        with open(args.sync, encoding='utf-8') as f:
            sync = json.load(f)
        opener = gzip.open if args.transcript.endswith('.gz') else open
        with opener(args.transcript, 'rt', encoding='utf-8') as f:
            words = transcript_words(json.load(f))
        with open(args.answers, encoding='utf-8') as f:
            answers = json.load(f)
        if answers.get('schema') != ANSWERS_SCHEMA:
            raise SystemExit(f'The answers must have "schema": "{ANSWERS_SCHEMA}".')
        if answers.get('videoId') and sync.get('videoId') and answers['videoId'] != sync['videoId']:
            raise SystemExit('The answers are for another video.')
        patched, report = apply(sync, words, answers)
        report['problems'] = problems(report)
        report['ok'] = not report['problems']
        print(json.dumps(report, ensure_ascii=False))
        if not report['ok']:
            return 1
        with open(args.out, 'w', encoding='utf-8') as f:
            json.dump(patched, f, ensure_ascii=False, indent=2)
        return 0
    if not VIDEO_ID.match(args.video_id):
        raise SystemExit(f'Not a video id: {args.video_id}')
    if args.command == 'questions':
        print(json.dumps(write_questions(args.results, args.video_id, args.out)))
        return 0
    if args.command == 'restore':
        print(json.dumps(restore(args.results, args.video_id, write=args.write), ensure_ascii=False))
        return 0
    if args.command == 'publish':
        report = publish(args.results, args.video_id, answers=_read(args.answers) if args.answers else None,
                         write=args.write)
        print(json.dumps(report, ensure_ascii=False))
        return 0 if report['ok'] else 1
    report = check_answers(args.results, args.video_id, args.out)
    print(json.dumps(report, ensure_ascii=False))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
