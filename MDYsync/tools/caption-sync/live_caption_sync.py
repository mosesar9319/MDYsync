#!/usr/bin/env python3
"""Follow a live shiur's captions WHILE it streams, and tell the site where
the reading is.

The caption job (caption_ocr_align.py) needs a finished file, so a live
shiur used to play on the site with a plain daf until the stream was over
and processed. This reads the stream as it goes out instead:

  1. yt-dlp is asked for the stream's formats. While a stream is on the
     air YouTube offers it as HLS: a playlist that gains a new piece of
     video (about five seconds) every five seconds.
  2. Each new piece is fetched, and three frames a second of it are put
     through the caption engine's own steps: find the caption strip, read
     it, see which words are highlighted, place them on the daf.
  3. Every time the place on the daf changes, the list of places so far is
     sent to the site (POST /api/live-positions), which hands it to the
     people watching.

The clock. Each place is stamped with the stream's own time: the frame's
presentation time inside the stream, in seconds. That is the number the
embedded YouTube player reports as getCurrentTime() while that frame is on
screen (measured on two live Mercaz streams, 28 November 2026: the two
agree to within a tenth of a second, and stay agreed after the viewer
scrubs back). So a viewer who is twenty seconds behind the broadcast, or
who has rewound ten minutes, is shown each place when their own player
reaches it. A piece's number times its length is NOT that clock (about
three seconds off on the streams measured).

Signed media addresses and cookies are never printed or sent anywhere but
YouTube.
"""

import argparse
import http.cookiejar
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from urllib.parse import urljoin

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

SCHEMA = "dafsync-live-positions-v1"

# The caption strip is at the bottom of a Mercaz Daf Yomi picture. It is found
# frame by frame (see StripFinder). A bright patch counts as the strip only if it is this low and
# this flat: at most a fifth of the picture tall, with its middle in the
# bottom quarter. A bright picture or slide above the captions is neither.
STRIP_MAX_HEIGHT = 0.2
STRIP_MIN_CENTRE = 0.75
# And it is wide: 63 to 68% of the picture on every stream measured. The open
# sefer on the maggid's desk is as low and as flat, and about 36% wide. Taken
# for the strip on 24 December 2026, it cost the first reading of the shiur.
# A slide beside the maggid can be half the picture wide.
STRIP_MIN_WIDTH = 0.55
# Where the strip is until it has been seen: (x, y, width, height) as shares
# of the picture, from the streams of 28 November and 24 December 2026.
USUAL_STRIP = (0.207, 0.826, 0.643, 0.170)
# The same strip, to within this many pixels, this many sightings in a row,
# before it is believed.
STRIP_TOLERANCE = 8
STRIP_CONFIRM = 3

# A highlight that has not been seen for this long is taken off the daf.
# Shorter than this it is a frame or two the reader could not make out.
CLEAR_AFTER_SECONDS = 8.0

# The highlight sometimes drops to part of the phrase it was showing and
# comes straight back (one of its two lines missed for a frame). A place
# that is only a part of the one already shown has to last this long before
# it is believed.
SHRINK_HOLD_SECONDS = 2.0

# The site keeps what it was last sent. It is sent again at least this often
# while nothing changes, so the people watching can tell the reader is alive.
HEARTBEAT_SECONDS = 20.0

# How often the playlist is asked for a new piece.
PLAYLIST_POLL_SECONDS = 1.0

# The only places a run may send its positions (and with them a token that
# proves which workflow is speaking): the site, and a numbered pull-request
# preview of it.
SITE_ORIGIN = re.compile(r"^https://(dafsync\.com|deploy-preview-\d+--dafsync\.netlify\.app)$")
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")


def log(message):
    print(f"[{datetime.now(timezone.utc).strftime('%H:%M:%S')}] {message}", flush=True)


_ADDRESS = re.compile(r"https?://\S+|URI=\"[^\"]*\"")


def redact(text):
    """Media addresses are signed for this runner. Keep them out of anything
    that is printed or sent."""
    return _ADDRESS.sub("<address>", str(text))


# ---------------------------------------------------------------------------
# Playlist
# ---------------------------------------------------------------------------

_SQ = re.compile(r"/sq/(\d+)/")


