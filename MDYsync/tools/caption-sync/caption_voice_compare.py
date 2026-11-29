#!/usr/bin/env python3
"""How far the on-screen highlight is from the voice, for one MDY shiur.

Mercaz Daf Yomi's captions are highlighted by a person while the shiur goes
out. A caption sync (caption_ocr_align.py) records when each word was lit --
where that person was, not where the Rabbi was. This puts a voice alignment of
the SAME video beside it (voice_align.py, from an ElevenLabs transcript or from
YouTube's automatic captions) and says how the two differ:

    python3 caption_voice_compare.py yt-transcript --json3 subs.json3 --out yt.json
    python3 caption_voice_compare.py compare --captions Arakhin-11a.json \
        --voice out-el/alignment.json [--voice-b out-yt/alignment.json] --out compare.json
    python3 caption_voice_compare.py sample --captions Arakhin-11a.json --transcript yt.json

yt-transcript  turns YouTube's automatic captions (yt-dlp --write-auto-subs
               --sub-format json3) into the transcript voice_align.py reads
               with --transcript: {"words": [[text, start, end], ...]}.
compare        lag: for the first word of each newly lit phrase, the second it
               was lit minus the second the voice says it (positive = the
               highlight came late); neverLit: of the daf words no caption
               lit, how many the voice heard read; and, with --voice-b, how
               far two voice alignments are from each other.

sample         for a dozen newly lit phrases spread over the shiur: the daf's
               words, and what the transcript holds around the second they
               were lit -- what a reader of that transcript would have to
               recognise them in.

questions      a blind test of whether a rough transcript can be read: for a
               spread of newly lit phrases and of runs no caption lit, the
               daf's words and the numbered words heard around them. The
               reader answers with the number of the heard word where the
               phrase starts.
score          those answers against a voice alignment the reader did not see.

score_against_captions.py asks the opposite question (is the voice engine
where the captions are). Stdlib only. Nothing is published.
"""
import argparse
import json
import statistics
import sys

# Two sayings of the same words further apart than this are not the same
# saying (the Rabbi reads a line, explains it for a minute, reads it again).
SAME_SAYING_SECONDS = 60
# A voice placement gives a run of words one start; the words after the first
# are taken to follow at about reading pace.
SECONDS_A_WORD = 0.45


def youtube_words(json3):
    """YouTube's automatic captions, word by word: [[text, start, end], ...]."""
    stamped = []
    for event in json3.get('events') or []:
        base = event.get('tStartMs')
        if base is None:
            continue
        event_end = (base + (event.get('dDurationMs') or 0)) / 1000.0
        for seg in event.get('segs') or []:
            text = (seg.get('utf8') or '').strip()
            if not text or text.startswith('['):     # a line break, or [Music]
                continue
            start = (base + (seg.get('tOffsetMs') or 0)) / 1000.0
            for piece in text.split():
                stamped.append([piece, start, event_end])
    stamped.sort(key=lambda w: w[1])
    words = []
    for i, (text, start, event_end) in enumerate(stamped):
        nxt = stamped[i + 1][1] if i + 1 < len(stamped) else event_end
        end = nxt if start < nxt <= start + 3 else min(max(event_end, start + 0.2), start + 1.0)
        words.append([text, round(start, 3), round(max(end, start + 0.05), 3)])
    return words


def _amud(ref):
    return ref.rsplit(':', 1)[0]


def _rows(alignment):
    rows = [r for r in alignment.get('wordTimeline') or [] if r.get('ref') is not None and r.get('w1') is not None]
    return sorted(rows, key=lambda r: r['start'])


def first_lit(captions):
    """({(ref, w): second it was first lit}, {(ref, w): second} for the first
    word of each newly lit phrase only). A highlight is put on a phrase at a
    time, so only its first word says when the phrase was reached."""
    lit, leading, previous = {}, {}, None
    for row in _rows(captions):
        words = range(int(row['w0']), int(row['w1']) + 1)
        before = set(range(int(previous['w0']), int(previous['w1']) + 1)) \
            if previous and previous['ref'] == row['ref'] else set()
        new = [w for w in words if w not in before and (row['ref'], w) not in lit]
        if new:
            leading[(row['ref'], new[0])] = row['start']
        for w in words:
            lit.setdefault((row['ref'], w), row['start'])
        previous = row
    return lit, leading


