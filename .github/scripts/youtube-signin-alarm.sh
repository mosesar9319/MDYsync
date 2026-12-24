#!/usr/bin/env bash
# Tells the repository's owner, once, that YouTube no longer accepts the
# sign-in the sync jobs use (the YOUTUBE_COOKIES secret), and takes the
# notice down once a job gets through again.
#
#   youtube-signin-alarm.sh expired|ok
#
# The notice is a GitHub issue assigned to the owner, so GitHub sends one
# email. Without it an expired sign-in only shows as failed runs: in December
# 2026 every sync failed for six days before anyone noticed.
#
# Needs GH_TOKEN with issues: write, and GITHUB_REPOSITORY.
set -euo pipefail

state="${1:-}"
title="YouTube sign-in expired: live shiurim are not being synced"

open_notices() {
  gh issue list --repo "$GITHUB_REPOSITORY" --state open --limit 200 \
    --json number,title --jq ".[] | select(.title == \"$title\") | .number"
}

case "$state" in
  expired)
    if [ -n "$(open_notices)" ]; then
      echo "The notice is already open."
      exit 0
    fi
    run="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-}"
    body="YouTube turned a sync job away ([this run]($run)): the cookies in the \`YOUTUBE_COOKIES\` secret no longer work.

Until they are renewed, live shiurim are not highlighted. Edited shiurim are still synced from MDY's own server, except one it does not have.

To renew them, on a computer:

1. Open a private (incognito) window and sign in to YouTube with the spare account used for this.
2. In that same tab, open https://www.youtube.com/robots.txt
3. Export the youtube.com cookies as a cookies.txt file with a cookie export extension.
4. Close the private window and do not open that session again. If it stays in use, YouTube replaces the cookies and the exported ones stop working.
5. Under [Settings, Secrets, Actions](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/settings/secrets/actions), edit \`YOUTUBE_COOKIES\` and paste in the whole file.

Do not paste the cookies into this issue: they work like a password.

This closes by itself when a sync job gets through again."
    gh issue create --repo "$GITHUB_REPOSITORY" --title "$title" --body "$body" \
      --assignee "${GITHUB_REPOSITORY_OWNER:-${GITHUB_REPOSITORY%%/*}}"
    ;;
  ok)
    for number in $(open_notices); do
      gh issue close "$number" --repo "$GITHUB_REPOSITORY" --comment "A sync job got through to YouTube again."
    done
    ;;
  *)
    echo "Usage: $0 expired|ok"; exit 2 ;;
esac