def parse_iso(value):
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    return datetime.fromisoformat(text).timestamp()


def parse_playlist(text):
    """-> {"pieces": [{sq, duration, pdt, url}], "ended": bool}.

    pdt is the wall-clock time YouTube took in the piece's first frame
    (EXT-X-PROGRAM-DATE-TIME), epoch seconds, or None when the playlist
    does not say. ended is true once the playlist says no more pieces are
    coming (EXT-X-ENDLIST)."""
    pieces = []
    media_sequence = None
    duration = None
    pdt = None
    running_pdt = None
    ended = False
    index = 0
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            media_sequence = int(line.split(":", 1)[1])
        elif line.startswith("#EXTINF:"):
            duration = float(line.split(":", 1)[1].split(",")[0])
        elif line.startswith("#EXT-X-PROGRAM-DATE-TIME:"):
            pdt = parse_iso(line.split(":", 1)[1])
            running_pdt = pdt
        elif line.startswith("#EXT-X-ENDLIST"):
            ended = True
        elif line.startswith("#"):
            continue
        else:
            found = _SQ.search(line)
            sq = int(found.group(1)) if found else (
                media_sequence + index if media_sequence is not None else index)
            start = pdt if pdt is not None else running_pdt
            pieces.append({"sq": sq, "duration": duration, "pdt": start, "url": line})
            if running_pdt is not None and duration:
                running_pdt = (start if start is not None else running_pdt) + duration
            pdt = None
            index += 1
    return {"pieces": pieces, "ended": ended}


def pick_format(info):
    """The live HLS rendition to read: H.264, at most 720 lines, the tallest
    there is. None when the stream is not offered as HLS (it is not live)."""
    candidates = []
    for fmt in info.get("formats") or []:
        if not str(fmt.get("protocol") or "").startswith("m3u8"):
            continue
        vcodec = str(fmt.get("vcodec") or "none")
        if vcodec == "none":
            continue
        height = fmt.get("height") or 0
        candidates.append((vcodec.startswith("avc1"), height <= 720, height if height <= 720 else -height, fmt))
    if not candidates:
        return None
    candidates.sort(key=lambda row: row[:3])
    return candidates[-1][3]


# ---------------------------------------------------------------------------
# The engine's frame loop, one frame at a time
# ---------------------------------------------------------------------------

def usual_strip(frame):
    """Where the caption strip usually is: (x, y, w, h). What is read until
    the strip itself has been found (StripFinder)."""
    h, w = frame.shape[:2]
    x, y, width, height = USUAL_STRIP
    return (int(w * x), int(h * y), int(w * width), int(h * height))


class StripFinder:
    """Where the caption strip is, kept up to date as the stream goes.

    The caption job looks for the strip once, in the first frame that has a
    bright patch, and keeps that box for the whole video. On a live stream
    the first bright patch is a "starting soon" screen or a clip, so the box
    is wrong for the shiur that follows. Here the same detector
    (auto_detect_box) is asked on every frame, and its answer is believed
    once it has said the same thing a few times running. Frames where a
    bright slide above the captions runs into the strip give one big box;
    those are not strips and change nothing, so the last strip stays.

    Until a strip has been found, the place it usually is in is read. The
    whole bottom of the picture works less well: the picture above the
    captions is read with them. Measured on a live Hebrew shiur (28 November
    2026): with the strip, a place in every one of 730 seconds; with the
    whole bottom, in seven seconds of ten."""

    def __init__(self, engine):
        self.engine = engine
        self.strip = None
        self.candidate = None
        self.sightings = 0
        self.changes = 0

    @staticmethod
    def _is_strip(box, frame):
        height, width = frame.shape[:2]
        _x, y, w, h = box
        return (w >= width * STRIP_MIN_WIDTH and h <= height * STRIP_MAX_HEIGHT
                and y + h / 2 >= height * STRIP_MIN_CENTRE)

    @staticmethod
    def _same(a, b):
        return all(abs(p - q) <= STRIP_TOLERANCE for p, q in zip(a, b))

    def box_for(self, frame):
        found = self.engine.auto_detect_box(frame)
        if found is not None and self._is_strip(found, frame):
            if self.candidate is not None and self._same(found, self.candidate):
                self.sightings += 1
            else:
                self.candidate, self.sightings = tuple(int(v) for v in found), 1
            if self.sightings >= STRIP_CONFIRM and (self.strip is None or not self._same(self.strip, self.candidate)):
                self.strip = self.candidate
                self.changes += 1
                log(f"Caption strip at x={self.strip[0]} y={self.strip[1]} w={self.strip[2]} h={self.strip[3]}")
        return self.strip if self.strip is not None else usual_strip(frame)


