# Live shiurim (phase 1)

When a Mercaz Daf Yomi English or Hebrew shiur goes live, DafSync links that video for the daf in the title and plays it on the site. The daf is shown underneath. Words are not highlighted. The edited upload, once it exists, is left alone. A second live video does not replace one that is already on the air; of two finished live recordings, the longer one is kept.

Chazarah is not part of this. Other maggidim are not part of this. Nothing here starts the caption or voice alignment jobs. That wait — until YouTube's processed file has a stable length — is phase 2 (`shouldDispatchLiveAlignment` in `shared/live-broadcast.mjs` is the hook, and it returns false).

The hourly Videos-tab sync is unchanged. When the edited upload appears there, it replaces this unlocked live link (phase 3 below).

## What has to be set

On the Netlify site, for production functions:

| Name | Required | What it is |
|---|---|---|
| `YOUTUBE_API_KEY` | yes | A YouTube Data API v3 key. Used only for `videos.list` (`snippet`, `contentDetails`, `liveStreamingDetails`). The poll checks the handful of recent Live-tab ids every five minutes, about one quota unit each time, a few hundred units a day. Do not point this at `search.list`. |
| `GITHUB_DISPATCH_TOKEN` | yes | Already used by the hourly sync. Needs permission to write `video-links/` and `catalog.json` on the `results` branch. |
| `YOUTUBE_WEBSUB_TOKEN` | recommended | A random string. The hub lease renewal sends it as `hub.verify_token`, and the callback rejects a verification that presents a different one. |
| `YOUTUBE_WEBSUB_CALLBACK` | no | Defaults to `$URL/api/youtube-live-webhook`. On production `URL` is the primary domain, so the callback is `https://dafsync.com/api/youtube-live-webhook`. `https://dafsync.netlify.app/api/youtube-live-webhook` still serves the same function, and an existing hub subscription pointed there keeps working until its lease ends. Set this only if the callback should be a host other than Netlify's `URL`. |

`URL` is provided by Netlify. Do not hard-code a secret in the repo.

## One-time: tell YouTube where to push

Scheduled functions run on the published production deploy, not on a deploy preview. After this is merged and the env vars above are set, the poll renews the lease at 04:00, 12:00, and 20:00 UTC. To subscribe immediately instead of waiting for the next window:

```bash
curl -X POST https://pubsubhubbub.appspot.com/subscribe \
  -d "hub.mode=subscribe" \
  -d "hub.topic=https://www.youtube.com/xml/feeds/videos.xml?channel_id=UCKwQa5DB_VR98ac_r-Wyl-g" \
  -d "hub.callback=https://dafsync.com/api/youtube-live-webhook" \
  -d "hub.verify=async" \
  -d "hub.lease_seconds=432000" \
  -d "hub.verify_token=THE_SAME_YOUTUBE_WEBSUB_TOKEN"
```

A `202` from the hub means it accepted the request and will call the callback with `hub.challenge`. The function answers with that challenge as plain text. The Netlify function log for `youtube-live-webhook` is where that shows up.

Do not subscribe a deploy-preview URL. The preview cron does not run, and that callback goes away when the preview does.