def said_at(voice):
    """{(ref, w): second the voice says it, heard text} from a voice alignment."""
    said = {}
    for row in _rows(voice):
        n = int(row['w1']) - int(row['w0']) + 1
        pace = min(max(row['end'] - row['start'], 0.0) / n, SECONDS_A_WORD)
        for k in range(n):
            said.setdefault((row['ref'], int(row['w0']) + k), (row['start'] + k * pace, row.get('heardText') or ''))
    return said


def _spread(values):
    if not values:
        return None
    ordered = sorted(values)
    at = lambda q: ordered[min(len(ordered) - 1, int(q * len(ordered)))]
    return {'n': len(ordered), 'median': round(statistics.median(ordered), 2),
            'p10': round(at(0.10), 2), 'p25': round(at(0.25), 2), 'p75': round(at(0.75), 2), 'p90': round(at(0.90), 2)}


def _share(values, test):
    return round(sum(1 for v in values if test(v)) / len(values), 3) if values else None


def compare(captions, voice):
    primary = set(captions.get('primaryRefs') or captions.get('coveredRefs') or [])
    own = lambda ref: not primary or _amud(ref) in primary
    lit, leading = first_lit(captions)
    said = said_at(voice)

    pairs = [(key, t, said[key][0], said[key][1]) for key, t in leading.items() if own(key[0]) and key in said]
    lags = [t - v for _, t, v, _ in pairs if abs(t - v) <= SAME_SAYING_SECONDS]
    worst = sorted(((round(t - v, 1), key[0], key[1], round(t, 1), round(v, 1), heard[:40])
                    for key, t, v, heard in pairs if abs(t - v) <= SAME_SAYING_SECONDS), reverse=True)[:12]

    words = set()
    never_lit = set()
    for seg in captions.get('segments') or []:
        if not own(seg['ref']):
            continue
        span = {(seg['ref'], w) for w in range(int(seg['w0']), int(seg['w1']) + 1)}
        words |= span
        if seg.get('estimated'):
            never_lit |= {key for key in span if key not in lit}
    read_unlit = [key for key in never_lit if key in said]
    estimate_of = {}
    for seg in captions.get('segments') or []:
        if seg.get('estimated'):
            for w in range(int(seg['w0']), int(seg['w1']) + 1):
                estimate_of[(seg['ref'], w)] = seg['start']
    estimate_off = [abs(estimate_of[key] - said[key][0]) for key in read_unlit if key in estimate_of]

    usual = statistics.median(lags) if lags else 0.0
    return {
        'dafWords': len(words),
        'litByCaptions': sum(1 for key in words if key in lit),
        'saidByVoice': sum(1 for key in words if key in said),
        'litOrSaid': sum(1 for key in words if key in lit or key in said),
        'lag': {
            'phrasesCompared': len(lags),
            'otherSaying': len(pairs) - len(lags),
            'seconds': _spread(lags),
            # Were every phrase lit earlier by the usual delay: how many would be on time.
            'within1AfterUsualDelay': _share(lags, lambda x: abs(x - usual) <= 1),
            'within2AfterUsualDelay': _share(lags, lambda x: abs(x - usual) <= 2),
            'within1': _share(lags, lambda x: abs(x) <= 1),
            'within2': _share(lags, lambda x: abs(x) <= 2),
            'late2to5': _share(lags, lambda x: 2 < x <= 5),
            'lateOver5': _share(lags, lambda x: x > 5),
            'lateOver10': _share(lags, lambda x: x > 10),
            'early2to5': _share(lags, lambda x: -5 <= x < -2),
            'earlyOver5': _share(lags, lambda x: x < -5),
            'latest': worst,
        },
        'neverLit': {
            'words': len(never_lit),
            'readAccordingToVoice': len(read_unlit),
            'notHeard': len(never_lit) - len(read_unlit),
            'estimateOffSeconds': _spread(estimate_off),
            'estimateWithin5': _share(estimate_off, lambda x: x <= 5),
        },
    }


