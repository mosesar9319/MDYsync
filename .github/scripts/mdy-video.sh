#!/usr/bin/env bash
# Gets a Mercaz Daf Yomi shiur's video from MDY's own file server for the
# caption job, when that is the same recording as the YouTube upload.
#
#   mdy-video.sh <output.mp4>
#
# The player plays an edited MDY shiur from this same file (mdy-files.js), and
# it needs no sign-in, so an expired YOUTUBE_COOKIES does not stop the sync.
# Prints what it found, and "source=mdy" or "source=youtube" into
# $GITHUB_OUTPUT. It never fails: on "youtube" the caller downloads from
# YouTube as before.
#
# Used only when the file
#   - is there. A missing file is answered with a web page and status 200, so
#     the content type decides, not the status. MDY's copy goes up within a few
#     minutes of the YouTube upload, on either side of it, so a new upload is
#     waited for a little;
#   - is H.264, which is what OpenCV on the runner can decode;
#   - is as long as the YouTube video, to within 3 seconds, and that video is
#     not a livestream. When YouTube will not say (an expired sign-in), MDY's
#     file is used: it is the file the player plays, and the player checks its
#     length against the sync's before using it.
#
# In: YOUTUBE_URL, REFS_JSON, VARIANT, LANGUAGE, YOUTUBE_COOKIES.
# What YouTube said is kept in $RUNNER_TEMP/yt-dlp-length.log, and the length
# in $RUNNER_TEMP/youtube-length.txt, for the sign-in notice.
set -uo pipefail

out="${1:?output file}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temp="${RUNNER_TEMP:-/tmp}"
tolerance=3
tries="${MDY_VIDEO_TRIES:-5}"
wait_seconds="${MDY_VIDEO_WAIT:-60}"

finish() {
  [ "$1" = "mdy" ] || rm -f "$out"
  echo "source=$1" >> "${GITHUB_OUTPUT:-/dev/null}"
  echo "$2" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
}

# The recording's own daf is in its title.
title=$(curl -sf --max-time 20 "https://www.youtube.com/oembed?format=json&url=$(printf '%s' "$YOUTUBE_URL" | jq -sRr @uri)" \
  | jq -r '.title // empty' 2>/dev/null)
echo "YouTube title: ${title:-unknown}"
url=$(node "$here/../../MDYsync/tools/mdy-audio.mjs" --quality 720 --refs "$REFS_JSON" \
  --variant "${VARIANT:-regular}" --language "${LANGUAGE:-en}" --title "$title")
[ -n "$url" ] || finish youtube "Not a shiur MDY's server keeps; using YouTube."
echo "MDY's copy: $url"

# The YouTube video's length, whether it is a livestream, and when it went up.
seconds="" live="" posted=""
rm -f "$temp/youtube-length.txt"
if [ -n "${YOUTUBE_COOKIES:-}" ]; then
  cookies=$(mktemp)
  printf '%s' "$YOUTUBE_COOKIES" > "$cookies"
  read -r seconds live posted < <(timeout 120 yt-dlp --cookies "$cookies" --remote-components ejs:github \
    --skip-download --ignore-no-formats-error --print "%(duration)s %(live_status)s %(timestamp)s" \
    "$YOUTUBE_URL" 2>"$temp/yt-dlp-length.log" | tail -1)
  rm -f "$cookies"
fi
case "$seconds" in ''|*[!0-9.]*) seconds="" ;; *) echo "$seconds" > "$temp/youtube-length.txt" ;; esac
echo "YouTube: ${seconds:-unknown} seconds, ${live:-unknown} live status"
case "$live" in
  is_live|is_upcoming|post_live|was_live)
    finish youtube "A livestream on YouTube; MDY's edited copy is not that recording. Using YouTube." ;;
esac

# Only an upload from the last two hours, or one of unknown age, is waited for.
case "$posted" in
  ''|*[!0-9]*) ;;
  *) [ $(($(date +%s) - posted)) -lt 7200 ] || tries=1 ;;
esac
found=""
for try in $(seq 1 "$tries"); do
  type=$(curl -sfIL --max-time 30 -o /dev/null -w '%{content_type}' "$url")
  case "$type" in video/*) found=1; break ;; esac
  echo "Not on MDY's server yet (try $try of $tries)."
  [ "$try" = "$tries" ] || sleep "$wait_seconds"
done
[ -n "$found" ] || finish youtube "MDY's server does not have this shiur; using YouTube."

curl -sfL --retry 3 --max-time 1200 -o "$out" "$url" \
  || finish youtube "MDY's copy did not download; using YouTube."
mdy_seconds=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$out" 2>/dev/null)
codec=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$out" 2>/dev/null)
echo "MDY's copy: ${mdy_seconds:-unknown} seconds, ${codec:-unknown codec}, $(stat -c%s "$out") bytes"
[ -n "$mdy_seconds" ] && [ "$codec" = "h264" ] \
  || finish youtube "MDY's copy is not a video this job can read; using YouTube."
if [ -n "$seconds" ]; then
  awk -v a="$mdy_seconds" -v b="$seconds" -v t="$tolerance" 'BEGIN { d = a - b; if (d < 0) d = -d; exit !(d <= t) }' \
    || finish youtube "MDY's copy is a different recording ($mdy_seconds s against YouTube's $seconds s); using YouTube."
else
  echo "YouTube did not say how long its video is."
fi
finish mdy "Read from MDY's own copy of the video."