class CaptionTracker:
    """The body of process_video()'s loop in caption_ocr_align.py, fed one
    sampled frame at a time instead of reading a finished file.

    The frame steps are that module's own functions. Only the few lines
    that string them together (the cursor, the hold on a far jump, looking
    over the whole daf again after a run of misses) are repeated here, and
    test_live_caption_sync.py runs both over the same frames and fails if
    they ever place a word differently.

    One thing is left out on purpose: a highlight too short to be looked for
    in the whole text is put in its place by the caption job once the next
    long one is found (_short_readings_before). A viewer at the live edge has
    passed that moment by then, so here it is only not shown.

    crop: (x, y, w, h) to read one fixed box, or None to find the caption
    strip as the stream goes (StripFinder)."""

    def __init__(self, engine, canon, crop=None):
        self.engine = engine
        self.canon = canon
        self.crop = crop
        self.finder = None if crop is not None else StripFinder(engine)
        self.cursor = 0
        self.locked = False
        self.local_misses = 0
        self.pending = None
        self.signature = None
        self.words = None
        self.counts = {"frames": 0, "stripNotSeenYet": 0, "boxHidden": 0, "noWords": 0, "noHighlight": 0,
                       "highlight": 0, "placed": 0, "held": 0, "lookedOverWholeDaf": 0, "ocrRuns": 0}

    def feed(self, frame, t):
        """-> the places this frame settles: [(t, first word, last word,
        score, text read)], word numbers counting through the whole of the
        text being followed."""
        engine, counts = self.engine, self.counts
        counts["frames"] += 1
        if self.finder is not None:
            self.crop = self.finder.box_for(frame)
            if self.finder.strip is None:
                counts["stripNotSeenYet"] += 1
        x, y, w, h = self.crop
        box = frame[y:y + h, x:x + w]
        if not engine.box_is_visible(box):
            counts["boxHidden"] += 1
            return []
        signature = engine.text_signature(box)
        if signature != self.signature:
            self.words = engine.ocr_caption(box)
            self.signature = signature
            counts["ocrRuns"] += 1
        if not self.words:
            counts["noWords"] += 1
            return []
        highlighted = engine.highlighted_words(box, self.words)
        if not highlighted:
            counts["noHighlight"] += 1
            return []
        counts["highlight"] += 1
        heard = " ".join(word.text for word in highlighted)
        t = round(t, 2)

        match = engine.match_phrase(self.canon, highlighted, self.cursor) if self.locked else None
        placed = []
        if match is not None:
            s, e, score = match
            pending_s = self.pending[1] if self.pending is not None else None
            verdict = engine._classify_jump(s, self.cursor, pending_s)
            if verdict == "commit":
                self.cursor = s
                placed.append((t, s, e, round(score, 1), heard))
                self.pending = None
            elif verdict == "confirm":
                placed.append(self.pending)
                placed.append((t, s, e, round(score, 1), heard))
                self.cursor = s
                self.pending = None
            else:  # "hold": a far jump waits for a second frame that agrees
                self.pending = (t, s, e, round(score, 1), heard)
                counts["held"] += 1
        else:
            self.pending = None

        if placed:
            self.local_misses = 0
            counts["placed"] += len(placed)
            return placed

        if self.locked:
            self.local_misses += 1
            if self.local_misses < engine.RELOCALIZE_AFTER:
                return []
        match = engine.match_phrase(self.canon, highlighted, self.cursor, global_search=True)
        if match is None:
            return []
        self.locked = True
        self.local_misses = 0
        self.pending = None
        s, e, score = match
        self.cursor = s
        counts["lookedOverWholeDaf"] += 1
        counts["placed"] += 1
        return [(t, s, e, round(score, 1), heard)]


