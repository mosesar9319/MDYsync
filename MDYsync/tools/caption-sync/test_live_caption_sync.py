#!/usr/bin/env python3
"""Tests for live_caption_sync.py, the reader that follows a shiur's
captions while it streams.

The one that matters most is the first: the live reader repeats the few
lines of process_video() (caption_ocr_align.py) that decide where a frame's
highlighted words are on the daf, because that function wants a finished
file. Two copies of a rule drift. So the same made-up shiurim are put
through both, frame by frame, and every word has to land in the same place
at the same moment.

Nothing here needs Tesseract, a video file or the network: the frame steps
are swapped for scripted ones, which leaves exactly the shared rule under
test. `python3 test_live_caption_sync.py`.
"""
import json
import random
import unittest
from types import SimpleNamespace
from unittest import mock

import numpy as np

import caption_ocr_align as engine
import live_caption_sync as live


def make_canon(n_segments=6, words_per_segment=40):
    canon, segments = [], []
    for s in range(n_segments):
        ref = f"Test 2a:{s + 1}"
        segments.append({"ref": ref, "he": " ".join(f"w{s}_{j}" for j in range(words_per_segment))})
        for j in range(words_per_segment):
            canon.append(engine.CanonWord(ref, s, j, f"w{s}_{j}", f"w{s}{j}"))
    return canon, segments


def make_script(seed, n_frames=240, n_words=240):
    """One made-up shiur: what each sampled frame shows. The reading moves
    forward a little at a time, now and then really jumps (and stays), now
    and then a single frame matches somewhere it is not (a decoy), and
    there are stretches with no strip, no text, no highlight, or text the
    matcher cannot place nearby."""
    rng = random.Random(seed)
    script = []
    place = rng.randrange(0, 40)
    lost = 0
    for _ in range(n_frames):
        frame = {"visible": rng.random() > 0.06, "sig": rng.randrange(0, 5),
                 "words": rng.random() > 0.05, "highlight": rng.random() > 0.08,
                 "local": None, "global": None}
        roll = rng.random()
        if lost:
            lost -= 1                                  # a run the matcher cannot place nearby
        elif roll < 0.55:
            place = min(n_words - 4, max(0, place + rng.choice([0, 0, 0, 1, 1, 2, 3, -1, -2])))
            frame["local"] = (place, min(n_words - 1, place + rng.randrange(0, 4)), rng.uniform(60, 100))
        elif roll < 0.63:
            place = rng.randrange(0, n_words - 4)      # a real jump: later frames agree with it
            frame["local"] = (place, place + 2, rng.uniform(60, 100))
        elif roll < 0.73:
            decoy = rng.randrange(0, n_words - 4)      # a one-off: the next frame is back
            frame["local"] = (decoy, decoy + 1, rng.uniform(60, 100))
        elif roll < 0.80:
            lost = rng.randrange(1, 30)
        else:
            frame["local"] = (place, min(n_words - 1, place + 2), rng.uniform(60, 100))
        if rng.random() < 0.6:
            where = rng.randrange(0, n_words - 4)
            frame["global"] = (where, where + 3, rng.uniform(72, 100))
        script.append(frame)
    return script


class ScriptedEngine:
    """caption_ocr_align's frame steps, answering from a script. A frame is
    a tiny array whose first cell is its number in the script."""

    def __init__(self, script):
        self.script = script

    def entry(self, box):
        return self.script[int(box[0, 0, 0])]

    def box_is_visible(self, box):
        return self.entry(box)["visible"]

    def text_signature(self, box):
        return self.entry(box)["sig"]

    def ocr_caption(self, box):
        number = int(box[0, 0, 0])
        return [SimpleNamespace(text=f"read{number}", frame=number)] if self.entry(box)["words"] else []

    def highlighted_words(self, box, words):
        number = int(box[0, 0, 0])
        # Long enough to be looked for in the whole text: the reader's way back
        # to highlights shorter than that needs the finished file, and is the
        # one thing it does that the stream's does not (test_stray_letters.py).
        return [SimpleNamespace(text=f"heard{number}", norm="אבגדהוזחטיכל", frame=number)] if self.entry(box)["highlight"] else []

    def match_phrase(self, canon, highlighted, cursor, global_search=False):
        return self.script[highlighted[0].frame]["global" if global_search else "local"]


