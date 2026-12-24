// Backup for the WebSub push. Every five minutes, on the production
// deploy only (Netlify does not run scheduled functions on previews),
// read the channel's Live-tab RSS and confirm each recent id with
// videos.list. A recording the site already linked is checked the same
// way even after it leaves that feed, which is what starts alignment
// once the length has held. Also renews the hub lease three times a day.
//
// A stream that is on the air gets a live caption reader started for it
// (live-caption-job.yml), once, and again if that reader goes silent.
//
// search.list is not called.

import { pollLive, webSubCallbackFromEnv } from '../../shared/live-publish.mjs';
import { positionsStore, readerLastHeard } from '../../shared/live-positions.mjs';

export default async () => {
  const envGet = (name) => Netlify.env.get(name) || '';
  try {
    const result = await pollLive({
      fetchImpl: fetch,
      token: envGet('GITHUB_DISPATCH_TOKEN'),
      apiKey: envGet('YOUTUBE_API_KEY'),
      verifyToken: envGet('YOUTUBE_WEBSUB_TOKEN'),
      callback: webSubCallbackFromEnv(envGet),
      now: new Date(),
      // Lets the poll start a stream's caption reader again if the one it
      // started has gone silent.
      liveReaderHeardAt: (videoId) => readerLastHeard(positionsStore(), videoId),
    });
    // The function log is the only place a poll that found nothing, or could
    // not read YouTube, can be seen afterwards.
    console.log(JSON.stringify({
      checked: result.checked, dispatched: result.dispatched,
      error: result.error, feedError: result.feedError, uploadsError: result.uploadsError,
    }));
    return Response.json(result);
  } catch (error) {
    console.error(error);
    return Response.json({ error: error.message }, { status: 502 });
  }
};

export const config = {
  schedule: '*/5 * * * *',
};