# ---------------------------------------------------------------------------
# What the site is told
# ---------------------------------------------------------------------------

class PositionLog:
    """Turns the tracker's frame-by-frame places into the short list the
    site is sent: one row each time the place on the daf changes.

      [t, ref, w0, w1]   from stream second t the reading is at words
                         w0..w1 of that segment ("Arakhin 12a:7"). A place
                         that runs over two segments is two rows with the
                         same t.
      [t]                from stream second t nothing is highlighted.
    """

    def __init__(self, canon):
        self.canon = canon
        self.rows = []
        self.shown = None        # (first word, last word) the last rows show
        self.last_seen = None    # stream second a highlight was last placed
        self.shrink = None       # ((first, last), since) a part of `shown`, waiting

    def _append(self, t, span):
        if self.rows:
            t = max(t, self.rows[-1][0])
        t = round(t, 2)
        if span is None:
            self.rows.append([t])
        else:
            by_segment = {}
            for word in self.canon[span[0]:span[1] + 1]:
                first, last = by_segment.get(word.seg_index, (word.word_index, word.word_index))
                by_segment[word.seg_index] = (min(first, word.word_index), max(last, word.word_index))
            for seg_index in sorted(by_segment):
                first, last = by_segment[seg_index]
                ref = next(word.ref for word in self.canon[span[0]:span[1] + 1] if word.seg_index == seg_index)
                self.rows.append([t, ref, first, last])
        self.shown = span
        self.shrink = None

    def add(self, t, s, e):
        """A place the tracker settled at stream second t. -> True when the
        list changed."""
        self.last_seen = t if self.last_seen is None else max(self.last_seen, t)
        span = (s, e)
        if span == self.shown:
            self.shrink = None
            return False
        inside = self.shown is not None and self.shown[0] <= s and e <= self.shown[1]
        if not inside:
            self._append(t, span)
            return True
        if self.shrink is None or self.shrink[0] != span:
            self.shrink = (span, t)
            return False
        if t - self.shrink[1] < SHRINK_HOLD_SECONDS:
            return False
        self._append(self.shrink[1], span)
        return True

    def tick(self, t):
        """Stream second t has been read. -> True when the highlight has now
        been gone long enough to be taken off."""
        if self.shown is None or self.last_seen is None:
            return False
        if t - self.last_seen < CLEAR_AFTER_SECONDS:
            return False
        self._append(self.last_seen + 1.0, None)
        return True


def build_document(video_id, refs, log_, *, status, started_at, read_from, read_to, stream_zero, now=None):
    now = time.time() if now is None else now
    iso = lambda value: datetime.fromtimestamp(value, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "schema": SCHEMA,
        "videoId": video_id,
        "refs": [ref.replace(".", " ") for ref in refs],
        "status": status,
        "startedAt": iso(started_at),
        "updatedAt": iso(now),
        # The stretch of the stream that has been read, in the stream's own
        # seconds. Before readFrom nothing is known; the reader joined there.
        "readFrom": None if read_from is None else round(read_from, 2),
        "readTo": None if read_to is None else round(read_to, 2),
        # Wall-clock time of stream second zero, epoch seconds.
        "streamZero": None if stream_zero is None else round(stream_zero, 2),
        "positions": log_.rows,
    }


