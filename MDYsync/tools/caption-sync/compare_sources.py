"""TEMPORARY: one shiur read twice, from MDY's file and from YouTube's.
compare_sources.py mdy.mp4 mdy-out yt.mp4 yt-out"""
import json, statistics, sys
import cv2
import numpy as np

mdy_video, mdy_out, yt_video, yt_out = sys.argv[1:5]
A, Y = (json.load(open(f'{d}/alignment.json', encoding='utf-8')) for d in (mdy_out, yt_out))
print(f"- Length: MDY {A['duration']} s, YouTube {Y['duration']} s")


def frames(path, start, count):
    cap = cv2.VideoCapture(path); cap.set(cv2.CAP_PROP_POS_FRAMES, start); got = []
    for _ in range(count):
        ok, f = cap.read()
        if not ok: break
        got.append(cv2.resize(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY), (320, 180)).astype(np.float32))
    return got


cap = cv2.VideoCapture(mdy_video); fps, total = cap.get(5), int(cap.get(7))
shifts, diffs = [], []
for i in range(1, 41):
    at = int(total * i / 42); base = frames(mdy_video, at, 1); near = frames(yt_video, at - 15, 31)
    if not base or len(near) < 31: continue
    d = [float(np.abs(base[0] - f).mean()) for f in near]
    if max(d) - min(d) < 0.3: continue      # a still picture says nothing about timing
    shifts.append(d.index(min(d)) - 15); diffs.append(min(d))
print(f"- Picture: {len(shifts)} moments with movement; best match is off by (frames: count) "
      f"{ {s: shifts.count(s) for s in sorted(set(shifts))} }, brightness difference there "
      f"{statistics.median(diffs):.2f} of 255" if shifts else '- Picture: no moment with movement')

words = {}
for x in (A, Y):
    for s in x['segments']: words[s['ref']] = max(words.get(s['ref'], 0), s['w1'] + 1)
order, n = {}, 0
for ref in sorted(words, key=lambda r: (r.split(':')[0], int(r.split(':')[1]))):
    order[ref] = n; n += words[ref]
end = int(min(A['duration'], Y['duration'])) - 5
span = range(60, end)


def lit(x):
    by = [set() for _ in range(end + 1)]
    for r in x['wordTimeline']:
        for t in range(max(0, int(np.ceil(r['start']))), min(end, int(np.ceil(r['end'])) - 1) + 1):
            by[t] |= {order[r['ref']] + w for w in range(r['w0'], r['w1'] + 1)}
    return by


def track(by):
    p = [statistics.mean(by[t]) if by[t] else None for t in span]
    base = []
    for i in range(len(p)):
        w = [v for v in p[max(0, i - 90):i + 91] if v is not None]
        base.append(statistics.median(w) if w else None)
    return p, base


a, y = lit(A), lit(Y)
(pa, ba), (py, by_) = track(a), track(y)
for name, x, p, b in (('MDY', A, pa, ba), ('YouTube', Y, py, by_)):
    on = [(v, m) for v, m in zip(p, b) if v is not None]
    real = sum(1 for s in x['segments'] if not s.get('estimated'))
    every = set().union(*(a if x is A else y))
    print(f"- {name}: highlight on {100 * len(on) / len(p):.0f}% of the time, far from its place (over 40 words) "
          f"{100 * sum(abs(v - m) > 40 for v, m in on) / max(1, len(on)):.1f}%, phrases read {real} of {len(x['segments'])}, "
          f"words ever lit {len(every)} of {n}")
print(f"- Same moment: some of the same words {100 * sum(bool(a[t] & y[t]) or (not a[t] and not y[t]) for t in span) / len(span):.0f}%")
g = [abs(p - q) for p, q, m, k in zip(pa, py, ba, by_) if None not in (p, q) and abs(p - m) <= 40 and abs(q - k) <= 40]
print(f"- When neither strayed: within 5 words {100 * sum(v <= 5 for v in g) / max(1, len(g)):.0f}%, within 10 {100 * sum(v <= 10 for v in g) / max(1, len(g)):.0f}%")
best = max(range(-10, 11), key=lambda s: sum(len(a[t + s] & y[t]) / max(1, len(a[t + s] | y[t])) for t in range(70, end - 15)))
print(f"- The two highlights agree best when moved by {best} s")