class FakeCapture:
    """cv2.VideoCapture over the scripted frames."""

    def __init__(self, frames, fps):
        self.frames, self.fps, self.at = frames, fps, -1

    def get(self, prop):
        import cv2
        return self.fps if prop == cv2.CAP_PROP_FPS else len(self.frames)

    def grab(self):
        self.at += 1
        return self.at < len(self.frames)

    def retrieve(self):
        return True, self.frames[self.at]

    def release(self):
        pass


def frames_for(script):
    frames = []
    for number in range(len(script)):
        frame = np.zeros((4, 4, 3), dtype=np.int32)
        frame[:, :, 0] = number
        frames.append(frame)
    return frames


class SameAsTheCaptionJob(unittest.TestCase):
    FPS = 3.0
    CROP = (0, 0, 4, 4)

    def run_both(self, seed):
        script = make_script(seed)
        frames = frames_for(script)
        canon, segments = make_canon()
        scripted = ScriptedEngine(script)

        with mock.patch.object(engine, "load_canonical", return_value=(canon, segments)), \
                mock.patch.object(engine.cv2, "VideoCapture", return_value=FakeCapture(frames, self.FPS)), \
                mock.patch.object(engine, "box_is_visible", scripted.box_is_visible), \
                mock.patch.object(engine, "text_signature", scripted.text_signature), \
                mock.patch.object(engine, "ocr_caption", scripted.ocr_caption), \
                mock.patch.object(engine, "highlighted_words", scripted.highlighted_words), \
                mock.patch.object(engine, "match_phrase", scripted.match_phrase), \
                mock.patch("builtins.print"), mock.patch.object(engine.os, "makedirs"):
            _canon, _segments, events, _duration = engine.process_video(
                "a-finished-file.mp4", ["Test 2a"], crop=self.CROP, sample_fps=self.FPS)
            from_file = [(e.t, e.start_idx, e.end_idx, e.score, e.ocr_text) for e in events]

            tracker = live.CaptionTracker(engine, canon, self.CROP)
            from_stream = []
            for number, frame in enumerate(frames):
                from_stream.extend(tracker.feed(frame, number / self.FPS))
        return from_file, from_stream

    def test_every_word_lands_in_the_same_place_at_the_same_moment(self):
        total = 0
        for seed in range(150):
            from_file, from_stream = self.run_both(seed)
            self.assertEqual(from_file, from_stream, f"made-up shiur {seed}")
            total += len(from_file)
        # The made-up shiurim really do exercise the rule: thousands of
        # placed words, not a handful.
        self.assertGreater(total, 5000)

    def test_the_made_up_shiurim_reach_every_branch(self):
        counts = {"held": 0, "lookedOverWholeDaf": 0, "boxHidden": 0, "noWords": 0, "noHighlight": 0}
        confirmed = 0
        for seed in range(150):
            script = make_script(seed)
            canon, _segments = make_canon()
            scripted = ScriptedEngine(script)
            scripted._classify_jump = engine._classify_jump
            scripted.RELOCALIZE_AFTER = engine.RELOCALIZE_AFTER
            tracker = live.CaptionTracker(scripted, canon, self.CROP)
            for number, frame in enumerate(frames_for(script)):
                confirmed += len(tracker.feed(frame, number / self.FPS)) == 2
            for key in counts:
                counts[key] += tracker.counts[key]
        for key, value in counts.items():
            self.assertGreater(value, 20, key)
        self.assertGreater(confirmed, 20, "a far jump that the next frame confirmed")


def picture(strip=None, slide=None, size=(720, 1280)):
    """A dark frame with, optionally, a white caption strip and a bright
    slide above it: (x, y, w, h) each."""
    frame = np.zeros((size[0], size[1], 3), dtype=np.uint8)
    for box in (strip, slide):
        if box:
            x, y, w, h = box
            frame[y:y + h, x:x + w] = 255
    return frame