class Publisher:
    """Sends the list to the site. The site believes it because of who is
    speaking: GitHub signs a short-lived token that names this repository
    and this workflow, and the site checks that signature. No stored secret
    is involved.

    A failed send is logged and tried again with the next piece; the whole
    list is sent every time, so nothing is lost by a miss."""

    def __init__(self, site, session, *, env=None, clock=time.time):
        if site and not SITE_ORIGIN.match(site):
            raise ValueError("The site must be https://dafsync.com or a numbered deploy preview of it.")
        self.site = site
        self.session = session
        self.env = os.environ if env is None else env
        self.clock = clock
        self.token = None
        self.token_at = 0.0
        self.sent_at = 0.0
        self.sent = 0
        self.failed = 0

    @property
    def audience(self):
        return f"{self.site}/api/live-positions"

    def _token(self):
        # GitHub's tokens last five minutes. Ask again after three.
        if self.token and self.clock() - self.token_at < 180:
            return self.token
        url = self.env.get("ACTIONS_ID_TOKEN_REQUEST_URL")
        bearer = self.env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
        if not url or not bearer:
            raise RuntimeError("This run was not given permission to ask GitHub for an identity token.")
        response = self.session.get(url, params={"audience": self.audience},
                                    headers={"Authorization": f"bearer {bearer}"}, timeout=15)
        response.raise_for_status()
        self.token = response.json()["value"]
        self.token_at = self.clock()
        return self.token

    def due(self):
        return self.clock() - self.sent_at >= HEARTBEAT_SECONDS

    def send(self, document):
        if not self.site:
            return False
        try:
            response = self.session.post(
                self.audience, data=json.dumps(document, ensure_ascii=False).encode("utf-8"),
                headers={"Authorization": f"Bearer {self._token()}", "Content-Type": "application/json"},
                timeout=15)
            if response.status_code != 200:
                raise RuntimeError(f"the site answered {response.status_code}: {redact(response.text)[:200]}")
        except Exception as error:
            self.failed += 1
            self.token = None
            if self.failed <= 5 or self.failed % 20 == 0:
                log(f"Could not send the positions ({type(error).__name__}: {redact(error)[:200]}). "
                    f"Will try again with the next piece.")
            return False
        self.sent += 1
        self.sent_at = self.clock()
        return True


# ---------------------------------------------------------------------------
# Reading the stream
# ---------------------------------------------------------------------------