The five-minute Live-tab poll does not need the hub (it also lists the channel's newest uploads through the Data API, see "Finding the stream" below). It is the backup if a push is missed. It still needs `YOUTUBE_API_KEY`, because a feed entry is not linked until `videos.list` says the video is a broadcast. That RSS answers 200, 404, and 500 with no pattern, so one miss is retried twice. A finished recording also drops off that feed, so the poll rechecks every catalog row still marked live. That second look is what records the length again and, once it has held for ten minutes, starts alignment. A feed miss no longer skips those rows.

## After the stream ends (phase 2)

The same poll watches a linked live recording once YouTube has set `actualEndTime`. It reads `lengthSeconds` (`contentDetails.duration`). The first reading is stored on the video link as `lengthCheck`. A later reading at least 10 minutes afterwards, within 2 seconds of the first, means the processed file has settled. If `autoSyncNewUploads` is on (the same switch as the hourly sync), one caption-OCR job is dispatched for that video id.

The job downloads the processed file as an ordinary video, without `--live-from-start`. A normal upload still uses `--live-from-start`, which does nothing once the file is already finished.

The alignment is published only at `results/by-video/<id>.json` (Hebrew recordings use the `Hebrew-` prefix). It is not written to `by-ref/`, so it cannot be played against the edited upload. The player, for a live link, reads that by-video file and ignores a by-ref alignment from any other video.

Two gates, either of which leaves the recording on the site with no highlight:

- **Length.** The OpenCV duration of the download (frame count ÷ fps, the same clock the aligner uses) must be within the larger of 30 seconds and 1% of the YouTube length the poll sent. Otherwise the outcome is `rejected-length` and nothing is published. Bekhorot 58a (4440.27s downloaded, 4450s reported) is inside that allowance.
- **Captions.** At least 200 highlighted-caption samples, and at least 20% of the phrases from a real match rather than a guess. The Hebrew Bekhorot 40 live file (`4vSdKjq5P6s`) had 65 samples and 11 of 198 phrases real (6%). The other Bekhorot 39–41 live files that actually read the caption band were at 43–53% real phrases, with hundreds of real words (one English run logged 4,896 samples). The thresholds sit in that gap. There is no voice fallback.

Each job writes `results/live-outcomes/<videoId>.json` with `outcome` of `synced`, `rejected-length`, or `rejected-captions`. After a week, that folder is the tally. A video that already has an outcome, or a `by-video` alignment, or a dispatch from the last 6 hours, is not queued again. Only the recording the site is keeping (the one on the air, or the longest finished one) is queued.

### When the edited shiur is posted (phase 3)

The hourly Videos-tab sync is what sees the edited upload. It matches the live recording by tractate, daf, language, and variant (and maggid, for a channel other than Mercaz). If the live recording has no alignment of its own, the edit takes its place right there: there is no highlight to lose. The normal caption job is started for the edit (`autoSyncNewUploads`, the same switch), and until it is done the edit plays without a highlight.

If phase 2 did sync the live recording, the edit waits for its own alignment first. The sync stores it as `pendingEdit` on the live link and starts its caption job, and the player keeps the live video with that recording's own timestamps. The wait ends when `results/by-video/<edited id>.json` exists, or three hours after the edit was first seen (`EDIT_HOLD_LIMIT_MS`), whichever is first. It used to have no end. In December 2026 YouTube refused the caption job's sign-in for a week, no alignment could appear, and unedited recordings stayed up in place of their edits.

The poll (every five minutes) looks at every daf the catalog still shows as a livestream, however old and whether or not any YouTube feed still lists it, and once the wait is over writes the edited video into the video link and the catalog together. The hourly sync does the same for what it sees. The link no longer has `liveBroadcast`, so a live id cannot take the daf back. The edit's job also writes `by-ref/`, in the same commit as `by-video/`, so the player loads the edit against the edit's timestamps.

A shiur's opening on the previous amud is still sent to the caption job, so that opening can be matched. It is not written as the previous daf's video link. That daf keeps its own recording.

If Mercaz makes the live video private and no edit is known yet, the poll marks the link `liveUnavailable`. The player leaves the embed blank, keeps the daf, and says the edited shiur will show up when its sync is ready. A private id is not linked again. If the edit is known when the live video disappears, the poll swaps straight to it.

### When a caption job fails

A caption job is started once, when an upload is linked. `netlify/functions/retry-missed-syncs.mjs` (hourly) starts it again for uploads of recent dapim, 21 days back to 10 ahead by the Daf Yomi calendar, that still have no `by-video` file. It sends up to three an hour, each video at most every 12 hours and 12 times in all. While none of the recent ones got through it sends one an hour, so a broken job is noticed as fixed within the hour without filling the Actions log. What was tried is in `results/missed-syncs.json`. It covers finished uploads only, and only while `autoSyncNewUploads` is on.

## While the stream is on the air (live captions)

Until the stream is over there is no alignment for it, because the caption job needs the finished file. So that the words are still highlighted as they are read, a reader follows the stream's captions while it is going out.

**The reader.** `.github/workflows/live-caption-job.yml` runs `tools/caption-sync/live_caption_sync.py`. It asks yt-dlp for the stream's HLS playlist (the only format YouTube lists while a stream is live), fetches each five-second piece as it appears, and puts three frames a second through the same caption reading and matching as the caption job (`CaptionTracker` is `process_video`'s loop, one frame at a time; `test_live_caption_sync.py` holds the two to the same answers). It never downloads the whole stream and writes nothing to the `results` branch.

**The clock.** Each place is stamped with the frame's presentation time in the piece, which is what the embedded player reports as `getCurrentTime()` for that frame. Piece number times five seconds is not that clock (it was about three seconds off on the test stream).

**The caption strip.** The caption job's `auto_detect_box` keeps the first box it sees, and on a live stream the first thing on screen is often a clip before the shiur. The reader's `StripFinder` asks for the box on every frame instead, believes a low strip more than half the picture wide only after it has been in the same place three times, and until then reads the place the strip usually is in. (The open sefer on the desk is as low and as flat, but about 36% wide. Until 24 December 2026 the reader could take it for the strip.) When MDY does not show the strip at all there is nothing to read, and nothing is highlighted: the Hebrew Temurah 5 stream of that evening showed it for a few minutes only.

**What is sent.** A short list of rows, `[t, ref, w0, w1]` for "from stream second `t` these words are being read" and `[t]` for "from `t` nothing is highlighted", with `readFrom` and `readTo` (the stretch of the stream the reader has covered). A row is added only when the words change. The whole list is posted to `/api/live-positions` whenever it changes, and every 20 seconds otherwise so the site can tell the reader is still running.