class FindingTheCaptionStrip(unittest.TestCase):
    """With the caption engine's real detector (auto_detect_box)."""

    CAPTIONS = (271, 601, 810, 112)       # where a Mercaz live stream shows them
    SEFER = (499, 620, 449, 76)           # the open sefer on the desk, as low and as flat
    USUAL = (264, 594, 823, 122)          # what is read until a strip has been seen

    def finder(self):
        return live.StripFinder(engine)

    def close(self, box, expected):
        self.assertTrue(all(abs(a - b) <= 3 for a, b in zip(box, expected)), f"{box} is not {expected}")

    def test_the_usual_place_is_read_until_a_strip_is_found(self):
        self.assertEqual(self.finder().box_for(picture()), self.USUAL)
        self.assertEqual(live.usual_strip(picture(size=(360, 640))), (132, 297, 411, 61))

    def test_the_usual_place_holds_the_strips_that_were_measured(self):
        x, y, w, h = self.USUAL
        for sx, sy, sw, sh in (self.CAPTIONS, (268, 596, 816, 118)):
            self.assertTrue(x <= sx and y <= sy and sx + sw <= x + w and sy + sh <= y + h)

    def test_a_strip_seen_a_few_times_running_is_believed(self):
        finder = self.finder()
        with mock.patch("builtins.print"):
            boxes = [finder.box_for(picture(strip=self.CAPTIONS)) for _ in range(3)]
        self.assertEqual(boxes[:2], [self.USUAL, self.USUAL])
        self.close(boxes[2], self.CAPTIONS)

    def test_the_open_sefer_on_the_desk_is_not_the_strip(self):
        # 24 December 2026: the reader sat on the sefer while the first lines
        # of the Gemara were read.
        finder = self.finder()
        with mock.patch("builtins.print"):
            for _ in range(30):
                self.assertEqual(finder.box_for(picture(strip=self.SEFER)), self.USUAL)
            for _ in range(3):
                finder.box_for(picture(strip=self.CAPTIONS))
            for _ in range(30):
                box = finder.box_for(picture(strip=self.SEFER))
            for _ in range(30):
                box = finder.box_for(picture(slide=(72, 506, 644, 78)))  # a slide of the same shiur
        self.close(box, self.CAPTIONS)
        self.assertEqual(finder.changes, 1)

    def test_a_strip_that_moves_is_followed(self):
        finder = self.finder()
        moved = (200, 580, 900, 112)
        with mock.patch("builtins.print"):
            for strip in (self.CAPTIONS, moved):
                for _ in range(3):
                    box = finder.box_for(picture(strip=strip))
        self.close(box, moved)
        self.assertEqual(finder.changes, 2)

    def test_a_bright_slide_running_into_the_captions_changes_nothing(self):
        finder = self.finder()
        with mock.patch("builtins.print"):
            for _ in range(3):
                finder.box_for(picture(strip=self.CAPTIONS))
            # One big bright box from the slide down through the captions.
            box = finder.box_for(picture(strip=self.CAPTIONS, slide=(84, 440, 1000, 180)))
            self.close(box, self.CAPTIONS)
            # A bright patch that is flat but high up is not the strip either.
            for _ in range(10):
                box = finder.box_for(picture(slide=(0, 432, 863, 100)))
        self.close(box, self.CAPTIONS)
        self.assertEqual(finder.changes, 1)

    def test_one_odd_frame_is_not_enough(self):
        finder = self.finder()
        with mock.patch("builtins.print"):
            for _ in range(3):
                finder.box_for(picture(strip=self.CAPTIONS))
            finder.box_for(picture(strip=(76, 597, 1007, 116)))
            box = finder.box_for(picture(strip=self.CAPTIONS))
        self.close(box, self.CAPTIONS)

    def test_the_tracker_finds_the_strip_when_no_box_is_given(self):
        # The real detector, and a frame step that stops there (nothing visible).
        stub = SimpleNamespace(auto_detect_box=engine.auto_detect_box, box_is_visible=lambda box: False)
        tracker = live.CaptionTracker(stub, [], None)
        with mock.patch("builtins.print"):
            for _ in range(2):
                tracker.feed(picture(), 0.0)
            self.assertEqual(tracker.crop, self.USUAL)
            for _ in range(3):
                tracker.feed(picture(strip=self.CAPTIONS), 0.0)
        self.close(tracker.crop, self.CAPTIONS)
        # Two empty frames and the two sightings before the strip was believed.
        self.assertEqual(tracker.counts["stripNotSeenYet"], 4)
        self.assertEqual(tracker.counts["boxHidden"], 5)


