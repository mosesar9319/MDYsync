// The play counter: tells DafSync that a shiur was played, and for how long,
// so a maggid's publisher (Mercaz Daf Yomi asked first) can be told how many
// people learn their shiurim here. See /privacy/ for what a visitor is told.
//
// A play is 30 seconds of real listening -- playing through counts, a page
// that was only opened or a drag along the seek bar does not. From then on the
// same row is topped up once a minute, and when the page is left, with the
// seconds spent playing and the furthest point reached. One play is one shiur
// in one tab: a reload, or coming back to the shiur later in the same tab,
// carries on the play it began.
//
// What is sent (record_play, supabase/migrations/20261129200000_shiur_plays.sql
// and 20261224150000_play_audience.sql): which shiur, where it plays from (the
// maggid's own server or YouTube), the counters, the kind of device this is
// (one of seven words: an iPhone, a Windows computer...), and a random number
// this device makes for itself and replaces every month, which only lets
// distinct devices be counted. Nothing says who is listening: no account (a
// signed-in learner's plays are not tied to it), no name, no address. The
// database notes the country the request came from, and nothing finer.
//
// Not counted: a file or link of the visitor's own (only a published shiur
// is), an admin's listening, and a browser driven by a program.
//
// A classic deferred script after app.js, sharing its top-level bindings
// (state, parseDafRef, getCurrentTime, getDuration, isPaused) the way
// learning-tracker.js does.
'use strict';

