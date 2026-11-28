#!/usr/bin/env python3
"""Test only: can the caption engine follow a shiur WHILE it streams?

Nothing here is used by the site. It answers three questions on a real live
stream, and writes what it saw to a report:

  1. Can a runner read the stream as it airs? It takes the stream's
     formats from yt-dlp and fetches each new piece (a few seconds of
     video) as YouTube publishes it. Two ways are tried: the live HLS
     playlist, and the numbered DASH pieces the web player itself uses.
  2. How far behind the broadcast does the caption read run? Each piece
     carries the wall-clock time YouTube ingested it
     (EXT-X-PROGRAM-DATE-TIME in HLS, Ingestion-Walltime-Us in DASH). The
     lag is "now" minus that time, measured after the piece has been
     fetched, OCRed and matched.
  3. Does the matcher lock onto the daf from live frames? The frame steps
     are the engine's own functions (caption_ocr_align.py). Only the
     little state machine that strings them together is copied from
     process_video(), because that function wants a finished file.

It also records what a viewer's clock would need: the playlist's
ingestion times against the piece numbers, so the stream's "second zero"
can be compared with what the embedded player reports
(getMediaReferenceTime() - getCurrentTime()).

Signed media addresses are never written to the log or the report.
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

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))


def log(message):
    print(f"[{datetime.now(timezone.utc).strftime('%H:%M:%S')}] {message}", flush=True)


# ---------------------------------------------------------------------------
# Playlist
# ---------------------------------------------------------------------------

_SQ = re.compile(r"/sq/(\d+)/")
_ADDRESS = re.compile(r"https?://\S+|URI=\"[^\"]*\"")


def redact(text):
    """Media addresses are signed for this runner. Keep them out of anything
    that is printed or saved."""
    return _ADDRESS.sub("<address>", str(text))


def parse_iso(value):
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    # 2026-11-29T05:12:03.123+00:00 -- Python accepts this form directly.
    return datetime.fromisoformat(text).timestamp()


def parse_playlist(text):
    """-> (header tags, [{sq, duration, pdt, url}]). pdt is epoch seconds of
    the piece's first frame, or None when the playlist carries no
    EXT-X-PROGRAM-DATE-TIME."""
    tags, pieces = [], []
    media_sequence = None
    duration = None
    pdt = None
    running_pdt = None
    index = 0
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            media_sequence = int(line.split(":", 1)[1])
            tags.append(line)
        elif line.startswith("#EXTINF:"):
            duration = float(line.split(":", 1)[1].split(",")[0])
        elif line.startswith("#EXT-X-PROGRAM-DATE-TIME:"):
            pdt = parse_iso(line.split(":", 1)[1])
            running_pdt = pdt
        elif line.startswith("#"):
            if not line.startswith("#EXT-X-MAP"):
                tags.append(redact(line)[:200])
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
    return tags, pieces


def pick_format(info):
    """The live HLS rendition the caption job would want: H.264, at most
    720 lines, the tallest there is."""
    candidates = []
    for fmt in info.get("formats") or []:
        protocol = str(fmt.get("protocol") or "")
        if not protocol.startswith("m3u8"):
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


def describe_formats(info):
    rows = []
    for fmt in info.get("formats") or []:
        rows.append({
            "id": fmt.get("format_id"), "protocol": fmt.get("protocol"),
            "vcodec": fmt.get("vcodec"), "acodec": fmt.get("acodec"),
            "height": fmt.get("height"), "fps": fmt.get("fps"),
        })
    return rows


# ---------------------------------------------------------------------------
# The engine's frame loop, one frame at a time
# ---------------------------------------------------------------------------

class FrameTracker:
    """process_video()'s loop body, fed one sampled frame at a time. Kept in
    step with that function by hand: this is a test, and the real build
    should make the two share one piece of code."""

    def __init__(self, coa, canon, crop=None):
        self.coa = coa
        self.canon = canon
        self.crop = crop
        self.cursor = 0
        self.locked = False
        self.local_misses = 0
        self.pending = None
        self.sig = None
        self.words = None
        self.counts = {"frames": 0, "noBox": 0, "boxHidden": 0, "noWords": 0, "noHighlight": 0,
                       "highlight": 0, "committed": 0, "held": 0, "relocalized": 0, "ocrRuns": 0}

    def feed(self, frame, t):
        """-> list of (t, start, end, score, heard) committed by this frame."""
        coa, counts = self.coa, self.counts
        counts["frames"] += 1
        if self.crop is None:
            self.crop = coa.auto_detect_box(frame)
            if self.crop is None:
                counts["noBox"] += 1
                return []
            log(f"Caption box found at x={self.crop[0]} y={self.crop[1]} w={self.crop[2]} h={self.crop[3]}")
        x, y, w, h = self.crop
        box = frame[y:y + h, x:x + w]
        if not coa.box_is_visible(box):
            counts["boxHidden"] += 1
            return []
        sig = coa.text_signature(box)
        if sig != self.sig:
            self.words = coa.ocr_caption(box)
            self.sig = sig
            counts["ocrRuns"] += 1
        if not self.words:
            counts["noWords"] += 1
            return []
        hl = coa.highlighted_words(box, self.words)
        if not hl:
            counts["noHighlight"] += 1
            return []
        counts["highlight"] += 1
        heard = " ".join(word.text for word in hl)
        out = []
        m = coa.match_phrase(self.canon, hl, self.cursor) if self.locked else None
        committed = False
        if m is not None:
            s, e, score = m
            pending_s = self.pending[1] if self.pending is not None else None
            verdict = coa._classify_jump(s, self.cursor, pending_s)
            if verdict == "commit":
                self.cursor = s
                out.append((t, s, e, round(score, 1), heard))
                self.pending = None
                committed = True
            elif verdict == "confirm":
                out.append(self.pending)
                out.append((t, s, e, round(score, 1), heard))
                self.cursor = s
                self.pending = None
                committed = True
            else:
                self.pending = (t, s, e, round(score, 1), heard)
                counts["held"] += 1
        else:
            self.pending = None
        if committed:
            self.local_misses = 0
            counts["committed"] += len(out)
            return out
        if self.locked:
            self.local_misses += 1
            if self.local_misses < coa.RELOCALIZE_AFTER:
                return []
        m = coa.match_phrase(self.canon, hl, self.cursor, global_search=True)
        if m is None:
            return []
        self.locked = True
        self.local_misses = 0
        self.pending = None
        s, e, score = m
        self.cursor = s
        counts["relocalized"] += 1
        counts["committed"] += 1
        return [(t, s, e, round(score, 1), heard)]


# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

def summarize(values):
    if not values:
        return None
    ordered = sorted(values)
    pick = lambda q: ordered[min(len(ordered) - 1, int(q * len(ordered)))]
    return {"n": len(ordered), "min": round(ordered[0], 2), "median": round(statistics.median(ordered), 2),
            "p90": round(pick(0.9), 2), "max": round(ordered[-1], 2)}


def ffprobe_start(path):
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=start_time,duration",
             "-of", "json", path], capture_output=True, text=True, timeout=30).stdout
        fmt = json.loads(out).get("format", {})
        return float(fmt.get("start_time")), float(fmt.get("duration"))
    except Exception:
        return None, None


def summarize_zero(values):
    out = summarize(values)
    if out:
        out["spread"] = round(out["max"] - out["min"], 2)
    return out


class Reader:
    """Takes the stream one piece at a time, whichever way the piece was
    fetched, and keeps the measurements for that way of reading."""

    def __init__(self, name, tracker, canon, sample_fps, frames_dir, out_dir, save):
        self.name = name
        self.tracker = tracker
        self.canon = canon
        self.sample_fps = sample_fps
        self.frames_dir = frames_dir
        self.out_dir = out_dir
        self.save = save
        self.pieces, self.events = [], []
        self.lags, self.fetch_seconds, self.work_seconds, self.publish_gaps = [], [], [], []
        self.errors = 0
        self.frame_errors = []
        self.last_frame_saved = 0.0

    def failed(self, row, error):
        self.errors += 1
        row["error"] = redact(f"{type(error).__name__}: {error}")[:120]
        self.pieces.append(row)
        log(f"[{self.name}] piece {row.get('sq')} could not be fetched: {row['error']}")

    def take(self, row, content, suffix, started):
        """row: {sq, duration, pdt, noticedAt, ...}. pdt is the wall-clock
        time of the piece's first frame, epoch seconds, or None."""
        import cv2
        pdt = row.get("pdt")
        if pdt is not None and row.get("duration"):
            # A piece cannot be published before its last frame exists.
            row["noticedAfterPieceEnd"] = round(row["noticedAt"] - (pdt + row["duration"]), 2)
            self.publish_gaps.append(row["noticedAfterPieceEnd"])
        handle = tempfile.NamedTemporaryFile(suffix=suffix, delete=False, dir=self.out_dir)
        handle.write(content)
        handle.close()
        path = handle.name
        row["bytes"] = len(content)
        row["fetchSeconds"] = round(time.time() - started, 2)
        self.fetch_seconds.append(row["fetchSeconds"])
        if len(self.pieces) < 6:
            row["ptsStart"], row["ptsDuration"] = ffprobe_start(path)

        work_started = time.time()
        piece_events = 0
        decoded = 0
        tracker = self.tracker
        if tracker is not None:
            capture = cv2.VideoCapture(path)
            fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
            if not 1 <= fps <= 120:
                fps = 30.0
            step = max(1, round(fps / self.sample_fps))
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
                decoded += 1
                offset = (index - 1) / fps
                frame_time = (pdt + offset) if pdt is not None else None
                try:
                    committed = tracker.feed(frame, frame_time if frame_time is not None else row["noticedAt"] + offset)
                except Exception as error:
                    if len(self.frame_errors) < 20:
                        self.frame_errors.append(redact(f"{type(error).__name__}: {error}")[:160])
                    committed = []
                now = time.time()
                for (t, s, e, score, heard) in committed:
                    piece_events += 1
                    lag = (now - t) if pdt is not None else None
                    if lag is not None:
                        self.lags.append(lag)
                    self.events.append({
                        "frameTime": round(t, 2), "emittedAt": round(now, 2),
                        "lag": round(lag, 2) if lag is not None else None,
                        "w0": s, "w1": e, "score": score,
                        "ref": self.canon[s].ref if s < len(self.canon) else None,
                        "heard": heard,
                        "daf": " ".join(c.text for c in self.canon[s:e + 1])})
                if self.frames_dir and now - self.last_frame_saved > 45:
                    stamp = datetime.fromtimestamp(frame_time if frame_time is not None else now,
                                                   timezone.utc).strftime("%H%M%S")
                    name = f"{self.name}-sq{row.get('sq')}-{stamp}"
                    cv2.imwrite(os.path.join(self.frames_dir, name + ".jpg"), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
                    if tracker.crop is not None:
                        x, y, w, h = tracker.crop
                        cv2.imwrite(os.path.join(self.frames_dir, name + "-caption.png"), frame[y:y + h, x:x + w])
                    self.last_frame_saved = now
            capture.release()
            row["fps"] = round(fps, 2)
        row["sampledFrames"] = decoded
        row["workSeconds"] = round(time.time() - work_started, 2)
        self.work_seconds.append(row["workSeconds"])
        row["events"] = piece_events
        if pdt is not None:
            row["doneBehindFirstFrame"] = round(time.time() - pdt, 2)
        self.pieces.append(row)
        try:
            os.unlink(path)
        except OSError:
            pass
        if len(self.pieces) % 12 == 1:
            log(f"[{self.name}] piece {row.get('sq')}: fetched in {row['fetchSeconds']}s, read in {row['workSeconds']}s "
                f"({decoded} frames), {piece_events} matches, finished {row.get('doneBehindFirstFrame')}s after its "
                f"first frame was ingested; tracker {tracker.counts if tracker else None}")
        self.save()

    def result(self):
        good = [p for p in self.pieces if "error" not in p]
        durations = [p["duration"] for p in good if p.get("duration")]
        typical = statistics.median(durations) if durations else None
        zero_numbers = [p["pdt"] - p["sq"] * typical for p in good
                        if typical and p.get("pdt") is not None and p.get("sq") is not None]
        zero_pts = [p["pdt"] - p["ptsStart"] for p in good
                    if p.get("pdt") is not None and p.get("ptsStart") is not None]
        zero_stream = [p["pdt"] - p["streamSeconds"] for p in good
                       if p.get("pdt") is not None and p.get("streamSeconds") is not None]
        tracker = self.tracker
        return {
            "outcome": "read" if good else "could-not-read",
            "piecesRead": len(good),
            "pieceErrors": self.errors,
            "typicalPieceSeconds": typical,
            "noticedAfterPieceEnd": summarize(self.publish_gaps),
            "fetchSeconds": summarize(self.fetch_seconds),
            "workSecondsPerPiece": summarize(self.work_seconds),
            "matchLagSeconds": summarize(self.lags),
            "tracker": tracker.counts if tracker else None,
            "captionBox": [int(v) for v in tracker.crop] if tracker and tracker.crop is not None else None,
            "locked": bool(tracker and tracker.locked),
            # The stream's own "second zero", three ways. Each should be one
            # number for the whole run if that clock is steady, and should
            # equal the embedded player's getMediaReferenceTime() -
            # getCurrentTime() if a viewer can be matched to it.
            "streamZeroFromPieceNumbers": summarize_zero(zero_numbers),
            "streamZeroFromPts": summarize_zero(zero_pts),
            "streamZeroFromStreamDuration": summarize_zero(zero_stream),
            "frameErrors": self.frame_errors,
            "pieces": self.pieces,
            "events": self.events,
        }


def read_hls(fmt, session, reader, deadline, report):
    """The live HLS playlist: poll it, fetch each new piece."""
    playlist_url = fmt["url"]
    seen = set()
    playlist_errors = 0
    first = True
    while time.time() < deadline:
        try:
            response = session.get(playlist_url, timeout=15)
            status = response.status_code
            text = response.text if status == 200 else ""
        except Exception as error:
            status, text = type(error).__name__, ""
        if status != 200:
            playlist_errors += 1
            log(f"[hls] playlist request failed: {status}")
            if playlist_errors >= 20:
                break
            time.sleep(3)
            continue
        tags, pieces = parse_playlist(text)
        if first:
            report["hlsPlaylist"] = {
                "tags": tags, "pieces": len(pieces),
                "hasProgramDateTime": any(p["pdt"] is not None for p in pieces)}
            log(f"[hls] playlist lists {len(pieces)} pieces, program-date-time "
                f"{'present' if report['hlsPlaylist']['hasProgramDateTime'] else 'ABSENT'}; tags {tags[:8]}")
            # Start at the live edge, as a viewer who has just opened the
            # page would: all but the newest two pieces are history.
            for old in pieces[:-2]:
                seen.add(old["sq"])
            first = False
        for piece in pieces:
            if piece["sq"] in seen:
                continue
            seen.add(piece["sq"])
            row = {"sq": piece["sq"], "duration": piece["duration"], "pdt": piece["pdt"],
                   "noticedAt": round(time.time(), 2)}
            started = time.time()
            try:
                media = session.get(urljoin(playlist_url, piece["url"]), timeout=30)
                if media.status_code != 200:
                    raise RuntimeError(f"HTTP {media.status_code}")
            except Exception as error:
                reader.failed(row, error)
                continue
            reader.take(row, media.content, ".ts", started)
        time.sleep(1.5)
    report["hlsPlaylistErrors"] = playlist_errors


# What YouTube writes at the top of each live DASH piece, e.g.
#   Sequence-Number: 1234
#   Ingestion-Walltime-Us: 1795889036000000
#   Stream-Duration-Us: 6170000000
#   Target-Duration-Us: 5000000
# The web player's own clock is built from these.
_PIECE_HEADER = re.compile(rb"([A-Z][A-Za-z]+(?:-[A-Z][A-Za-z]+)+): (-?\d+)\r?\n")


def piece_headers(content):
    return {name.decode(): int(value) for name, value in _PIECE_HEADER.findall(content[:4096])}


def pick_dash_format(info):
    candidates = []
    for fmt in info.get("formats") or []:
        protocol = str(fmt.get("protocol") or "")
        vcodec = str(fmt.get("vcodec") or "none")
        if vcodec == "none" or protocol.startswith("m3u8"):
            continue
        if not (fmt.get("fragment_base_url") or fmt.get("url")):
            continue
        height = fmt.get("height") or 0
        candidates.append((vcodec.startswith("avc1"), height <= 720, height if height <= 720 else -height, fmt))
    if not candidates:
        return None
    candidates.sort(key=lambda row: row[:3])
    return candidates[-1][3]


def dash_piece_url(fmt, sq):
    base = fmt.get("fragment_base_url")
    if base:
        return urljoin(base if base.endswith("/") else base + "/", f"sq/{sq}")
    url = fmt["url"]
    if "/videoplayback/" in url and "?" not in url:
        return url.rstrip("/") + f"/sq/{sq}"
    return url + ("&" if "?" in url else "?") + f"sq={sq}"


def read_dash(fmt, session, reader, deadline, report):
    """The live DASH pieces, by number: ask which is newest, then fetch each
    one as it appears."""
    note = report.setdefault("dashNotes", {})
    note["formatKeys"] = sorted(k for k in fmt.keys() if k not in ("http_headers",))
    note["hasFragmentBase"] = bool(fmt.get("fragment_base_url"))
    note["fragmentsListed"] = len(fmt["fragments"]) if isinstance(fmt.get("fragments"), list) else None

    def head_number():
        probes = []
        fragments = fmt.get("fragments") if isinstance(fmt.get("fragments"), list) else None
        if fragments:
            last = fragments[-1]
            probes.append(last.get("url") or urljoin(fmt.get("fragment_base_url") or "", last.get("path") or ""))
        probes.append(fmt.get("fragment_base_url") or fmt.get("url"))
        for address in probes:
            if not address:
                continue
            try:
                response = session.head(address, timeout=15, allow_redirects=True)
            except Exception as error:
                log(f"[dash] could not ask for the newest piece: {type(error).__name__}")
                continue
            names = {k: redact(v)[:60] for k, v in response.headers.items() if k.lower().startswith("x-")}
            note.setdefault("headResponses", []).append({"status": response.status_code, "headers": names})
            value = response.headers.get("X-Head-Seqnum")
            if value and value.isdigit():
                return int(value)
        return None

    sq = head_number()
    log(f"[dash] newest piece number: {sq}; format keys {note['formatKeys']}")
    if sq is None:
        note["outcome"] = "no-head-number"
        return
    misses = 0
    while time.time() < deadline:
        row = {"sq": sq, "noticedAt": round(time.time(), 2)}
        started = time.time()
        try:
            media = session.get(dash_piece_url(fmt, sq), timeout=30)
            status = media.status_code
        except Exception as error:
            reader.failed(row, error)
            misses += 1
            if misses > 30:
                break
            time.sleep(1)
            continue
        if status != 200 or len(media.content) < 1000:
            # Not published yet (or refused). Wait, then look again.
            misses += 1
            if misses in (1, 10, 30):
                log(f"[dash] piece {sq}: HTTP {status}, {len(media.content)} bytes (try {misses})")
            if misses > 40:
                note["outcome"] = f"stopped at piece {sq}: HTTP {status}"
                break
            time.sleep(1)
            continue
        misses = 0
        headers = piece_headers(media.content)
        if len(reader.pieces) < 3:
            row["pieceHeaders"] = headers
            row["responseHeaders"] = {k: redact(v)[:60] for k, v in media.headers.items() if k.lower().startswith("x-")}
        if "Ingestion-Walltime-Us" in headers:
            row["pdt"] = headers["Ingestion-Walltime-Us"] / 1e6
        else:
            row["pdt"] = None
        if "Target-Duration-Us" in headers:
            row["duration"] = headers["Target-Duration-Us"] / 1e6
        if "Stream-Duration-Us" in headers:
            row["streamSeconds"] = headers["Stream-Duration-Us"] / 1e6
        if "Sequence-Number" in headers and headers["Sequence-Number"] != sq:
            row["headerSequenceNumber"] = headers["Sequence-Number"]
        reader.take(row, media.content, ".mp4", started)
        sq += 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--info", required=True, help="yt-dlp -J output for the stream")
    parser.add_argument("--cookies", default=None, help="cookies.txt, sent with playlist and media requests")
    parser.add_argument("--refs-json", required=True)
    parser.add_argument("--minutes", type=float, default=12.0)
    parser.add_argument("--sample-fps", type=float, default=3.0)
    parser.add_argument("--out-dir", default="probe-out")
    parser.add_argument("--crop", default=None,
                        help="Caption box as x,y,w,h. Left out, the engine finds it on the first frame that "
                             "has a white strip, which on a live stream can be something shown before the shiur.")
    parser.add_argument("--no-frames", action="store_true",
                        help="Save no pictures: for a rehearsal on a stream that is not a shiur.")
    args = parser.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    frames_dir = os.path.join(args.out_dir, "frames")
    os.makedirs(frames_dir, exist_ok=True)
    report = {"startedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "outcome": "started"}
    report_path = os.path.join(args.out_dir, "report.json")
    readers = {}

    def save():
        for name, reader in readers.items():
            report[name] = reader.result()
        with open(report_path, "w", encoding="utf-8") as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)

    info = json.load(open(args.info, encoding="utf-8"))
    report["video"] = {key: info.get(key) for key in (
        "id", "title", "is_live", "was_live", "live_status", "release_timestamp", "timestamp", "duration")}
    report["formats"] = describe_formats(info)
    log(f"Video {info.get('id')}: live_status={info.get('live_status')} release_timestamp={info.get('release_timestamp')}")
    hls = pick_format(info)
    dash = pick_dash_format(info)
    describe = lambda fmt: {key: fmt.get(key) for key in ("format_id", "protocol", "vcodec", "height", "width", "fps")} if fmt else None
    report["hlsFormat"], report["dashFormat"] = describe(hls), describe(dash)
    report["cropGiven"] = args.crop
    log(f"HLS format: {json.dumps(report['hlsFormat'])}; DASH format: {json.dumps(report['dashFormat'])}")
    if info.get("live_status") != "is_live":
        report["outcome"] = "not-live"
        save()
        log("The video is not on the air. Setup worked this far; nothing more to measure.")
        return 0
    if hls is None and dash is None:
        report["outcome"] = "no-format"
        save()
        log("yt-dlp listed nothing readable. Formats: " + json.dumps(report["formats"]))
        return 0

    def session_for(fmt):
        session = requests.Session()
        session.headers.update(fmt.get("http_headers") or {})
        if args.cookies and os.path.exists(args.cookies):
            jar = http.cookiejar.MozillaCookieJar(args.cookies)
            try:
                jar.load(ignore_discard=True, ignore_expires=True)
                session.cookies = jar
            except Exception as error:
                log(f"Cookies file could not be read ({type(error).__name__}); going on without it.")
        return session

    refs = json.loads(args.refs_json)
    coa, canon = None, []
    try:
        import cv2  # noqa: F401
        import caption_ocr_align as coa
        canon, segments = coa.load_canonical(refs, args.out_dir)
        log(f"Daf text: {len(segments)} segments, {len(canon)} words for {refs}")
    except Exception as error:
        coa = None
        report["engineError"] = redact(f"{type(error).__name__}: {error}")[:300]
        log(f"The engine could not be set up ({report['engineError']}). Reading the stream anyway.")

    def new_reader(name):
        crop = tuple(int(v) for v in args.crop.split(",")) if args.crop else None
        tracker = FrameTracker(coa, canon, crop) if coa is not None else None
        reader = Reader(name, tracker, canon, args.sample_fps, None if args.no_frames else frames_dir,
                        args.out_dir, save)
        readers[name] = reader
        return reader

    # The main read gets the minutes asked for. When both ways of reading
    # exist, the other one gets a short turn afterwards, so one live shiur
    # answers for both.
    total = args.minutes * 60
    side = min(150.0, total / 3)
    plan = []
    if hls is not None:
        plan.append(("hls", read_hls, hls, total if dash is None else total - side))
        if dash is not None:
            plan.append(("dash", read_dash, dash, side))
    else:
        plan.append(("dash", read_dash, dash, total))
    for name, read, fmt, seconds in plan:
        log(f"---- reading by {name} for {round(seconds)} seconds ----")
        reader = new_reader(name)
        try:
            read(fmt, session_for(fmt), reader, time.time() + seconds, report)
        except Exception as error:
            report[name + "Error"] = redact(f"{type(error).__name__}: {error}")[:300]
            log(f"[{name}] stopped: {report[name + 'Error']}")
        save()

    report["outcome"] = "read" if any(r.result()["piecesRead"] for r in readers.values()) else "could-not-read"
    report["finishedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    save()

    log("---- summary ----")
    log(f"outcome: {report['outcome']}; release_timestamp (YouTube's start time): {info.get('release_timestamp')}")
    for name, reader in readers.items():
        result = reader.result()
        for key in ("outcome", "piecesRead", "pieceErrors", "typicalPieceSeconds", "noticedAfterPieceEnd",
                    "fetchSeconds", "workSecondsPerPiece", "matchLagSeconds", "tracker", "captionBox", "locked",
                    "streamZeroFromPieceNumbers", "streamZeroFromPts", "streamZeroFromStreamDuration", "frameErrors"):
            log(f"[{name}] {key}: {json.dumps(result.get(key), ensure_ascii=False)}")
        for row in result["pieces"][:2]:
            log(f"[{name}] first pieces: {json.dumps({k: v for k, v in row.items()}, ensure_ascii=False)}")
        for event in result["events"][:4] + result["events"][-4:]:
            log(f"[{name}]   match at {event['frameTime']} (+{event['lag']}s): [{event['w0']}-{event['w1']}] "
                f"{event['score']} {event['daf']}")
    for key in ("hlsPlaylist", "dashNotes", "hlsError", "dashError", "engineError"):
        if key in report:
            log(f"{key}: {json.dumps(report[key], ensure_ascii=False)[:1500]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