class Playlist(unittest.TestCase):
    TEXT = "\n".join([
        "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:5", "#EXT-X-MEDIA-SEQUENCE:321",
        "#EXT-X-PROGRAM-DATE-TIME:2026-11-28T19:58:38.011+00:00",
        "#EXTINF:5.0,", "https://example.invalid/videoplayback/id/x/sq/321/file/seg.ts",
        "#EXTINF:5.0,", "https://example.invalid/videoplayback/id/x/sq/322/file/seg.ts",
        "#EXT-X-PROGRAM-DATE-TIME:2026-11-28T19:58:48.011+00:00",
        "#EXTINF:5.0,", "https://example.invalid/videoplayback/id/x/sq/323/file/seg.ts",
    ])

    def test_pieces_carry_their_number_and_the_time_youtube_took_them_in(self):
        playlist = live.parse_playlist(self.TEXT)
        self.assertFalse(playlist["ended"])
        self.assertEqual([p["sq"] for p in playlist["pieces"]], [321, 322, 323])
        first = playlist["pieces"][0]["pdt"]
        self.assertAlmostEqual(first, 1795895918.011, places=3)
        # The second piece has no time of its own: it follows the first.
        self.assertAlmostEqual(playlist["pieces"][1]["pdt"], first + 5.0, places=3)
        self.assertAlmostEqual(playlist["pieces"][2]["pdt"], first + 10.0, places=3)

    def test_the_end_of_the_stream_is_seen(self):
        self.assertTrue(live.parse_playlist(self.TEXT + "\n#EXT-X-ENDLIST\n")["ended"])

    def test_the_format_read_is_h264_at_720_lines(self):
        info = {"formats": [
            {"format_id": "91", "protocol": "m3u8_native", "vcodec": "avc1.42c00b", "height": 144},
            {"format_id": "95", "protocol": "m3u8_native", "vcodec": "avc1.64001f", "height": 720},
            {"format_id": "96", "protocol": "m3u8_native", "vcodec": "avc1.640028", "height": 1080},
            {"format_id": "233", "protocol": "m3u8_native", "vcodec": "none", "height": None},
            {"format_id": "136", "protocol": "https", "vcodec": "avc1.64001f", "height": 720},
        ]}
        self.assertEqual(live.pick_format(info)["format_id"], "95")
        self.assertIsNone(live.pick_format({"formats": [info["formats"][4]]}))


class WhatTheSiteIsSent(unittest.TestCase):
    def setUp(self):
        self.canon, _segments = make_canon(n_segments=3, words_per_segment=10)

    def test_a_row_each_time_the_place_changes(self):
        log = live.PositionLog(self.canon)
        self.assertTrue(log.add(100.0, 2, 4))
        self.assertFalse(log.add(100.33, 2, 4))      # the same place again
        self.assertTrue(log.add(104.0, 5, 7))
        self.assertEqual(log.rows, [[100.0, "Test 2a:1", 2, 4], [104.0, "Test 2a:1", 5, 7]])

    def test_a_place_over_two_segments_is_two_rows_at_one_time(self):
        log = live.PositionLog(self.canon)
        log.add(50.0, 8, 12)
        self.assertEqual(log.rows, [[50.0, "Test 2a:1", 8, 9], [50.0, "Test 2a:2", 0, 2]])

    def test_a_flicker_down_to_part_of_the_phrase_is_not_sent(self):
        log = live.PositionLog(self.canon)
        log.add(10.0, 2, 8)
        self.assertFalse(log.add(11.0, 7, 8))        # one line of the highlight missed
        self.assertFalse(log.add(11.33, 2, 8))       # and back
        self.assertEqual(len(log.rows), 1)

    def test_a_lasting_move_to_part_of_the_phrase_is_sent_from_when_it_began(self):
        log = live.PositionLog(self.canon)
        log.add(10.0, 2, 8)
        self.assertFalse(log.add(11.0, 7, 8))
        self.assertFalse(log.add(12.0, 7, 8))
        self.assertTrue(log.add(13.1, 7, 8))
        self.assertEqual(log.rows[-1], [11.0, "Test 2a:1", 7, 8])

    def test_a_highlight_that_stays_away_is_taken_off(self):
        log = live.PositionLog(self.canon)
        log.add(10.0, 2, 4)
        self.assertFalse(log.tick(15.0))
        self.assertTrue(log.tick(18.0))
        self.assertEqual(log.rows[-1], [11.0])
        self.assertFalse(log.tick(30.0))             # taken off once
        self.assertTrue(log.add(40.0, 2, 4))         # and put back when it returns
        self.assertEqual(log.rows[-1], [40.0, "Test 2a:1", 2, 4])

    def test_times_never_run_backwards(self):
        log = live.PositionLog(self.canon)
        log.add(10.0, 2, 4)
        log.add(9.5, 12, 14)
        self.assertEqual([row[0] for row in log.rows], [10.0, 10.0])

    def test_the_document(self):
        log = live.PositionLog(self.canon)
        log.add(100.0, 2, 4)
        document = live.build_document("ugJu_QRAhss", ["Test.2a"], log, status="reading", started_at=1795895900,
                                       read_from=99.5, read_to=104.9, stream_zero=1795894315.89, now=1795895950)
        self.assertEqual(document, {
            "schema": "dafsync-live-positions-v1", "videoId": "ugJu_QRAhss", "refs": ["Test 2a"],
            "status": "reading", "startedAt": "2026-11-28T19:58:20Z", "updatedAt": "2026-11-28T19:59:10Z",
            "readFrom": 99.5, "readTo": 104.9, "streamZero": 1795894315.89,
            "positions": [[100.0, "Test 2a:1", 2, 4]],
        })