**The site.** `netlify/functions/live-positions.mjs` keeps the list in the `live-positions` Blobs store and serves it at `GET /api/live-positions?v=<videoId>`, cached for a few seconds at the CDN so that every viewer of a stream shares one function call. A write has to carry a GitHub Actions identity token: it must be signed by GitHub, be for this repository, come from `live-caption-job.yml`, and be addressed to the site it is sent to. No secret is stored anywhere for this. The production site accepts only a run from `main`. A numbered deploy preview accepts a run from any branch of this repository and keeps its lists apart from production's.

**The player.** `live-captions.js` runs for a stream that is on the air, or its finished recording, while it has no alignment of its own. It asks for the list every four seconds and, four times a second, shows the row whose time the viewer's own player has reached. A viewer twenty seconds behind the broadcast sees each place twenty seconds after the reader found it, which is when it is said on their screen. A viewer who rewinds sees the places for where they are. If the player gets more than 20 seconds past what the reader has read, the highlight is taken off, not left on an old place. The page shows the paragraphs of every amud the reader was given, since a shiur opens on the previous amud. A tap on words that were already read takes the stream back to the first time they were read (a paragraph in the text view, the word under the finger on the printed page; a word the captions never lit goes to the nearest words of its paragraph that were). A tap on a place the shiur has not reached moves nothing and says so. Once the viewer is more than a minute behind what the reader has read, a "Back to live" button under the banner takes them to where the shiur is now.

**Starting it.** The five-minute poll sends `run-live-caption-job` with the video id and the amudim (the previous amud b and the new daf) when a Mercaz stream is `live` and `autoSyncNewUploads` is on. The link records it as `liveCaptionsDispatchedAt`. Another reader is started only if the first has not been heard from: eight minutes after the start, with nothing received in the last three. The workflow allows one reader per stream at a time. The reader stops when the playlist ends, when YouTube says the stream is over, or after 180 minutes.

**After the stream.** Nothing here changes phase 2. The finished recording is still aligned by the caption job, and once `by-video/<id>.json` exists the player uses that and this script stays off. Until then the recording is highlighted from the live list. The two clocks are the same: on 19 recordings from November and December 2026 the live places and the caption job's agree to the second (the caption job's are shown 1.5 seconds early on purpose). A recording no reader followed stays plain.

**Finding the stream.** The poll reads the Live tab's RSS and, beside it, the channel's newest uploads through the Data API (`playlistItems.list`, one quota unit). On 22 December 2026 the RSS failed for a whole shiur and the stream was linked only after it was over. Each poll writes what it checked, what it started and any error to the function log.

**When yt-dlp cannot read a stream.** The workflow installs the newest yt-dlp, and release 2026.12.6 found no video in live streams for a week. After two "No video formats found" answers in a row the reader installs another one (`SPARE_YTDLP`: the nightly, then a release known to work) and goes on with that.

**When the YouTube sign-in expires.** The reader needs the `YOUTUBE_COOKIES` secret, and so does the caption job for a live recording. (An edited MDY shiur is read from MDY's own server, `.github/scripts/mdy-video.sh`, and needs it only when that copy cannot be used.) When YouTube stops accepting it, `.github/scripts/youtube-signin-alarm.sh` opens one GitHub issue assigned to the owner, with the steps to renew it, and closes it when a job gets through again.

**To try it on a stream by hand:** Actions, "Live caption sync (reads a stream as it airs)", Run workflow, with the video id and the amudim as a JSON list (`["Arakhin 11b","Arakhin 12a","Arakhin 12b"]`). Leave "preview" empty to send to the site, or give a pull request number to send to that pull request's deploy preview. The run's summary says how many frames were placed and how long after the broadcast.

## The first real shiur after this is merged

1. Confirm `autoSyncNewUploads` is on (it is the admin switch already used for new uploads).
2. When the stream ends, wait about 15 minutes. The link's `lengthCheck.firstSeenAt` should be at least 10 minutes old and the next poll should dispatch `run-ocr-job` with `liveRecording: true`.
3. The Actions log for that job should download without `--live-from-start`, then either publish `by-video/<id>.json` or write `live-outcomes/<id>.json` with `rejected-length` or `rejected-captions`.
4. Open that daf. The highlight should follow this recording. It should not follow any other video's timestamps. If the outcome is a rejection, the daf is on screen and nothing is highlighted.
5. When the edited upload appears, the link should gain `pendingEdit` and stay on the live video (if step 3 was a rejection, it should change to the edit at once). A normal (not `liveRecording`) caption job should start for the edit. The previous daf's link should not change.
6. After that job publishes `by-video/<edited id>.json`, the next poll should point the link and the catalog at the edit, with no `liveBroadcast` flag. Opening the daf then plays the edit, highlighted from the edit's own timestamps. The live id should not come back, including after Mercaz makes it private. If the live video is taken down first, the page should show the daf and a short note instead of a broken player.
