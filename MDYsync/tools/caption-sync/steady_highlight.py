"""Steady a caption sync's highlight.

MDY's captions show a line of the daf with the phrase being read highlighted.
caption_ocr_align.py reads that about three times a second, and each reading
says which words of the daf are lit. While one highlight sits on the screen the
readings waver: a word at either edge is caught in one frame and missed in the
next, and now and then a single frame is read as some other place altogether.
In the published sync every such change is a change of the highlight, so the
edge of the phrase flickers and the highlight jumps away and back.

steady_readings() takes the readings in time order and gives back fewer of
them, with three rules:

  1. A reading seen in one frame only, between two readings that overlap each
     other, is taken for the one before it -- unless it is a step on the way
     from the one to the other.
  2. Readings of one highlight are gathered into a "hold": each starts within a
     word of where the hold started, overlaps what the hold has shown, and ends
     no more than two words past it. Within a hold a word, once lit, stays lit
     until the hold ends. A word past the end of the phrase is lit from the
     moment it has been seen for CONFIRM_SECONDS (a highlight grows forward as
     he reads). A word before its start, seen that long in the hold's first
     BACKDATE_SECONDS, is lit from the start of the hold (the first frames
     missed it).
  3. No word is lost. A word the plain readings lit and the steadied ones would
     not is given back the plain reading that lit it.

Nothing here looks at a picture or a daf: a reading is (time, first word, last
word), the words counted through the whole shiur as caption_ocr_align counts
them.
"""
import bisect
from dataclasses import dataclass

# How long a word at the end of a hold has to have been seen before the
# highlight grows to take it in: two frames at the usual three a second.
CONFIRM_SECONDS = 0.6
# A word before the start of a hold, seen for that long within this many
# seconds of the hold's start, is lit from the start; later than that, from the
# moment it was seen for long enough.
BACKDATE_SECONDS = 3.0
# A hold's readings start within this many words of its first one...
START_SLACK_WORDS = 1
# ...and end no more than this many words past what the hold has shown.
END_SLACK_WORDS = 2
# Two frames further apart than this are not neighbours: the captions were off
# the screen in between, and what was read before says nothing about after.
NEIGHBOUR_SECONDS = 1.5


@dataclass
class Reading:
    t: float          # when it was first seen
    a: int            # first word lit
    b: int            # last word lit
    seen: float = 0.0  # how long it was seen for (to the next frame)
    frames: int = 1   # how many frames in a row read exactly this
    source: object = None  # the first event it came from


def _overlap(x, y):
    return min(x.b, y.b) - max(x.a, y.a) + 1


def merge_frames(events, frame_seconds):
    """Frames in a row that read the same span, as one Reading each."""
    readings = []
    for ev in events:
        last = readings[-1] if readings else None
        if last and (last.a, last.b) == (ev.start_idx, ev.end_idx) \
                and ev.t - (last.t + last.seen) <= NEIGHBOUR_SECONDS:
            last.seen = ev.t - last.t + frame_seconds
            last.frames += 1
            continue
        if last:
            last.seen = min(last.seen, max(frame_seconds, ev.t - last.t))
        readings.append(Reading(ev.t, ev.start_idx, ev.end_idx, frame_seconds, 1, ev))
    return readings


def _remerge(readings):
    out = []
    for r in readings:
        last = out[-1] if out else None
        if last and (last.a, last.b) == (r.a, r.b) \
                and r.t - (last.t + last.seen) <= NEIGHBOUR_SECONDS:
            last.seen = r.t + r.seen - last.t
            last.frames += r.frames
        else:
            out.append(Reading(r.t, r.a, r.b, r.seen, r.frames, r.source))
    return out


def _same_highlight(r, anchor, lo, hi):
    """Is reading r another reading of the highlight that started at word
    `anchor` and has shown words lo..hi?"""
    return abs(r.a - anchor) <= START_SLACK_WORDS \
        and min(r.b, hi) - max(r.a, lo) + 1 >= 1 \
        and r.b <= hi + END_SLACK_WORDS