def agreement(a, b, captions=None):
    """Two voice alignments of one video: where both place a daf word, how far apart."""
    primary = set((captions or {}).get('primaryRefs') or [])
    own = lambda ref: not primary or _amud(ref) in primary
    sa, sb = said_at(a), said_at(b)
    both = [abs(sa[key][0] - sb[key][0]) for key in sa if key in sb and own(key[0])]
    return {
        'wordsA': sum(1 for key in sa if own(key[0])),
        'wordsB': sum(1 for key in sb if own(key[0])),
        'wordsBoth': len(both),
        'apartSeconds': _spread(both),
        'within2': _share(both, lambda x: x <= 2),
        'within5': _share(both, lambda x: x <= 5),
        'over30': _share(both, lambda x: x > 30),
    }


def transcript_words(data):
    """[[text, start, end], ...] from a transcript as voice_align.py reads one
    (--transcript) or as it saves them (transcripts.json: the first witness)."""
    if isinstance(data, dict) and data.get('witnesses'):
        return data['witnesses'][0]['words']
    rows = data.get('words', []) if isinstance(data, dict) else data
    return [r if isinstance(r, (list, tuple)) else [r.get('text', ''), r['start'], r['end']] for r in rows]


def samples(captions, words, count=12, before=5.0, after=12.0):
    """What a reader of the transcript would be shown for a newly lit phrase:
    the daf's words, the second they were lit, and everything heard from
    `before` seconds earlier to `after` seconds later. `count` phrases, spread
    evenly over the daf's own amudim."""
    primary = set(captions.get('primaryRefs') or captions.get('coveredRefs') or [])
    _, leading = first_lit(captions)
    phrases = sorted((t, ref, w) for (ref, w), t in leading.items() if not primary or _amud(ref) in primary)
    if not phrases:
        return []
    step = max(1, len(phrases) // count)
    out = []
    for t, ref, w in phrases[step // 2::step][:count]:
        he = next((seg.get('he', '') for seg in captions.get('segments') or []
                   if seg['ref'] == ref and int(seg['w0']) <= w <= int(seg['w1'])), '')
        heard = ' '.join(f"{'|' if row[1] >= t and (i == 0 or prev < t) else ''}{row[0]}"
                         for i, (row, prev) in enumerate(_with_previous(
                             [r for r in words if t - before <= r[1] <= t + after])))
        out.append({'lit': round(t, 1), 'ref': ref, 'word': w, 'daf': he, 'heard': heard})
    return out


def _with_previous(rows):
    previous = None
    for row in rows:
        yield row, (previous if previous is not None else float('-inf'))
        previous = row[1]


def daf_words(captions):
    """{ref: {word number: the word}} from the segments' own text."""
    out = {}
    for seg in captions.get('segments') or []:
        parts = (seg.get('he') or '').split()
        for k, w in enumerate(range(int(seg['w0']), int(seg['w1']) + 1)):
            if k < len(parts):
                out.setdefault(seg['ref'], {}).setdefault(w, parts[k])
    return out


def _spread_pick(items, count):
    if count <= 0 or not items:
        return []
    step = max(1, len(items) // count)
    return items[step // 2::step][:count]


def questions(captions, words, lit_count=40, unlit_count=30, before=25.0, after=12.0, widest=90.0):
    """Questions for a reader of a rough transcript, chosen without looking at
    any voice alignment. Two kinds, each spread evenly over the daf's own
    amudim: 'lit', the first word of a newly lit phrase (when does he start
    it?), and 'unlit', the first word of a run no caption lit (is it read
    here, and when?). Each carries the numbers of the heard words to show:
    from `before` seconds ahead of the caption's time to `after` behind it,
    or, for an unlit run, from the lit word before it on its line to the lit
    word after it."""
    primary = set(captions.get('primaryRefs') or captions.get('coveredRefs') or [])
    own = lambda ref: not primary or _amud(ref) in primary
    lit, leading = first_lit(captions)
    text = daf_words(captions)
    chosen = [('lit', ref, w, t, t - before, t + after)
              for t, ref, w in _spread_pick(sorted((t, ref, w) for (ref, w), t in leading.items() if own(ref)), lit_count)]

    runs = []
    for seg in captions.get('segments') or []:
        if not seg.get('estimated') or not own(seg['ref']):
            continue
        run = None
        for w in list(range(int(seg['w0']), int(seg['w1']) + 1)) + [None]:
            if w is not None and (seg['ref'], w) not in lit:
                run = run or [w, w]
                run[1] = w
            elif run:
                runs.append((seg['start'], seg['ref'], run[0], run[1]))
                run = None
    for estimate, ref, first, last in _spread_pick(sorted(runs), unlit_count):
        on_line = sorted(w for (r, w) in lit if r == ref)
        ahead = [lit[(ref, w)] for w in on_line if w < first][-1:]
        behind = [lit[(ref, w)] for w in on_line if w > last][:1]
        lo, hi = estimate - 30, estimate + 30
        if ahead and behind and 0 <= behind[0] - ahead[0] <= widest:
            lo, hi = min(ahead[0], estimate) - 8, max(behind[0], estimate) + 8
        chosen.append(('unlit', ref, first, estimate, lo, hi))

    out = []
    for n, (kind, ref, w, t, lo, hi) in enumerate(sorted(chosen, key=lambda c: c[3]), 1):
        line = text.get(ref, {})
        shown = [i for i, row in enumerate(words) if lo <= row[1] <= hi]
        out.append({
            'id': f'Q{n:03d}', 'kind': kind, 'ref': ref, 'word': w, 'captionTime': round(t, 2),
            'before': ' '.join(line[k] for k in range(w - 3, w) if k in line),
            'daf': ' '.join(line[k] for k in range(w, w + 8) if k in line),
            'heardFrom': shown[0] if shown else None, 'heardTo': shown[-1] if shown else None,
        })
    return out


def print_questions(qs, words, per_line=8):
    for q in qs:
        what = 'lit at' if q['kind'] == 'lit' else 'never lit; the sync guesses'
        print(f"{q['id']} {q['kind']}  {q['ref']} word {q['word']}  ({what} {q['captionTime']:.1f}s)")
        print(f"   daf: ({q['before']}) >> {q['daf']}")
        if q['heardFrom'] is None:
            print('   heard: nothing')
            continue
        for i in range(q['heardFrom'], q['heardTo'] + 1, per_line):
            row = words[i:min(i + per_line, q['heardTo'] + 1)]
            print(f"   [{i} {row[0][1]:.1f}] " + ' '.join(str(r[0]).strip() for r in row))


def score(qs, answers, words, yardstick):
    """The reader's answers against a voice alignment. An answer is the number
    of the heard word where the phrase starts, None (cannot tell: leave the
    captions as they are) or 'unread' (not read near here)."""
    said = said_at(yardstick)
    # Questions the reader had already seen the answer to are left out ("skip": [ids]).
    skip = set(answers.get('skip') or [])
    out = {'skipped': sorted(skip & {q['id'] for q in qs})}
    for kind in ('lit', 'unlit'):
        mine, theirs, other, missed, wrongly_unread, unheard_placed, worst = [], [], 0, 0, 0, 0, []
        asked = [q for q in qs if q['kind'] == kind and q['id'] not in skip]
        for q in asked:
            answer = answers.get(q['id'])
            truth = said.get((q['ref'], q['word']))
            placed = isinstance(answer, int) and not isinstance(answer, bool) and 0 <= answer < len(words)
            if truth is None:
                unheard_placed += 1 if placed else 0
                continue
            if answer == 'unread':
                wrongly_unread += 1
            elif not placed:
                missed += 1
            elif abs(words[answer][1] - truth[0]) > SAME_SAYING_SECONDS:
                other += 1
            else:
                mine.append(words[answer][1] - truth[0])
                theirs.append(q['captionTime'] - truth[0])
                worst.append((round(abs(mine[-1]), 1), q['id'], round(mine[-1], 1), round(theirs[-1], 1)))
        out[kind] = {
            'asked': len(asked),
            'answeredWithAPlace': sum(1 for q in asked if isinstance(answers.get(q['id']), int)),
            'saidUnread': sum(1 for q in asked if answers.get(q['id']) == 'unread'),
            'leftAlone': sum(1 for q in asked if answers.get(q['id']) is None),
            'yardstickHeard': sum(1 for q in asked if (q['ref'], q['word']) in said),
            'compared': len(mine),
            'readerOffSeconds': _spread([abs(x) for x in mine]),
            'readerWithin1': _share(mine, lambda x: abs(x) <= 1),
            'readerWithin2': _share(mine, lambda x: abs(x) <= 2),
            'readerWithin5': _share(mine, lambda x: abs(x) <= 5),
            'captionsOffSeconds': _spread([abs(x) for x in theirs]),
            'captionsWithin1': _share(theirs, lambda x: abs(x) <= 1),
            'captionsWithin2': _share(theirs, lambda x: abs(x) <= 2),
            'captionsWithin5': _share(theirs, lambda x: abs(x) <= 5),
            'otherSaying': other,
            'yardstickHeardReaderLeftAlone': missed,
            'yardstickHeardReaderSaidUnread': wrongly_unread,
            'readerPlacedYardstickDidNotHear': unheard_placed,
            'furthest': sorted(worst, reverse=True)[:8],
        }
    return out


def steadied(captions, frame_seconds=1 / 3):
    """The caption sync with its word timeline steadied as stage 2 would
    (steady_highlight.py), rebuilt from the published rows: a row on the screen
    for two seconds is taken as six frames. Returns (captions, changes before,
    changes after)."""
    from types import SimpleNamespace
    from steady_highlight import steady_events
    refs, size = [], {}
    for seg in captions.get('segments') or []:
        if seg['ref'] not in size:
            refs.append(seg['ref'])
        size[seg['ref']] = max(size.get(seg['ref'], 0), int(seg['w1']) + 1)
    base, total = {}, 0
    for ref in refs:
        base[ref] = total
        total += size[ref]
    where = [(ref, w) for ref in refs for w in range(size[ref])]
    readings = []
    for row in _rows(captions):
        if row['ref'] not in base:
            continue
        a, b = base[row['ref']] + int(row['w0']), base[row['ref']] + int(row['w1'])
        if readings and readings[-1][0] == row['start'] and readings[-1][1] == row['end']:
            readings[-1][2], readings[-1][3] = min(readings[-1][2], a), max(readings[-1][3], b)
        else:
            readings.append([row['start'], row['end'], a, b])
    events = []
    for start, end, a, b in readings:
        n = max(1, round((end - start) / frame_seconds))
        events.extend(SimpleNamespace(t=round(start + k * (end - start) / n, 2), start_idx=a, end_idx=b)
                      for k in range(n))
    rows = []
    for ev, (a, b) in zip(events, steady_events(events, frame_seconds)):
        if rows and rows[-1][1:] == [a, b]:
            continue
        rows.append([ev.t, a, b])
    timeline = []
    for i, (t, a, b) in enumerate(rows):
        end = rows[i + 1][0] if i + 1 < len(rows) else t + 2.0
        by_ref = {}
        for ref, w in where[a:b + 1]:
            lo, hi = by_ref.get(ref, (w, w))
            by_ref[ref] = (min(lo, w), max(hi, w))
        timeline.extend({'start': t, 'end': end, 'ref': ref, 'w0': lo, 'w1': hi} for ref, (lo, hi) in by_ref.items())
    return {**captions, 'wordTimeline': timeline}, len(readings), len(rows)


def shifted(captions, seconds):
    """The caption sync with every highlight `seconds` earlier."""
    earlier = lambda row: {**row, 'start': max(0.0, row['start'] - seconds), 'end': max(0.0, row['end'] - seconds)}
    return {**captions, 'wordTimeline': [earlier(r) for r in captions.get('wordTimeline') or []]}


def _load(path):
    import gzip
    opener = gzip.open if str(path).endswith('.gz') else open
    with opener(path, 'rt', encoding='utf-8') as f:
        return json.load(f)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='command', required=True)
    y = sub.add_parser('yt-transcript')
    y.add_argument('--json3', required=True)
    y.add_argument('--out', required=True)
    c = sub.add_parser('compare')
    c.add_argument('--captions', required=True, help='The caption (OCR) alignment.')
    c.add_argument('--voice', required=True, help='A voice alignment of the same video.')
    c.add_argument('--voice-b', help='A second voice alignment, to compare with the first.')
    c.add_argument('--label', default='')
    c.add_argument('--steady', action='store_true',
                   help='Also compare the sync as stage 2 would leave it: steadied, and steadied and lit earlier.')
    c.add_argument('--earlier', type=float, default=1.5, help='With --steady: seconds every highlight is moved earlier.')
    c.add_argument('--out')
    m = sub.add_parser('sample')
    m.add_argument('--captions', required=True)
    m.add_argument('--transcript', required=True, help='yt-transcript output, or a saved transcripts.json.')
    m.add_argument('--count', type=int, default=12)
    q = sub.add_parser('questions')
    q.add_argument('--captions', required=True)
    q.add_argument('--transcript', required=True)
    q.add_argument('--lit', type=int, default=40)
    q.add_argument('--unlit', type=int, default=30)
    q.add_argument('--answers', help='The reader\'s answers ({"Q001": 1234, "Q002": null, "Q003": "unread"}).')
    q.add_argument('--yardstick', help='A voice alignment the reader did not see, to score the answers against.')
    q.add_argument('--out')
    args = p.parse_args()

    if args.command == 'questions':
        words = transcript_words(_load(args.transcript))
        qs = questions(_load(args.captions), words, lit_count=args.lit, unlit_count=args.unlit)
        answers = _load(args.answers) if args.answers else {}
        if not (any(k.startswith('Q') for k in answers) and args.yardstick):
            print_questions(qs, words)
            return
        result = score(qs, answers, words, _load(args.yardstick))
        text = json.dumps(result, ensure_ascii=False, indent=1)
        if args.out:
            with open(args.out, 'w', encoding='utf-8') as f:
                f.write(text)
        print(text)
        return

    if args.command == 'sample':
        for one in samples(_load(args.captions), transcript_words(_load(args.transcript)), count=args.count):
            print(f"{one['lit']:8.1f}s  {one['ref']} word {one['word']}:  {one['daf']}")
            print(f"            heard (| = the second it was lit):  {one['heard']}")
        return

    if args.command == 'yt-transcript':
        words = youtube_words(_load(args.json3))
        if not words:
            sys.exit('No words in the captions file.')
        with open(args.out, 'w', encoding='utf-8') as f:
            json.dump({'words': words, 'seconds': words[-1][2]}, f, ensure_ascii=False)
        print(f'{len(words)} words, {words[0][1]:.1f}s to {words[-1][2]:.1f}s')
        return

    captions = _load(args.captions)
    result = {'label': args.label, 'voice': compare(captions, _load(args.voice))}
    if args.steady:
        steady, before, after = steadied(captions)
        result['changesOfHighlight'] = {'before': before, 'steadied': after}
        result['steadied'] = compare(steady, _load(args.voice))
        result['steadiedAndEarlier'] = compare(shifted(steady, args.earlier), _load(args.voice))
        result['earlierOnly'] = compare(shifted(captions, args.earlier), _load(args.voice))
        for part in ('steadied', 'steadiedAndEarlier', 'earlierOnly'):
            result[part]['lag'].pop('latest', None)
            result[part].pop('neverLit', None)
    if args.voice_b:
        second = _load(args.voice_b)
        result['voiceB'] = compare(captions, second)
        result['agreement'] = agreement(_load(args.voice), second, captions)
    text = json.dumps(result, ensure_ascii=False, indent=1)
    if args.out:
        with open(args.out, 'w', encoding='utf-8') as f:
            f.write(text)
    print(text)


if __name__ == '__main__':
    main()
