"""python -m unittest test_steady_highlight"""
import unittest
from types import SimpleNamespace

from steady_highlight import merge_frames, steady_events, steady_readings

FRAME = 1 / 3


def frames(*runs, start=100.0):
    """runs: (first word, last word, how many frames) in order, or a number of
    seconds with nothing read. One event a frame, as process_video makes them."""
    events, t = [], start
    for run in runs:
        if not isinstance(run, tuple):
            t += run
            continue
        a, b, n = run
        for _ in range(n):
            events.append(SimpleNamespace(t=round(t, 2), start_idx=a, end_idx=b))
            t += FRAME
    return events


def changes(events):
    """The highlight as the published sync has it: (time, first, last) at each
    change."""
    spans = steady_events(events, FRAME)
    out = []
    for ev, span in zip(events, spans):
        if not out or out[-1][1:] != span:
            out.append((ev.t,) + span)
    return out


class Wavering(unittest.TestCase):
    def test_an_edge_word_caught_and_missed_is_one_highlight(self):
        # "והיה מקלח מים" on the screen for twenty seconds, its last word read
        # in some frames and not in others (English Daf 11, 28:22).
        events = frames((19, 20, 4), (19, 21, 8), (19, 20, 1), (19, 21, 5), (19, 20, 4), (19, 21, 11))
        got = changes(events)
        self.assertEqual([(a, b) for _, a, b in got], [(19, 20), (19, 21)])
        self.assertEqual(got[1][0], events[4].t)   # lit when it was first seen, not before

    def test_a_first_word_the_first_frames_missed_is_lit_from_the_start(self):
        # Hebrew Daf 11, 23:16: "ועבדי כהנים היו כו'" read without its first
        # word, then with it, over and over.
        events = frames((1, 3, 4), (0, 3, 1), (1, 3, 1), (0, 3, 1), (1, 3, 2), (0, 3, 1), (1, 3, 8))
        self.assertEqual(changes(events), [(100.0, 0, 3)])

    def test_a_first_word_seen_much_later_is_lit_from_then(self):
        events = frames((19, 21, 30), (18, 21, 6), (19, 21, 3))
        got = changes(events)
        self.assertEqual([(a, b) for _, a, b in got], [(19, 21), (18, 21)])
        self.assertEqual(got[1][0], events[30].t)

    def test_a_word_past_the_end_seen_in_one_frame_only_is_not_lit(self):
        events = frames((0, 3, 6), (0, 4, 1), (0, 3, 12), (4, 4, 6))
        got = changes(events)
        self.assertEqual([(a, b) for _, a, b in got], [(0, 3), (4, 4)])
        self.assertEqual(got[1][0], events[19].t)


class Strays(unittest.TestCase):
    def test_one_frame_read_as_somewhere_else_is_dropped(self):
        # 28:38 of the same shiur: one frame read six words ahead, between two
        # readings of the phrase on the screen. Those words are lit properly
        # seven seconds later.
        events = frames((19, 20, 12), (25, 26, 1), (18, 21, 16), (24, 28, 6))
        self.assertEqual([(a, b) for _, a, b in changes(events)], [(19, 20), (18, 21), (24, 28)])

    def test_a_phrase_lit_for_one_frame_as_he_reads_on_is_kept(self):
        # "במתניתא תנא" was lit for a single frame on the way from one phrase
        # to the next. That is the highlight keeping up, not a stray.
        events = frames((14, 16, 9), (17, 18, 1), (19, 20, 5))
        self.assertEqual([(a, b) for _, a, b in changes(events)], [(14, 16), (17, 18), (19, 20)])

    def test_one_frame_between_two_far_apart_readings_is_kept(self):
        events = frames((0, 3, 6), (40, 42, 1), (80, 83, 6))
        self.assertIn((40, 42), [(a, b) for _, a, b in changes(events)])


class NothingLost(unittest.TestCase):
    def test_a_word_lit_only_by_a_stray_frame_stays_lit(self):
        events = frames((19, 20, 8), (25, 26, 1), (18, 21, 16))
        lit = set()
        for _, a, b in changes(events):
            lit.update(range(a, b + 1))
        self.assertTrue({25, 26} <= lit)

    def test_every_word_the_frames_lit_is_still_lit(self):
        events = frames((0, 3, 2), (2, 6, 1), (0, 3, 1), (5, 9, 1), (4, 8, 3), (9, 9, 1), (4, 8, 2),
                        (12, 14, 1), (10, 14, 4), (30, 31, 1), (10, 13, 5))
        before = set()
        for ev in events:
            before.update(range(ev.start_idx, ev.end_idx + 1))
        after = set()
        for _, a, b in changes(events):
            after.update(range(a, b + 1))
        self.assertEqual(before, after)


