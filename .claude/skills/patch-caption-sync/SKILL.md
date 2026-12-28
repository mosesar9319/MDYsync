---
name: patch-caption-sync
description: Smooth an MDY caption sync ("patch the captions of Arachin 11", "smooth today's MDY shiur", or a run started with a shiur's video id). Reads the shiur's saved transcript, answers where each highlighted phrase really starts and where the never-highlighted words are read, checks the answers, and publishes them through the caption-patch workflow. No API credits, no ElevenLabs credits, no pull request.
---

# Smooth a caption sync

A caption sync (Mercaz Daf Yomi's shiurim) is read off the screen: it records when
each phrase was highlighted. A person sets that highlight while the shiur goes out.
He is a second or two behind the Rabbi, now and then he drifts, and words the Rabbi
reads quickly are never highlighted at all. You fix that by reading a transcript of
the shiur and saying, for each phrase, at which heard word the Rabbi starts it, and
for each run of words never highlighted, which heard words are his reading of it.

This is not the voice patch (`patch-voice-sync`). That one fills holes in a sync made
by listening. This one moves and adds to a sync made from captions, and leaves every
phrase it is not sure of exactly where the captions put it.

Everything runs from the shiur's saved transcript. Nothing is transcribed, and nothing
in the repository's code changes.

## Rules

- Do only what is written here. If a step fails and the fix is not obvious and small,
  stop and report what happened. Do not improvise another route.
- Never open a pull request, never push to any branch, never edit code. The only
  outward action is starting the `caption-patch.yml` workflow.
- **Publish only if the person asking said to publish.** Otherwise start the workflow
  with `publish` unticked, which only reports, and say what it would do.
- A confident wrong answer is worse than none. A phrase you do not answer stays where
  the captions put it, which is usually within a few seconds. Leave out anything you
  do not believe.
- Do not write a model name or id in any file or workflow input (the answers file's
  `answeredBy` says "Claude, in a Claude Code session").
- A shiur that already has `caption-patch-answers/<video id>.json` on the results
  branch is done. Do it again only when the person asking says to.
- A finished live recording is replaced by its edited upload within a day. Patch one
  only when asked to by name.

## 1. Which shiur

- Asked for a shiur by name: find its video id from the daf's published sync on the
  results branch (`by-ref/<Tractate>-<daf><amud>.json`, or `by-ref/Hebrew-...` for the
  Hebrew shiur; the file's `videoId`).
- Given a video id: use it only if it is 11 characters of letters, digits, `_` or
  `-`; otherwise stop and report.
- Started with no shiur named: step 2's `list` shows every caption shiur with a
  transcript and no answers yet. Do each, oldest first. If the list is empty, report
  "nothing to patch" and stop.

A shiur with no transcript cannot be patched. `caption-transcript.yml` makes one
(about two hours for an hour of shiur); say so and stop, unless you were asked to
start it.

## 2. Set up

Work in your scratch directory (called `$W` here), never inside the repository. The
script needs nothing installed.

```bash
git fetch origin results && git worktree add --detach $W/results origin/results
node MDYsync/tools/apply-manual-syncs.mjs --results $W/results --undo
cd MDYsync/tools/caption-sync
python3 caption_patch.py list --results $W/results
```

The `--undo` line takes out words synced by hand on the sync dashboard, in your
checkout only, so the phrases are numbered as the workflow numbers them. The workflow
puts those words back.

## 3. Write the questions

```bash
python3 caption_patch.py questions --results $W/results --video-id=<id> --out $W/<id>
```

It prints how many phrases and how many never-highlighted runs the shiur has, and how
many lines `heard.txt` is.

## 4. Answer

Read `$W/<id>/INSTRUCTIONS.md` in full, then all of `$W/<id>/heard.txt`, in parts
(it is about 1,300 lines; every part must be read, in order). Write
`$W/<id>/answers.json` in the form INSTRUCTIONS.md gives, with `"shiur"` (for example
"MDY English, Arachin 11") and `"answeredBy": "Claude, in a Claude Code session"`
beside `schema` and `videoId`.

Work only from heard.txt and your own knowledge of the Gemara and of how it is read
aloud. Go through the shiur in order and answer as you read: the Rabbi reads a
phrase, explains it, and reads the next, so each phrase's reading is found after the
one before it. For each answer, the `why` says in a few words what in the transcript
is his saying of those words.

## 5. Check

```bash
python3 caption_patch.py check --results $W/results --video-id=<id> --out $W/<id>
```

It patches the sync with your answers and prints a report. Go on only if
`"ok": true`. Read `refused`: an answer refused as "out of order" or "further than a
start may move it" is usually a wrong heard number, so look at that phrase again
and correct or remove it, then check again. `startsHeld` counts answers that were
kept but held back by a neighbour you did not answer; that is fine.

## 6. Publish

Start the workflow `caption-patch.yml` on `main` (GitHub tools: run a workflow) with
these inputs:

| input | value |
|---|---|
| `video_id` | the id |
| `answers` | the whole content of `$W/<id>/answers-input.txt`, exactly |
| `publish` | `true` if you may publish (see the rules), otherwise `false` |
| `restore` | `false` |

It keeps the answers and the plain caption sync on the results branch and puts the
patched sync where the plain one was published.

To undo a patch, start the same workflow with `video_id`, `publish` `true` and
`restore` `true`: the plain caption sync is put back.

## 7. Confirm and report

Wait for the workflow (a minute or two) and read its summary. If you published,
`git fetch origin results` and check that the shiur's `by-video` file has
`captionPatch` with the counts the check printed.

Report, in plain language: the shiur; how many phrases there were and how many
starts were used; how many of those moved the highlight by more than a second, and
which way; how many never-highlighted words were placed, out of how many; how many
answers were refused and why; whether it was published or only reported; and
anything that went wrong.