(() => {
  const TICK_MS = 1000;
  // This much listening is a play.
  const PLAY_SECONDS = 30;
  const REPORT_MS = 60000;
  // A row takes reports for twelve hours; a play older than this starts a new one.
  const CARRY_ON_MS = 11 * 3600 * 1000;
  const PLAYS_KEY = 'dafsync.plays';
  const VIEWER_KEY = 'dafsync.viewer';
  const PAGE = /\/(player|browse|watch)\//.exec(location.pathname)?.[1] || null;

  // The plays of this tab, by video: { id, began, seconds, furthest }.
  const kept = (() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(PLAYS_KEY) || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch { return {}; }
  })();
  function keep(play) {
    kept[play.videoId] = { id: play.id, began: play.began, seconds: Math.floor(play.seconds), furthest: Math.floor(play.furthest) };
    try { sessionStorage.setItem(PLAYS_KEY, JSON.stringify(kept)); } catch { /* private mode: a reload begins a new play */ }
  }

  // The play being counted:
  //   { id, videoId, began, maggid, tractate, daf, language, variant, kind,
  //     source, audio, seconds, furthest, duration, at, wall (the last time
  //     seen, and when), dirty, reportedAt, refused }
  let now = null;

  const randomHex = (bytes) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  function newId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const hex = randomHex(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  // This device's number for this month, or null where nothing can be kept.
  function viewer() {
    const month = new Date().toISOString().slice(0, 7);
    try {
      const saved = JSON.parse(localStorage.getItem(VIEWER_KEY) || 'null');
      if (saved?.month === month && /^[a-f0-9]{16}$/.test(saved.id)) return saved.id;
      const id = randomHex(8);
      localStorage.setItem(VIEWER_KEY, JSON.stringify({ month, id }));
      return id;
    } catch { return null; }
  }

  // What this is being played on, in one of the seven words record_play() keeps.
  // An iPad says it is a Mac; a Mac has no touch screen.
  function deviceKind(nav = navigator) {
    const agent = String(nav.userAgent || '');
    if (/iPhone|iPod/.test(agent)) return 'iphone';
    if (/iPad/.test(agent) || (/Macintosh/.test(agent) && nav.maxTouchPoints > 1)) return 'ipad';
    if (/Android/.test(agent)) return /Mobile/.test(agent) ? 'android_phone' : 'android_tablet';
    if (/Windows/.test(agent)) return 'windows';
    if (/Macintosh|Mac OS X/.test(agent)) return 'mac';
    return 'other';
  }
  // A database that has not yet learned to take the device (PGRST202: no such
  // function with these names) is sent the play without it from then on.
  let sendDevice = true;

  // The published shiur that is on, and where its sound is coming from.
  function shiurOn() {
    const source = state.videoSource;
    if (!PAGE || !source?.videoId || (source.type !== 'youtube' && source.type !== 'lakewood')) return null;
    const own = state.mdyShiur?.videoId === source.videoId ? state.mdyShiur : null;
    const parsed = parseDafRef(own?.ref || state.dafRef);
    if (!parsed) return null;
    let from;
    if (state.playerType === 'html5' && state.mdyPlayback) from = own?.provider === 'lakewood' || source.type === 'lakewood' ? 'lakewood' : 'mdy';
    else if (state.playerType === 'youtube' && source.type === 'youtube') from = 'youtube';
    else return null;
    return {
      videoId: source.videoId,
      maggid: parsed.maggid || 'stefansky',
      tractate: parsed.tractate,
      daf: parsed.daf,
      language: parsed.language === 'he' ? 'he' : 'en',
      variant: parsed.variant === 'chazarah' ? 'chazarah' : 'regular',
      kind: !source.liveBroadcast ? 'recorded' : (source.liveStatus === 'live' || source.liveStatus === 'upcoming' ? 'live' : 'live_replay'),
      source: from,
      audio: from === 'lakewood' || state.mdyPlayback?.quality === 'audio',
    };
  }

  function begin(shiur) {
    const earlier = kept[shiur.videoId];
    const carryOn = earlier && Date.now() - earlier.began < CARRY_ON_MS;
    now = {
      ...shiur,
      id: carryOn ? earlier.id : newId(),
      began: carryOn ? earlier.began : Date.now(),
      seconds: carryOn ? Number(earlier.seconds) || 0 : 0,
      furthest: carryOn ? Number(earlier.furthest) || 0 : 0,
      duration: 0, at: null, wall: 0, dirty: false, reportedAt: null, refused: false,
    };
  }

  // `at` is the clock on the wall in milliseconds (the tests move it by hand).
  function tick(at = performance.now()) {
    const shiur = shiurOn();
    if (!shiur) { report(at); now = null; return; }
    if (!now || now.videoId !== shiur.videoId) { report(at); begin(shiur); }
    // Where it plays from can change under a play (MDY's file to YouTube, video to mp3).
    now.source = shiur.source;
    now.audio = shiur.audio;

    const time = Number(getCurrentTime());
    if (isPaused() || !Number.isFinite(time)) {
      if (now.at !== null) report(at);
      now.at = null;
      return;
    }
    // Playing on from where it was -- not a jump with the seek bar. The page
    // may have slept between two looks (a phone with its screen off), so how
    // far the shiur may have moved goes by the clock on the wall; and what is
    // counted is the wall's seconds, never more than the shiur itself moved
    // at half speed.
    const waited = (at - now.wall) / 1000;
    const moved = now.at === null ? null : time - now.at;
    if (moved !== null && moved > 0 && moved <= waited * 3.2 + 1.5) {
      now.seconds += Math.min(waited, moved * 2 + 1);
      now.dirty = true;
    }
    now.at = time;
    now.wall = at;
    if (now.kind !== 'live') {
      now.furthest = Math.max(now.furthest, time);
      now.duration = Number(getDuration()) || now.duration;
    }
    if (now.seconds >= PLAY_SECONDS && (now.reportedAt === null || at - now.reportedAt >= REPORT_MS)) report(at);
  }

  const auth = () => window.DafSyncAuth;

  function report(at = performance.now()) {
    const play = now;
    if (!play || !play.dirty || play.refused || play.seconds < PLAY_SECONDS) return;
    if (navigator.webdriver || !auth()?.client || auth().isAdmin()) return;
    play.dirty = false;
    play.reportedAt = at;
    keep(play);
    const recorded = play.kind !== 'live';
    const withDevice = sendDevice;
    auth().client.rpc('record_play', {
      ...(withDevice ? { p_device: deviceKind() } : {}),
      p_id: play.id,
      p_maggid: play.maggid,
      p_tractate: play.tractate,
      p_daf: play.daf,
      p_language: play.language,
      p_variant: play.variant,
      p_video_id: play.videoId,
      p_kind: play.kind,
      p_source: play.source,
      p_audio: play.audio,
      p_page: PAGE,
      p_seconds: Math.floor(play.seconds),
      p_furthest: recorded ? Math.floor(play.furthest) : null,
      p_duration: recorded && play.duration > 0 ? Math.round(play.duration) : null,
      p_viewer: viewer(),
    }).then(({ error }) => {
      if (!error) return;
      // Refused as not a play (a shiur the counter does not know): not sent again.
      if (error.code === '22023') { play.refused = true; return; }
      play.dirty = true;
      if (withDevice && error.code === 'PGRST202') { sendDevice = false; report(at); }
    }, () => { play.dirty = true; });
  }

  const timer = setInterval(tick, TICK_MS);
  window.addEventListener('pagehide', () => report());
  document.addEventListener('visibilitychange', () => { if (document.hidden) report(); });
  // For the tests, which stop the timer and move the clock themselves.
  window.dafPlayCounter = { tick, report, timer, play: () => now, deviceKind };
})();