class FakeResponse:
    def __init__(self, status=200, payload=None, text=""):
        self.status_code, self.payload, self.text = status, payload, text

    def json(self):
        return self.payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class FakeSession:
    def __init__(self, post_status=200):
        self.gets, self.posts, self.post_status = [], [], post_status

    def get(self, url, **kwargs):
        self.gets.append((url, kwargs))
        return FakeResponse(payload={"value": f"token-{len(self.gets)}"})

    def post(self, url, **kwargs):
        self.posts.append((url, kwargs))
        return FakeResponse(self.post_status, text="no")


ENV = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://github.invalid/token?x=1",
       "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "run-token"}


class Sending(unittest.TestCase):
    def test_only_the_site_or_a_numbered_preview(self):
        for site in ("https://dafsync.com", "https://deploy-preview-262--dafsync.netlify.app"):
            live.Publisher(site, FakeSession(), env=ENV)
        for site in ("http://dafsync.com", "https://dafsync.com.example.org", "https://example.org",
                     "https://some-branch--dafsync.netlify.app", "https://deploy-preview-1--other.netlify.app",
                     "https://dafsync.com/"):
            with self.assertRaises(ValueError, msg=site):
                live.Publisher(site, FakeSession(), env=ENV)

    def test_the_token_is_asked_for_this_site_only_and_sent_as_a_bearer(self):
        session = FakeSession()
        publisher = live.Publisher("https://deploy-preview-262--dafsync.netlify.app", session, env=ENV)
        self.assertTrue(publisher.send({"positions": []}))
        url, kwargs = session.gets[0]
        self.assertEqual(url, ENV["ACTIONS_ID_TOKEN_REQUEST_URL"])
        self.assertEqual(kwargs["params"], {"audience": "https://deploy-preview-262--dafsync.netlify.app/api/live-positions"})
        self.assertEqual(kwargs["headers"], {"Authorization": "bearer run-token"})
        url, kwargs = session.posts[0]
        self.assertEqual(url, "https://deploy-preview-262--dafsync.netlify.app/api/live-positions")
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer token-1")
        self.assertEqual(json.loads(kwargs["data"]), {"positions": []})

    def test_the_token_is_kept_for_three_minutes(self):
        now = [1000.0]
        session = FakeSession()
        publisher = live.Publisher("https://dafsync.com", session, env=ENV, clock=lambda: now[0])
        publisher.send({})
        now[0] += 100
        publisher.send({})
        self.assertEqual(len(session.gets), 1)
        now[0] += 100
        publisher.send({})
        self.assertEqual(len(session.gets), 2)

    def test_a_refusal_is_not_fatal_and_is_counted(self):
        session = FakeSession(post_status=503)
        publisher = live.Publisher("https://dafsync.com", session, env=ENV)
        with mock.patch("builtins.print"):
            self.assertFalse(publisher.send({}))
        self.assertEqual((publisher.sent, publisher.failed), (0, 1))

    def test_no_site_is_a_dry_run(self):
        session = FakeSession()
        self.assertFalse(live.Publisher("", session, env=ENV).send({}))
        self.assertEqual(session.posts, [])