class Holds(unittest.TestCase):
    def test_reading_on_is_not_held_back(self):
        # Each phrase starts where the last one ended: three highlights.
        events = frames((0, 3, 6), (3, 7, 6), (7, 12, 6))
        self.assertEqual([(a, b) for _, a, b in changes(events)], [(0, 3), (3, 7), (7, 12)])

    def test_a_highlight_that_grows_word_by_word_grows(self):
        events = frames((14, 14, 3), (14, 16, 5))
        got = changes(events)
        self.assertEqual([(a, b) for _, a, b in got], [(14, 14), (14, 16)])
        self.assertEqual(got[1][0], events[3].t)

    def test_the_captions_going_off_the_screen_ends_a_hold(self):
        events = frames((0, 3, 6), 20.0, (1, 4, 6))
        self.assertEqual([(a, b) for _, a, b in changes(events)], [(0, 3), (1, 4)])

    def test_every_frame_keeps_its_time(self):
        events = frames((19, 20, 4), (19, 21, 8), (19, 20, 1), (19, 21, 5))
        self.assertEqual(len(steady_events(events, FRAME)), len(events))

    def test_nothing_read_is_nothing(self):
        self.assertEqual(steady_events([], FRAME), [])
        self.assertEqual(steady_readings(merge_frames([], FRAME)), [])


class InTheCaptionSync(unittest.TestCase):
    """build_outputs with steady_frame_seconds: the highlight a viewer watches
    is steadied, and nothing else in the sync moves."""

    def build(self, **more):
        import contextlib
        import io
        import caption_ocr_align as engine
        canon, segments = [], []
        for s in range(2):
            ref = f"Test 2a:{s + 1}"
            segments.append({"ref": ref, "he": " ".join(f"w{s}_{j}" for j in range(30))})
            canon.extend(engine.CanonWord(ref, s, j, f"w{s}_{j}", f"w{s}{j}") for j in range(30))
        made = frames((19, 20, 4), (19, 21, 8), (19, 20, 1), (19, 21, 5), (19, 20, 4), (19, 21, 11),
                      (22, 26, 6), (40, 41, 1), (22, 26, 4), (27, 33, 9), (38, 42, 6))
        events = [engine.WordEvent(ev.t, ev.start_idx, ev.end_idx, 90.0, f"seen{i}") for i, ev in enumerate(made)]
        with contextlib.redirect_stdout(io.StringIO()):
            return engine.build_outputs(canon, segments, events, 200.0, "shiur.mp4", ["Test 2a"], **more)

    def test_only_the_word_timeline_changes(self):
        plain, plain_map = self.build()
        steady, steady_map = self.build(steady_frame_seconds=FRAME)
        self.assertEqual(plain["segments"], steady["segments"])
        self.assertEqual(plain_map, steady_map)
        self.assertLess(len(steady["wordTimeline"]), len(plain["wordTimeline"]))

    def test_the_highlight_is_steady_and_spans_two_segments_as_before(self):
        steady, _ = self.build(steady_frame_seconds=FRAME)
        rows = [(r["ref"], r["w0"], r["w1"]) for r in steady["wordTimeline"]]
        self.assertEqual(rows, [("Test 2a:1", 19, 20), ("Test 2a:1", 19, 21), ("Test 2a:1", 22, 26),
                                ("Test 2a:1", 27, 29), ("Test 2a:2", 0, 3), ("Test 2a:2", 8, 12)])
        times = [r["start"] for r in steady["wordTimeline"]]
        self.assertEqual(times, sorted(times))
        self.assertTrue(all(r["end"] >= r["start"] for r in steady["wordTimeline"]))

    def test_every_word_lit_before_is_lit_after(self):
        def lit(alignment):
            return {(r["ref"], w) for r in alignment["wordTimeline"] for w in range(r["w0"], r["w1"] + 1)}
        plain, _ = self.build()
        steady, _ = self.build(steady_frame_seconds=FRAME)
        self.assertEqual(lit(plain), lit(steady))


class Earlier(unittest.TestCase):
    def test_everything_moves_by_the_same_amount_and_stays_in_order(self):
        import caption_ocr_align as engine
        events = [engine.WordEvent(t, 3, 5, 90.0, "seen") for t in (0.33, 1.0, 1.67, 20.0)]
        moved = engine.earlier(events, 1.5)
        self.assertEqual([ev.t for ev in moved], [0.0, 0.0, 0.17, 18.5])
        self.assertEqual([(ev.start_idx, ev.end_idx, ev.ocr_text) for ev in moved], [(3, 5, "seen")] * 4)
        self.assertEqual([ev.t for ev in events], [0.33, 1.0, 1.67, 20.0])   # the frames as read are untouched

    def test_no_delay_changes_nothing(self):
        import caption_ocr_align as engine
        events = [engine.WordEvent(2.0, 3, 5, 90.0, "seen")]
        self.assertEqual(engine.earlier(events, 0), events)


if __name__ == '__main__':
    unittest.main()
