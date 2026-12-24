// What partner_report() answers, for the partner dashboard's specs: a week of
// Mercaz Daf Yomi's numbers ending on Sunday 2026-11-29 (Arakhin 12 in the Daf
// Yomi; the masechta began on the 19th). What the database really answers is
// tested in supabase/tests/partner_dashboard.sql.

// Midday in Israel on the 29th.
export const NOW = new Date('2026-11-29T10:00:00Z');
export const TODAY = '2026-11-29';

const shiur = (daf, language, variant, plays, seconds, finished, recorded = plays) => ({
  maggid: 'stefansky', tractate: 'Arakhin', daf, language, variant, plays, seconds, finished, recorded_plays: recorded,
});

export const REPORT = {
  partner: 'mdy',
  from: '2026-11-23',
  to: TODAY,
  today: TODAY,
  first_day: '2026-11-10',
  totals: { plays: 1240, seconds: 1339200, finished: 310, recorded_plays: 1000, devices: 412 },
  previous: { from: '2026-11-16', to: '2026-11-22', plays: 1000, seconds: 1440000, finished: 200, recorded_plays: 900, devices: 400 },
  days: [
    { day: '2026-11-23', plays: 150, seconds: 162000 },
    { day: '2026-11-24', plays: 180, seconds: 194400 },
    { day: '2026-11-25', plays: 210, seconds: 226800 },
    { day: '2026-11-26', plays: 190, seconds: 205200 },
    // Friday and Shabbos.
    { day: '2026-11-27', plays: 90, seconds: 97200 },
    { day: '2026-11-29', plays: 420, seconds: 453600 },
  ],
  splits: {
    kind: { recorded: { plays: 1000, seconds: 1080000 }, live: { plays: 200, seconds: 216000 }, live_replay: { plays: 40, seconds: 43200 } },
    language: { en: { plays: 992, seconds: 1071360 }, he: { plays: 248, seconds: 267840 } },
    variant: { regular: { plays: 1116, seconds: 1300000 }, chazarah: { plays: 124, seconds: 39200 } },
    source: { mdy: { plays: 930, seconds: 1004400 }, youtube: { plays: 310, seconds: 334800 } },
    audio: { video: { plays: 1178, seconds: 1272240 }, audio: { plays: 62, seconds: 66960 } },
  },
  shiurim: [
    shiur(11, 'en', 'regular', 400, 480000, 140),
    shiur(10, 'en', 'regular', 300, 396000, 90),
    shiur(12, 'en', 'regular', 240, 259200, 0, 40),
    shiur(11, 'he', 'regular', 176, 164000, 50),
    shiur(10, 'en', 'chazarah', 124, 40000, 30),
    // One play of 45 seconds, and it reached the end of nothing.
    { maggid: 'stefansky', tractate: 'Temurah', daf: 2, language: 'he', variant: 'regular', plays: 1, seconds: 45, finished: 0, recorded_plays: 1 },
  ],
  live: [
    { video_id: 'liveSunday1', day: '2026-11-29', maggid: 'stefansky', tractate: 'Arakhin', daf: 12, language: 'en', plays: 160, seconds: 172800, peak_viewers: 73 },
    { video_id: 'liveThurs01', day: '2026-11-26', maggid: 'stefansky', tractate: 'Arakhin', daf: 9, language: 'he', plays: 40, seconds: 43200, peak_viewers: 21 },
  ],
  now: { listening: 37, live: [{ video_id: 'liveSunday1', tractate: 'Arakhin', daf: 12, language: 'en', watching: 29 }] },
};

// What partner_audience() answers for the same week: the plays by hour of the
// day (in the zone asked for), by kind of device and by country. What the
// database really answers is tested in supabase/tests/play_audience.sql.
export const AUDIENCE = {
  partner: 'mdy',
  from: '2026-11-23',
  to: TODAY,
  tz: 'America/New_York',
  since: '2026-11-25',
  hours: [
    { hour: 0, plays: 40, seconds: 43200 },
    { hour: 6, plays: 310, seconds: 334800 },
    { hour: 7, plays: 260, seconds: 280800 },
    { hour: 13, plays: 130, seconds: 140400 },
    { hour: 21, plays: 500, seconds: 540000 },
  ],
  devices: {
    iphone: { plays: 520, seconds: 561600 },
    windows: { plays: 310, seconds: 334800 },
    android_phone: { plays: 150, seconds: 162000 },
    mac: { plays: 60, seconds: 64800 },
    unknown: { plays: 200, seconds: 216000 },
  },
  countries: [
    { country: 'US', plays: 700, seconds: 756000 },
    { country: 'IL', plays: 220, seconds: 237600 },
    { country: 'GB', plays: 60, seconds: 64800 },
    { country: 'other', plays: 60, seconds: 64800 },
    { country: 'unknown', plays: 200, seconds: 216000 },
  ],
};

// Answers the dashboard's two database calls from inside the page (the
// supabase stub's control.rpc). `partner` is what my_partner() says; `report`
// what partner_report() says, with the days asked for written into it. Call
// after preparePage().
//
// `audience` is what partner_audience() says, with the zone asked for written
// into it. Left out, the database answers as one that has no such function
// yet does (nothing), and the page shows only what the report holds.
export async function answerPartner(page, { partner = 'mdy', report = REPORT, refuse = null, audience = null } = {}) {
  await page.addInitScript(({ partner, report, refuse, audience }) => {
    const control = window.__DAFSYNC_TEST_CONTROL__;
    control.rpc = {
      ...(control.rpc || {}),
      my_partner: () => ({ data: partner, error: null }),
      partner_report: (params) => {
        const failing = window.__PARTNER_REFUSE__ === undefined ? refuse : window.__PARTNER_REFUSE__;
        if (failing) return { data: null, error: failing };
        return { data: { ...(window.__PARTNER_REPORT__ || report), from: params.p_from, to: params.p_to }, error: null };
      },
      partner_audience: (params) => {
        const said = window.__PARTNER_AUDIENCE__ === undefined ? audience : window.__PARTNER_AUDIENCE__;
        if (!said) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.partner_audience' } };
        if (said.error) return { data: null, error: said.error };
        return { data: { ...said, from: params.p_from, to: params.p_to, tz: said.tz === 'asked' ? params.p_tz : said.tz }, error: null };
      },
    };
  }, { partner, report, refuse, audience });
}