class OnePieceAtATime(unittest.TestCase):
    """LiveRun stamps each place with the stream's own seconds."""

    def make_run(self, script, starts, publisher=None):
        canon, _segments = make_canon()
        scripted = ScriptedEngine(script)
        scripted._classify_jump = engine._classify_jump
        scripted.RELOCALIZE_AFTER = engine.RELOCALIZE_AFTER
        tracker = live.CaptionTracker(scripted, canon, (0, 0, 4, 4))
        frames = frames_for(script)
        handed = iter(range(0, len(frames), 3))

        def frames_of(_path, _fps):
            first = next(handed)
            return 3.0, [(i / 3.0, frames[first + i]) for i in range(3) if first + i < len(frames)]

        starts = iter(starts)
        now = [1795895950.0]
        publisher = publisher or live.Publisher("", FakeSession(), env=ENV, clock=lambda: now[0])
        run = live.LiveRun(video_id="ugJu_QRAhss", refs=["Test 2a"], tracker=tracker,
                           positions=live.PositionLog(canon), publisher=publisher,
                           start_of=lambda _path: next(starts), frames_of=frames_of, clock=lambda: now[0])
        return run

    def step(self, place):
        return {"visible": True, "sig": place, "words": True, "highlight": True,
                "local": (place, place + 2, 90.0), "global": (place, place + 2, 90.0)}

    def test_places_are_in_stream_seconds_from_the_piece_s_own_time(self):
        script = [self.step(10)] * 3 + [self.step(13)] * 3
        run = self.make_run(script, starts=[1622.12, 1627.13])
        with mock.patch("builtins.print"):
            run.take({"sq": 325, "duration": 5.0, "pdt": 1795895938.011}, b"piece")
            run.take({"sq": 326, "duration": 5.0, "pdt": 1795895943.011}, b"piece")
        self.assertEqual(run.positions.rows, [[1622.12, "Test 2a:1", 10, 12], [1627.13, "Test 2a:1", 13, 15]])
        self.assertAlmostEqual(run.stream_zero, 1795894315.89, places=2)
        self.assertAlmostEqual(run.read_from, 1622.12, places=2)
        self.assertAlmostEqual(run.read_to, 1627.13 + 2 / 3, places=2)

    def test_a_piece_whose_time_cannot_be_read_uses_the_playlist_s(self):
        script = [self.step(10)] * 3 + [self.step(13)] * 3
        run = self.make_run(script, starts=[1622.12, None])
        with mock.patch("builtins.print"):
            run.take({"sq": 325, "duration": 5.0, "pdt": 1795895938.011}, b"piece")
            run.take({"sq": 326, "duration": 5.0, "pdt": 1795895943.011}, b"piece")
        self.assertAlmostEqual(run.positions.rows[1][0], 1627.12, places=2)

    def test_the_list_is_sent_when_it_changes_and_as_a_heartbeat(self):
        script = [self.step(10)] * 6
        now = [1795895950.0]
        session = FakeSession()
        publisher = live.Publisher("https://dafsync.com", session, env=ENV, clock=lambda: now[0])
        run = self.make_run(script, starts=[1622.12, 1627.13], publisher=publisher)
        with mock.patch("builtins.print"):
            run.publish(force=True)                    # "a reader is on"
            run.take({"sq": 325, "duration": 5.0, "pdt": 1795895938.011}, b"piece")
            run.publish()                              # the first place
            run.take({"sq": 326, "duration": 5.0, "pdt": 1795895943.011}, b"piece")
            run.publish()                              # nothing new: not sent
            self.assertEqual(len(session.posts), 2)
            now[0] += live.HEARTBEAT_SECONDS + 1
            run.publish()                              # still nothing new, but it has been a while
        self.assertEqual(len(session.posts), 3)
        self.assertEqual(json.loads(session.posts[1][1]["data"])["positions"], [[1622.12, "Test 2a:1", 10, 12]])