def video_start_seconds(path):
    """Presentation time of the piece's first video frame, in the stream's
    own seconds."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=start_time", "-of", "json", path],
            capture_output=True, text=True, timeout=30).stdout
        return float(json.loads(out)["streams"][0]["start_time"])
    except Exception:
        return None


def read_piece(path, sample_fps):
    """-> (fps, [(seconds into the piece, frame)]) at about sample_fps."""
    import cv2
    capture = cv2.VideoCapture(path)
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
    if not 1 <= fps <= 120:
        fps = 30.0
    step = max(1, round(fps / sample_fps))
    frames = []
    index = 0
    while True:
        if not capture.grab():
            break
        if index % step:
            index += 1
            continue
        ok, frame = capture.retrieve()
        index += 1
        if not ok:
            break
        frames.append(((index - 1) / fps, frame))
    capture.release()
    return fps, frames


class LiveRun:
    """One stream, from the moment the reader joins until it ends."""

    def __init__(self, *, video_id, refs, tracker, positions, publisher, sample_fps=3.0,
                 work_dir=None, start_of=video_start_seconds, frames_of=read_piece, clock=time.time):
        self.video_id = video_id
        self.refs = refs
        self.tracker = tracker
        self.positions = positions
        self.publisher = publisher
        self.sample_fps = sample_fps
        self.work_dir = work_dir
        self.start_of = start_of
        self.frames_of = frames_of
        self.clock = clock
        self.started_at = clock()
        self.read_from = None
        self.read_to = None
        self.zeros = []          # wall clock of stream second zero, one reading per piece
        self.pieces = 0
        self.piece_errors = 0
        self.lags = []
        self.clock_notes = 0
        self.dirty = False

    @property
    def stream_zero(self):
        return statistics.median(self.zeros) if self.zeros else None

    def take(self, piece, content):
        """One fetched piece: {sq, duration, pdt}, and its bytes."""
        handle = tempfile.NamedTemporaryFile(suffix=".ts", delete=False, dir=self.work_dir)
        try:
            handle.write(content)
            handle.close()
            start = self.start_of(handle.name)
            pdt = piece.get("pdt")
            if start is not None and pdt is not None:
                if len(self.zeros) < 50:
                    self.zeros.append(pdt - start)
            elif start is None and pdt is not None and self.zeros:
                # The piece's own time could not be read. The playlist's
                # wall-clock time for it, less where second zero has been
                # all along, is the same number.
                start = pdt - self.stream_zero
            if start is None:
                self.piece_errors += 1
                log(f"Piece {piece.get('sq')}: its time in the stream could not be read. Skipped.")
                return
            if pdt is not None and self.zeros and abs((pdt - start) - self.stream_zero) > 0.5 and self.clock_notes < 10:
                self.clock_notes += 1
                log(f"Piece {piece.get('sq')}: the stream's clock moved by "
                    f"{(pdt - start) - self.stream_zero:+.2f}s against the wall clock.")
            _fps, frames = self.frames_of(handle.name, self.sample_fps)
        finally:
            try:
                os.unlink(handle.name)
            except OSError:
                pass
        self.pieces += 1
        for offset, frame in frames:
            t = start + offset
            if self.read_from is None:
                self.read_from = t
            self.read_to = t if self.read_to is None else max(self.read_to, t)
            for (placed_t, s, e, _score, _heard) in self.tracker.feed(frame, t):
                if self.positions.add(placed_t, s, e):
                    self.dirty = True
                    if pdt is not None:
                        self.lags.append(self.clock() - (pdt + (placed_t - start)))
            if self.positions.tick(t):
                self.dirty = True

    def document(self, status):
        return build_document(self.video_id, self.refs, self.positions, status=status,
                              started_at=self.started_at, read_from=self.read_from, read_to=self.read_to,
                              stream_zero=self.stream_zero, now=self.clock())

    def publish(self, status="reading", force=False):
        if not (force or self.dirty or self.publisher.due()):
            return
        if self.publisher.send(self.document(status)):
            self.dirty = False

    def summary(self):
        lags = sorted(self.lags)
        return {
            "pieces": self.pieces, "pieceErrors": self.piece_errors,
            "rows": len(self.positions.rows), "tracker": dict(self.tracker.counts),
            "captionStrip": list(self.tracker.finder.strip) if self.tracker.finder and self.tracker.finder.strip else None,
            "captionStripChanges": self.tracker.finder.changes if self.tracker.finder else 0,
            "readFrom": self.read_from, "readTo": self.read_to, "streamZero": self.stream_zero,
            "sent": self.publisher.sent, "sendFailures": self.publisher.failed,
            "secondsFromBroadcastToPlaced": None if not lags else {
                "median": round(statistics.median(lags), 1), "max": round(lags[-1], 1)},
        }


def follow_playlist(run, *, playlist_url, get_text, get_bytes, deadline, refresh,
                    clock=time.time, sleep=time.sleep):
    """Poll the playlist and hand each new piece to the run, until the
    stream ends or the deadline passes. -> "ended", "deadline" or "lost".

    refresh() asks YouTube for the stream again and returns the new
    playlist address, or None when the stream is no longer on the air."""
    seen = set()
    first = True
    errors = 0
    last_piece_at = clock()
    refreshes_without_a_piece = 0
    while clock() < deadline:
        try:
            text = get_text(playlist_url)
        except Exception as error:
            text = None
            if errors < 3 or errors % 10 == 0:
                log(f"Playlist request failed ({redact(error)[:120]}).")
        if text is None:
            errors += 1
        else:
            errors = 0
            playlist = parse_playlist(text)
            pieces = playlist["pieces"]
            if first and pieces:
                # Join at the live edge: all but the newest two pieces are
                # already behind the people watching live.
                for old in pieces[:-2]:
                    seen.add(old["sq"])
                first = False
                log(f"Joined the stream at piece {pieces[-1]['sq']}.")
            for piece in pieces:
                if piece["sq"] in seen:
                    continue
                seen.add(piece["sq"])
                try:
                    content = get_bytes(urljoin(playlist_url, piece["url"]))
                except Exception as error:
                    run.piece_errors += 1
                    log(f"Piece {piece['sq']} could not be fetched ({redact(error)[:120]}).")
                    continue
                last_piece_at = clock()
                refreshes_without_a_piece = 0
                run.take(piece, content)
                run.publish()
                if run.pieces % 60 == 1:
                    log(f"Piece {piece['sq']}: {json.dumps(run.summary(), ensure_ascii=False)}")
            if playlist["ended"]:
                return "ended"
        # Sent when something changed, and every so often regardless, also
        # while the playlist is failing: the site takes silence to mean the
        # reader has stopped.
        run.publish()
        # A playlist that keeps failing, or stops growing, is either over
        # or its address has lapsed. Ask YouTube which.
        if errors >= 15 or clock() - last_piece_at > 60:
            fresh = refresh()
            if not fresh:
                return "ended"
            refreshes_without_a_piece += 1
            if refreshes_without_a_piece > 5:
                return "lost"
            playlist_url = fresh
            errors = 0
            last_piece_at = clock()
        sleep(PLAYLIST_POLL_SECONDS if text is not None else 3)
    return "deadline"


# ---------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------

# yt-dlp is always the newest release, and a release can be unable to read a
# live stream: 2026.12.6 answered "No video formats found" for nearly every
# Mercaz stream for a week, until 2026.12.12. These are tried in turn when the
# installed one keeps saying that. The last is a release known to read them.
SPARE_YTDLP = (
    ("the newest nightly", ["--pre", "yt-dlp"]),
    ("2026.12.12", ["yt-dlp==2026.12.12"]),
)
# This many answers in a row without a format before another yt-dlp is tried.
NO_FORMATS_LIMIT = 2


def install_spare(name, packages):
    """-> the command of a yt-dlp of its own, beside the installed one, or
    None when it could not be installed."""
    home = os.path.join(tempfile.gettempdir(), "yt-dlp-" + re.sub(r"[^A-Za-z0-9.]+", "-", name))
    try:
        subprocess.run([sys.executable, "-m", "venv", home], check=True, capture_output=True, timeout=120)
        subprocess.run([os.path.join(home, "bin", "pip"), "install", "-q", *packages, "bgutil-ytdlp-pot-provider"],
                       check=True, capture_output=True, timeout=300)
    except Exception as error:
        log(f"yt-dlp ({name}) could not be installed ({type(error).__name__}).")
        return None
    return os.path.join(home, "bin", "yt-dlp")


class YouTube:
    """Asks yt-dlp about the stream."""

    def __init__(self, video_id, cookies, *, run=subprocess.run, install=install_spare):
        self.video_id = video_id
        self.cookies = cookies
        self.run = run
        self.install = install
        self.program = "yt-dlp"
        self.spares = list(SPARE_YTDLP)
        self.no_formats = 0
        # Whether YouTube accepts the cookies: "expired", "ok", or None
        # while no answer has told.
        self.signin = None

    def _note(self, returncode, stderr):
        if "cookies are no longer valid" in stderr or (returncode != 0 and "Sign in to confirm you" in stderr):
            self.signin = "expired"
        elif returncode == 0:
            self.signin = "ok"
        self.no_formats = self.no_formats + 1 if returncode != 0 and "No video formats found" in stderr else 0

    def _change_program(self):
        while self.no_formats >= NO_FORMATS_LIMIT and self.spares:
            name, packages = self.spares.pop(0)
            program = self.install(name, packages)
            if program:
                log(f"This yt-dlp finds no video in the stream. Going on with another one ({name}).")
                self.program = program
                self.no_formats = 0

    def ask(self):
        """yt-dlp's description of the stream, or None when it will not say."""
        self._change_program()
        command = [self.program, "--remote-components", "ejs:github", "--no-playlist", "-J"]
        if self.cookies and os.path.exists(self.cookies):
            command += ["--cookies", self.cookies]
        command.append(f"https://www.youtube.com/watch?v={self.video_id}")
        try:
            done = self.run(command, capture_output=True, text=True, timeout=120)
        except Exception as error:
            log(f"yt-dlp could not be run ({type(error).__name__}).")
            return None
        self._note(done.returncode, done.stderr or "")
        if done.returncode != 0:
            tail = " | ".join(line for line in redact(done.stderr).splitlines()[-3:] if line.strip())
            log(f"yt-dlp: {tail[:400]}")
            return None
        try:
            return json.loads(done.stdout)
        except ValueError:
            return None