def drop_strays(readings, keep=frozenset()):
    """Rule 1. keep: indexes (into readings) that must be left as they are."""
    out = [Reading(r.t, r.a, r.b, r.seen, r.frames, r.source) for r in readings]
    for i in range(1, len(out) - 1):
        before, r, after = out[i - 1], out[i], out[i + 1]
        if r.frames != 1 or i in keep:
            continue
        if r.t - (before.t + before.seen) > NEIGHBOUR_SECONDS \
                or after.t - (r.t + r.seen) > NEIGHBOUR_SECONDS:
            continue
        if _overlap(before, after) < 1:
            continue
        if _same_highlight(r, before.a, before.a, before.b):
            continue    # an edge caught or missed: rule 2 weighs it
        on_the_way = before.a <= r.a <= after.a and before.b <= r.b <= after.b
        if on_the_way:
            continue
        r.a, r.b = before.a, before.b
    return out


def _holds(readings, sure_words=frozenset()):
    """Rule 2: the readings as [time, first word, last word, source] changes.
    sure_words: words lit the moment they are seen (rule 3)."""
    out = []
    hold = None

    def start(r):
        out.append([r.t, r.a, r.b, r.source])
        return {"anchor": r.a, "lo": r.a, "hi": r.b, "first": len(out) - 1,
                "seen": {}, "began": r.t, "end": r.t + r.seen}

    for r in readings:
        joins = hold is not None \
            and r.t - hold["end"] <= NEIGHBOUR_SECONDS \
            and _same_highlight(r, hold["anchor"], hold["lo"], hold["hi"])
        if not joins:
            hold = start(r)
            continue
        hold["end"] = r.t + r.seen
        lo, hi = hold["lo"], hold["hi"]
        for w in range(r.a, r.b + 1):
            if not lo <= w <= hi:
                hold["seen"][w] = hold["seen"].get(w, 0.0) + r.seen
        sure = [w for w, s in hold["seen"].items() if s >= CONFIRM_SECONDS or w in sure_words]
        new_lo = min([lo] + [w for w in sure if w < lo])
        new_hi = max([hi] + [w for w in sure if w > hi])
        if new_lo < lo and r.t - hold["began"] <= BACKDATE_SECONDS:
            # Missed by the first frames, not read later: lit from the start.
            for row in out[hold["first"]:]:
                row[1] = min(row[1], new_lo)
            hold["lo"] = lo = new_lo
        if new_lo < lo or new_hi > hi:
            out.append([r.t, new_lo, new_hi, r.source])
            hold["lo"], hold["hi"] = new_lo, new_hi
    return out


def steady_readings(readings):
    """Rules 1 to 3. readings: Reading rows in time order (see merge_frames).
    Returns [time, first word, last word, source] rows in time order, each a
    change of the highlight."""
    lit = set()
    for r in readings:
        lit.update(range(r.a, r.b + 1))
    keep, sure_words = set(), set()
    rows = []
    for _ in range(4):
        rows = _holds(_remerge(drop_strays(readings, keep)), sure_words)
        shown = set()
        for _t, a, b, _s in rows:
            shown.update(range(a, b + 1))
        lost = lit - shown
        if not lost:
            break
        # Rule 3: the frames that lit a lost word count in full.
        sure_words |= lost
        keep |= {i for i, r in enumerate(readings) if any(r.a <= w <= r.b for w in lost)}
    return rows


def steady_events(events, frame_seconds):
    """The spans of caption_ocr_align.process_video's events, steadied: one
    (first word, last word) for each event, in the same order. Every frame
    keeps its own time, so how long a highlight really stayed on the screen
    (which build_outputs reads pauses from) is unchanged."""
    if not events:
        return []
    rows = steady_readings(merge_frames(events, frame_seconds))
    times = [row[0] for row in rows]
    spans = []
    for ev in events:
        i = max(0, bisect.bisect_right(times, ev.t) - 1)
        spans.append((rows[i][1], rows[i][2]))
    return spans