class FollowingThePlaylist(unittest.TestCase):
    def playlist(self, numbers, ended=False):
        lines = ["#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:%d" % numbers[0],
                 "#EXT-X-PROGRAM-DATE-TIME:2026-11-28T19:58:38.000+00:00"]
        for number in numbers:
            lines += ["#EXTINF:5.0,", f"https://example.invalid/sq/{number}/seg.ts"]
        if ended:
            lines.append("#EXT-X-ENDLIST")
        return "\n".join(lines)

    def follow(self, playlists, refresh=lambda: None, deadline=10_000):
        taken = []
        run = SimpleNamespace(pieces=0, piece_errors=0, publish=lambda **_k: None, summary=lambda: {})

        def take(piece, content):
            run.pieces += 1
            taken.append(piece["sq"])
        run.take = take
        now = [0.0]
        answers = iter(playlists)

        def get_text(_url):
            answer = next(answers)
            if isinstance(answer, Exception):
                raise answer
            return answer

        with mock.patch("builtins.print"):
            outcome = live.follow_playlist(
                run, playlist_url="https://example.invalid/list.m3u8", get_text=get_text,
                get_bytes=lambda url: b"x", deadline=deadline, refresh=refresh,
                clock=lambda: now[0], sleep=lambda seconds: now.__setitem__(0, now[0] + seconds))
        return outcome, taken

    def test_joins_at_the_live_edge_and_takes_each_new_piece_once(self):
        outcome, taken = self.follow([
            self.playlist([10, 11, 12, 13, 14, 15]),
            self.playlist([11, 12, 13, 14, 15, 16]),
            self.playlist([11, 12, 13, 14, 15, 16]),
            self.playlist([12, 13, 14, 15, 16, 17], ended=True),
        ])
        self.assertEqual(outcome, "ended")
        self.assertEqual(taken, [14, 15, 16, 17])

    def test_a_few_failed_requests_are_ridden_out(self):
        outcome, taken = self.follow([
            self.playlist([10, 11]), RuntimeError("HTTP 503"), RuntimeError("HTTP 503"),
            self.playlist([11, 12], ended=True),
        ])
        self.assertEqual((outcome, taken), ("ended", [10, 11, 12]))

    def test_a_playlist_that_stops_growing_ends_when_youtube_says_it_is_over(self):
        outcome, taken = self.follow([self.playlist([10, 11])] * 200, refresh=lambda: None)
        self.assertEqual((outcome, taken), ("ended", [10, 11]))

    def test_a_stream_that_never_comes_back_is_given_up_on(self):
        outcome, _taken = self.follow([self.playlist([10, 11])] * 2000,
                                      refresh=lambda: "https://example.invalid/list.m3u8")
        self.assertEqual(outcome, "lost")

    def test_the_time_limit(self):
        outcome, _taken = self.follow([self.playlist([10, 11])] * 50, deadline=20)
        self.assertEqual(outcome, "deadline")


class AskingYouTube(unittest.TestCase):
    NO_FORMATS = "ERROR: [youtube] abc: No video formats found!; please report this issue"
    EXPIRED = "WARNING: [youtube] The provided YouTube account cookies are no longer valid.\n"
    WALL = "ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot."

    def ask(self, answers, installs=lambda name, packages: f"/spare/{name}"):
        """answers: program -> the error it gives, or None for an answer."""
        used = []

        def run(command, **_options):
            used.append(command[0])
            error = answers(command[0])
            return SimpleNamespace(returncode=1 if error else 0, stderr=error or "",
                                         stdout="" if error else '{"live_status": "is_live"}')
        youtube = live.YouTube("-ZAytkZXE2I", None, run=run, install=installs)
        return youtube, used

    def test_another_yt_dlp_is_tried_when_this_one_finds_no_video(self):
        youtube, used = self.ask(lambda program: self.NO_FORMATS if program == "yt-dlp" else None)
        self.assertEqual([youtube.ask(), youtube.ask()], [None, None])
        self.assertEqual(youtube.ask(), {"live_status": "is_live"})
        youtube.ask()
        spare = f"/spare/{live.SPARE_YTDLP[0][0]}"
        self.assertEqual(used, ["yt-dlp", "yt-dlp", spare, spare])

    def test_a_spare_that_cannot_be_installed_is_passed_over(self):
        first, second = (name for name, _packages in live.SPARE_YTDLP)
        youtube, used = self.ask(lambda _program: self.NO_FORMATS,
                                 installs=lambda name, _packages: None if name == first else name)
        for _ in range(8):
            youtube.ask()
        self.assertEqual(used, ["yt-dlp"] * 2 + [second] * 6)

    def test_other_errors_keep_the_same_yt_dlp(self):
        youtube, used = self.ask(lambda _program: "ERROR: [youtube] abc: Video unavailable.")
        for _ in range(5):
            youtube.ask()
        self.assertEqual(set(used), {"yt-dlp"})
        self.assertIsNone(youtube.signin)

    def test_an_expired_sign_in_is_told_from_one_that_works(self):
        for error, signin in ((self.EXPIRED + self.WALL, "expired"), (self.WALL, "expired"), (None, "ok")):
            youtube, _used = self.ask(lambda _program, error=error: error)
            youtube.ask()
            self.assertEqual(youtube.signin, signin)


if __name__ == "__main__":
    unittest.main()