def make_session(fmt, cookies):
    import requests
    session = requests.Session()
    session.headers.update(fmt.get("http_headers") or {})
    if cookies and os.path.exists(cookies):
        jar = http.cookiejar.MozillaCookieJar(cookies)
        try:
            jar.load(ignore_discard=True, ignore_expires=True)
            session.cookies = jar
        except Exception as error:
            log(f"The cookies file could not be read ({type(error).__name__}). Going on without it.")
    return session


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--video-id", required=True)
    parser.add_argument("--refs-json", required=True,
                        help='The dapim the shiur covers, in reading order: ["Arakhin 11b","Arakhin 12a"]')
    parser.add_argument("--site", default="", help="Where to send the positions. Left out: nowhere (a dry run).")
    parser.add_argument("--cookies", default=None)
    parser.add_argument("--max-minutes", type=float, default=180.0)
    parser.add_argument("--wait-minutes", type=float, default=20.0,
                        help="How long to wait for a stream that has not started yet.")
    parser.add_argument("--sample-fps", type=float, default=3.0)
    parser.add_argument("--crop", default=None,
                        help="Caption box as x,y,w,h (default: found as the stream goes)")
    parser.add_argument("--out-dir", default="live-out")
    args = parser.parse_args(argv)

    if not VIDEO_ID.match(args.video_id):
        parser.error("--video-id is not a YouTube video id")
    refs = json.loads(args.refs_json)
    if not isinstance(refs, list) or not refs or not all(isinstance(ref, str) and ref.strip() for ref in refs):
        parser.error("--refs-json must be a list of dapim")
    os.makedirs(args.out_dir, exist_ok=True)

    import requests
    import caption_ocr_align as engine

    canon, segments = engine.load_canonical(refs, args.out_dir)
    log(f"Daf text: {len(segments)} segments, {len(canon)} words for {refs}")

    youtube = YouTube(args.video_id, args.cookies)

    def ask():
        # What the workflow's next step reads, to tell the owner once that
        # the sign-in has expired (or that it works again).
        info = youtube.ask()
        if youtube.signin:
            with open(os.path.join(args.out_dir, "signin.txt"), "w", encoding="utf-8") as handle:
                handle.write(youtube.signin)
        return info

    # Wait for the stream to be on the air.
    wait_until = time.time() + args.wait_minutes * 60
    fmt = None
    while True:
        info = ask()
        status = (info or {}).get("live_status")
        fmt = pick_format(info) if info and status == "is_live" else None
        if fmt is not None:
            break
        if status in ("was_live", "post_live", "not_live"):
            log(f"The stream is not on the air (YouTube says {status}). Nothing to read.")
            return 0
        if time.time() >= wait_until:
            log(f"The stream did not come on the air within {args.wait_minutes:g} minutes "
                f"(YouTube says {status or 'nothing'}).")
            return 0 if status == "is_upcoming" else 1
        time.sleep(30)
    log(f"On the air. Reading format {fmt.get('format_id')} ({fmt.get('height')} lines, {fmt.get('vcodec')}).")

    session = make_session(fmt, args.cookies)
    crop = tuple(int(v) for v in args.crop.split(",")) if args.crop else None
    tracker = CaptionTracker(engine, canon, crop)
    publisher = Publisher(args.site, requests.Session())
    run = LiveRun(video_id=args.video_id, refs=refs, tracker=tracker, positions=PositionLog(canon),
                  publisher=publisher, sample_fps=args.sample_fps, work_dir=args.out_dir)

    def get_text(url):
        response = session.get(url, timeout=15)
        if response.status_code != 200:
            raise RuntimeError(f"HTTP {response.status_code}")
        return response.text

    def get_bytes(url):
        response = session.get(url, timeout=30)
        if response.status_code != 200:
            raise RuntimeError(f"HTTP {response.status_code}")
        return response.content

    def refresh():
        again = ask()
        if again is None:
            # YouTube did not answer. Keep the address we have.
            return fmt["url"]
        if again.get("live_status") != "is_live":
            return None
        fresh = pick_format(again)
        return fresh["url"] if fresh else None

    # Say at once that a reader is on, before the first place is found.
    run.publish(force=True)
    outcome = follow_playlist(run, playlist_url=fmt["url"], get_text=get_text, get_bytes=get_bytes,
                              deadline=time.time() + args.max_minutes * 60, refresh=refresh)
    run.publish(status="ended", force=True)

    summary = dict(run.summary(), outcome=outcome, videoId=args.video_id, refs=refs)
    log("---- summary ----")
    log(json.dumps(summary, ensure_ascii=False))
    with open(os.path.join(args.out_dir, "summary.json"), "w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=2)
    with open(os.path.join(args.out_dir, "positions.json"), "w", encoding="utf-8") as handle:
        json.dump(run.document("ended"), handle, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
