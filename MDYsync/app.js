'use strict';

// How tall a region (as a fraction of the aligned page) counts as "the
// header" for Daf Scan's identification step. Declared here, ahead of
// `state` below, because state.scanHeaderBandFraction needs the default at
// module-init time -- the rest of the scan feature (constants, camera view,
// confirmScan) lives much further down with everything else it's used by.
// See scan-daf-page.mjs's resolveHeaderBandFraction for the server-side
// half of this and why MIN/MAX exist: a real misidentification bug
// (Chullin 101a misread as 86a) was traced directly to a too-wide crop
// reaching into body text, which is exactly what a value above MAX would
// reintroduce.
const SCAN_HEADER_BAND_FRACTION_DEFAULT = 0.05;
const SCAN_HEADER_BAND_FRACTION_MIN = 0.02;
const SCAN_HEADER_BAND_FRACTION_MAX = 0.08;

// The maggidei shiur whose channels the site follows (shared/maggidim.mjs --
// hand-mirrored, and tests/functions/maggidim.test.mjs checks the two agree).
// Mercaz Daf Yomi is the default and has no marker or key prefix; another
// maggid's reading carries a "(Bornstein)" marker on its ref and a "Bornstein-"
// key prefix, composed right after "Voice-", so a daf can have a recording
// from each without anything colliding.
const MAGGIDIM = [
  { id: 'stefansky', keyPrefix: '', marker: '' },
  { id: 'bornstein', keyPrefix: 'Bornstein-', marker: 'Bornstein' },
];
const maggidKeyPrefix = (id) => MAGGIDIM.find((m) => m.id === id)?.keyPrefix || '';
const maggidMarkerSuffix = (id) => {
  const marker = MAGGIDIM.find((m) => m.id === id)?.marker;
  return marker ? ` (${marker})` : '';
};

const state = {
  dafRef: '',
  dafLoads: 0,
  // Every seek(), and those that are not a load's own seek(0).
  seekCount: 0,
  deliberateSeeks: 0,
  segments: [],
  activeIndex: 0,
  // Holds the time a seek asked for until the player reports it. YouTube's
  // getCurrentTime() keeps returning the pre-seek time for a short stretch;
  // reading that stale value back is what snapped the highlight (and the
  // scrubber) onto the phrase the reader had just left.
  pendingSeek: null,
  // A seek issued before the YouTube player can honor seekTo. Flushed from
  // onReady / the already-built-player path instead of being dropped.
  queuedSeek: null,
  // Set by a phrase tap so the highlight stays on the tapped phrase while
  // the playhead sits slightly before its start (and across a shared start
  // time). Cleared once playback reaches the next distinct phrase.
  phrasePin: null,
  lastObservedTime: null,
  youtubePolling: false,
  objectUrl: null,
  seeking: false,
  toastTimer: null,
  playerType: 'html5',
  videoSource: null,
  // An MDY shiur playing from MDY's own server instead of YouTube (see
  // mdy-files.js). state.videoSource stays the YouTube source -- every
  // alignment and saved link is keyed by its videoId -- and this says what is
  // actually in the <video>: { url, quality, videoId, ref, expected, checked }.
  mdyPlayback: null,
  // The MDY shiur on screen, whichever player it is in -- what the "Play from"
  // control offers to switch: { parsed, options, ref, videoId }, or null.
  mdyShiur: null,
  // Recordings whose MDY file was turned away this visit (videoId -> 'missing' |
  // 'different'), and ones played from MDY's server even though they differ
  // because YouTube would not load either.
  mdyTurnedAway: new Map(),
  mdyAcceptMismatch: new Set(),
  // The video quality to return to from "Listen to audio only".
  mdyVideoQuality: null,
  youtubePlayer: null,
  youtubeApiPromise: null,
  youtubeReady: false,
  youtubeState: -1,
  youtubePollTimer: null,
  // The reader's play/pause intent, separate from YouTube's live state.
  // Buffering (3), cued (5) and unstarted (-1) are not "paused": treating
  // them that way made the Play button look dead and a second click just
  // call playVideo() again. wantPlaying stays true until playback actually
  // starts or the reader cancels.
  wantPlaying: false,
  playStallTimer: null,
  playRetryUsed: false,
  ytErrTimer: null,
  // Mute UI source of truth. youtubePlayer.isMuted() stays stale until the
  // next player message, so reading it immediately after mute() mislabels
  // the button.
  muted: false,
  pausedFrameRefresh: 0,
  // Hold the Vilna PDF raster while a YouTube player is still being cued,
  // so the first play isn't competing with that download.
  deferVilnaRaster: false,
  usingDefaultAlignment: true,
  // A Mercaz livestream (or its just-finished recording) with no alignment
  // of its own. The daf stays on screen and nothing is highlighted.
  // Same rule as shouldHighlightWords() in shared/live-broadcast.mjs.
  livePlainDaf: false,
  // A shiur with no sync of its own (see unsyncedDafShown): the daf is shown
  // without a highlight, and a tap says so instead of seeking.
  unsyncedDaf: false,
  editingIndex: 0,
  phraseEditMode: false,
  vilnaMarkMode: false,
  // Admin diagnostic toggle -- see renderVilnaUnmatchedWords.
  showUnmatchedWords: false,
  // Reader-facing (not admin-only, unlike vilnaMarkMode above): lets a
  // signed-in reader select a continuous range of words on the printed page
  // -- freely across phrase-alignment/segment boundaries, aligned or
  // unaligned, even on a daf with no alignment at all -- to act on via the
  // right-click/long-press context menu (add a note, highlight, copy, look
  // up, flag, search), instead of clicking a word seeking the video. See
  // toggleVilnaSelectTextMode. { anchorIndex, runs } while a range is
  // selected; null when nothing is selected. anchorIndex is the reading-
  // order position (see vilnaReadingOrder) of the word the drag/first tap
  // started on -- fixed for the life of one selection, so dragging back
  // past it correctly shrinks/reverses the range instead of only ever
  // growing. runs is the same anchorIndex..current-index span, collapsed
  // into contiguous per-ref { ref, start, end } triples in reading order
  // (see groupBoxesIntoRuns) -- one run when the selection never leaves its
  // starting ref (the only shape this ever produced before this generalized
  // beyond one ref), more when it crosses into another paragraph.
  vilnaSelectTextMode: false,
  textSelection: null,
  // Rebuilt on each Vilna page load, but only while select-text mode is (or
  // becomes) active -- see renderVilnaSelectTextWordTargets -- so a reader
  // who never opens it never pays for the extra one-div-per-word DOM.
  selectTextWordTargetsKey: null,
  // Snapshot of segments/editingIndex from when mark mode was turned on (or
  // the last explicit Save) -- what "Discard changes" (see
  // discardVilnaMarkChanges) reverts to. Serialized JSON, not a live
  // object, so later mutations to state.segments can never silently corrupt
  // the very thing meant to undo them.
  vilnaMarkCheckpoint: null,
  alignmentStatus: 'placeholder',
  currentProjectId: null,
  wordTimeline: [],
  lastManualScrollAt: 0,
  alignmentDuration: 0,
  vilnaPageKey: null,
  // The amud actually on screen. Playback does not assign this from the
  // phrase that happens to be active this instant — see noteVilnaFollow.
  vilnaFollowKey: null,
  vilnaFollowCandidate: null,
  vilnaFollowCount: 0,
  vilnaFollowSince: 0,
  vilnaFollowPhrase: -1,
  statusHoldText: '',
  statusHoldUntil: 0,
  dafWindowAnchor: 0,
  vilnaPageMap: null,
  vilnaPagePollTimer: null,
  vilnaOverlayKey: '',
  vilnaPageLoadingKey: null,
  // Phrase boundaries for the Daf browser's tap-to-play regions when no
  // video is loaded at all -- see ensureVilnaPageSegments's own comment.
  vilnaFallbackSegments: [],
  vilnaFallbackSegmentsKey: null,
  // Live word-highlight-during-playback for the scanned photo -- the same
  // idea as vilnaOverlayKey above (a dedup key so the highlight doesn't
  // rebuild on every playback tick). updateScanOverlay draws merged
  // per-line bars into #scanActiveOverlay, the same
  // groupBoxesIntoLineRects/appendLineRects pass updateVilnaOverlay uses for
  // #vilnaActiveOverlay -- #scanWordOverlay's own .scan-phrase-box elements
  // stay pure click targets (tap a phrase to jump the video to its start),
  // the same split as .vilna-phrase-box vs .vilna-active-rect, and grouped
  // by segment the same way renderVilnaWordBoxes groups .vilna-phrase-box --
  // see renderScanMatch. scanPageMap is a stable { wordBoxes } wrapper
  // around scanWordBoxes so pageLinePitch's WeakMap cache actually hits
  // across repaints, instead of every call building a fresh object that can
  // never be found again.
  scanOverlayKey: '',
  scanWordBoxes: null,
  scanPageMap: null,
  // A scanned page can't tell which amud it shows (see scan-daf-page.mjs's
  // own KNOWN v1 LIMITATION) -- the server now projects word positions for
  // BOTH amudim of the matched daf when b's page data exists at all
  // (scanWordBoxesB stays null otherwise, which is also what hides
  // #scanAmudToggle -- see updateScanAmudToggle), so switchScanAmud can
  // flip between them with no extra round trip. scanTractate/scanDaf are
  // the plain daf identity (no amud suffix) the toggle rebuilds a ref from;
  // scanAmud is which one is currently shown, defaulting to 'a' same as
  // before this existed.
  scanWordBoxesA: null,
  scanWordBoxesB: null,
  scanTractate: null,
  scanDaf: null,
  scanAmud: 'a',
  // The exact ref (with whatever "(Chazarah Daf)"/"(Hebrew)" suffix is
  // currently chosen) the scan-result video picker last loaded -- the
  // single source of truth tapScannedWord compares state.dafRef against to
  // decide whether it needs to (re)load a video. Deliberately NOT just the
  // raw scanned daf ref (result.ref, always the plain unsuffixed form):
  // once the reader picks a non-default combo, state.dafRef itself carries
  // that suffix (loadDaf stores canonicalDafRef's output, which preserves
  // it), so comparing against the plain ref would treat every subsequent
  // word tap as "wrong video loaded" and silently revert to the default
  // combo on every tap.
  scanSelectedRef: null,
  videoOverlayEnabled: false,
  videoOverlayMode: 'full',
  videoOverlayOpacity: 0.5,
  videoOverlayOpacityTarget: 'both',
  videoOverlayIdleMode: 'dim',
  videoOverlayZoom: 1,
  videoOverlayPanX: 0,
  videoOverlayPanY: 0,
  // Player-page Reading Mode: the inverse of videoOverlayEnabled. The same
  // live #videoFrame is temporarily moved over the printed Vilna page, so
  // these values only describe that shell (follow/size/position), never a
  // second media player or a second playback clock.
  readingModeEnabled: false,
  readingVideoFollow: true,
  readingVideoWidth: null,
  readingVideoX: null,
  readingVideoY: null,
  readingModePreviousOverlayEnabled: false,
  // Unified viewing-mode system. 'standard' is the plain pre-Split-View
  // .watch-layout/.workspace grid (still what a page shows before this
  // feature's own init code runs); 'split' is the new upgraded version of
  // that same side-by-side idea (draggable divider, focus mode, video
  // pinch-zoom) and is the mode every page actually starts in once
  // initSplitView() runs -- see loadSplitViewPreferences(). readingModeEnabled
  // and videoOverlayEnabled above remain each existing mode's own real on/off
  // flag, read everywhere they always were; viewerMode is a layer on top that
  // setViewerMode() keeps pointed at whichever ONE of the three is active, so
  // there is one authoritative answer to "which mode is this" instead of three
  // booleans that could disagree.
  viewerMode: 'standard',
  splitViewEnabled: false,
  // 'side-by-side' (video left, daf right) or 'stacked' (video above daf).
  splitViewLayout: 'side-by-side',
  // True once the reader has explicitly chosen a layout (via the Split View
  // toolbar's own side-by-side/stacked toggle) -- see applySplitViewDefaultLayout,
  // which only picks a viewport-based default while this stays false.
  splitViewLayoutExplicit: false,
  // Fraction (0-1) of the split container the VIDEO pane occupies along the
  // split axis. Null means "use the mode's own default" (0.5 side-by-side;
  // stacked, a pane exactly as tall as the full-width picture) -- see
  // splitViewRatioOrDefault().
  splitViewRatio: null,
  // The divider position each layout last had, so a phone rotated to
  // landscape and back gets its portrait divider back (and vice versa)
  // instead of one shared fraction that means different things per axis.
  splitViewRatios: {},
  // 'start' (video left/top, the default) or 'end' (swapped).
  splitViewVideoPosition: 'start',
  // Pinch/pan/wheel zoom on the video pane's own picture while in Split View
  // -- a dedicated gesture surface over #videoFrame, the same general pattern
  // Reading Mode's own pinch surface uses (see readingVideoPinchSurface), but
  // deliberately a SEPARATE state/surface: Reading Mode's pinch keeps resizing
  // the mini-player exactly as before, and is never repurposed here.
  splitVideoZoom: 1,
  splitVideoPanX: 0,
  splitVideoPanY: 0,
  vilnaPageZoom: 1,
  vilnaPageAlign: 'center',
  vilnaZoomFit: null,
  vilnaPdfPage: null,
  vilnaPdfContainerWidth: 0,
  vilnaZoomRerenderTimer: null,
  // A dedicated, higher-resolution rasterization of the same PDF page, used
  // only as the video overlay's crop/zoom source -- see updateVideoOverlay
  // and renderVilnaOverlaySource. Keyed the same way vilnaPageKey is, plus
  // the overlay's own display width, so a stale one (still rendering, or
  // left over from a page/size the reader has since moved on from) is never
  // drawn onto the wrong page.
  vilnaOverlaySourceCanvas: null,
  vilnaOverlaySourceKey: '',
  vilnaOverlaySourceRenderingKey: '',
  voiceCorrectionBaseline: null,
  // A voice sync placed on one straight path (voice_align.py, November 2026):
  // every phrase in it is the maggid reading, so Vaater lands on each one.
  straightPathSync: false,
  // Which synced-alignment methods actually have a published result for the
  // daf currently on screen (raw alignment data or null per method), and
  // which one is driving the daf text/highlighting right now -- see
  // switchSyncMethod()/updateSyncMethodSwitchUi(). Both null means neither
  // a caption-OCR nor a voice-recognition sync exists yet for this daf.
  availableSyncMethods: { ocr: null, voice: null },
  // Another maggid's id (see MAGGIDIM) while a reading of their video is open;
  // null for the default, Mercaz Daf Yomi. Carried into every ref the daf picker
  // and the sync dialog build, so moving around keeps to the same maggid.
  maggid: null,
  // The numbered test runs of the video on screen, when it is a test shiur
  // (see refreshTestRuns): { videoId, runs: [...], activeId } or null.
  testRuns: null,
  // The published sync that is up, when it has words synced by hand in it
  // (studio/sync/, its manualSync block), else null. See shownTestRun.
  handSync: null,
  activeSyncMethod: null,
  // Admin-set per-ref overrides of which method is the default for readers
  // (results/settings.json's preferredSyncMethod, keyed by ref) -- see
  // loadDaf()'s dual-fetch and the "Set as default" admin-only control
  // wired in updateSyncMethodSwitchUi(). Empty object, not null, when
  // nothing's been set, so a plain [state.dafRef] lookup never throws.
  syncMethodSettings: {},
  // Camera-scan feature (see scan-daf-page.mjs) -- scanImageWidth/Height
  // are the actual pixel dimensions of the (possibly downscaled) captured
  // photo; scanCorners are the four page-corner points the reader drags
  // into place, each stored as [xFraction, yFraction] of that photo (0-1),
  // in [top-left, top-right, bottom-right, bottom-left] order.
  scanPhotoDataUrl: null,
  scanImageWidth: 0,
  scanImageHeight: 0,
  scanCorners: null,
  scanDraggingCorner: null,
  // The widest photo available for THIS scan attempt -- a live-camera
  // shutter capture crops tightly to the cutout with no slack around it
  // (see captureScanPhotoFromCamera), so if that framing turns out to have
  // missed the header, there is no pixel data left to recover from; a
  // library-picked photo is downscaled but never pre-cropped. Either way,
  // this is what "Reposition photo" (shown after a failed match) reopens in
  // the same pinch/pan crop UI -- see showScanCameraPhotoCrop and
  // handleScanRepositionButton -- so a bad framing can be corrected without
  // a full retake.
  scanWidePhotoDataUrl: null,
  // True once the reader has grabbed a corner handle themselves -- guards
  // applyLateDetectionIfStillUseful() below from overwriting a manual
  // correction with a slower automatic result that only shows up after they've
  // already started fixing it by hand.
  scanCornersManuallyEdited: false,
  // Live-adjustable copy of SCAN_HEADER_BAND_FRACTION_DEFAULT -- starts at
  // the default and only ever changes via the debug slider (see
  // renderScanDebugControls), which only exists at all behind ?debugScan=1.
  // Ordinary users never see or touch this; it's a testing knob, not a
  // preference (see the slider's own comment for why this isn't a normal
  // setting).
  scanHeaderBandFraction: SCAN_HEADER_BAND_FRACTION_DEFAULT,
  // Set true only by scan-live.js's own "Use photo scan instead" fallback
  // link -- once a reader opts into the legacy guided-capture flow for this
  // session, re-opening the Scan tab (e.g. switching to Text and back)
  // respects that choice instead of dropping them back into the live
  // scanner every time. Never set anywhere else; a fresh page load always
  // starts back at false (live scanner first), same as every other reader.
  scanUseLegacyFlow: false,
  // Pinch/pan zoom on the synced result photo (see wireScanResultZoom) --
  // a plain CSS transform on #scanResultZoom (translate in wrap-relative
  // px, then scale), reset to identity each time a fresh photo is shown.
  scanResultZoom: 1,
  scanResultPanX: 0,
  scanResultPanY: 0,
  // Daf browser (browse/index.html) -- browseMode is detected below from
  // <body data-page="browse">, not set by a separate script, since app.js
  // is one big deferred script with no mid-file hook another script tag
  // could use to inject state between this declaration and the code further
  // down that reads it. Every other page (player, studio, watch) has no
  // such marker, so this stays false there and today's video-driven
  // behavior is untouched. browsePageRef (a picker-built ref, same shape as
  // dafPickerRef()'s output) drives which page currentVilnaPageKey()
  // resolves to when set, standing in for the "currently playing video's
  // segment" that page normally reads instead.
  browseMode: document.body.dataset.page === 'browse',
  browsePageRef: null,
  // Where the printed page's word positions stand, for the page last asked for:
  // { ref, status: 'loading' | 'ready' | 'preparing' | 'unavailable' } -- 'preparing'
  // while the on-demand OCR job for a page with no map yet is being polled for,
  // 'unavailable' if that job could not be started or never finished (3 minutes).
  vilnaPageMapStatus: null,
  // { "<Tractate>": Set(daf) } of dapim with a linked video; see ensureVideoCatalogLoaded.
  videoDapim: null,
  // Live follow (live-follow.js, the Interactive Daf page's "Live follow"
  // mode): while { active: true, activeIndex }, the daf's position comes from
  // what is being heard (or from a video's own transcript), not from a
  // recording's clock -- findSegmentAt answers with activeIndex, and the
  // segments are the daf's paragraphs, with the active one's w0/w1 narrowed
  // to the words being read. Every view that follows the active segment
  // (text, printed page, daf-on-video, video-on-daf) then follows the reading
  // with no other change. Null everywhere else, where none of the hooks below
  // do anything.
  liveFollow: null,
  // Live captions (live-captions.js): a Mercaz stream that is on the air,
  // with a reader following its captions as it goes out. While
  // { activeIndex, spans }, the daf's position comes from that reader's list
  // looked up by the player's clock: findSegmentAt answers with activeIndex,
  // and the segments are the paragraphs of the dapim the shiur covers, the
  // active one's w0/w1 narrowed to the words being read. Null everywhere
  // else, where none of its hooks do anything.
  liveCaptions: null,
  // Set by loadDaf() when the NEXT daf's own recording reviews the tail of
  // the one just loaded as its lead-in -- see seekToVilnaWord's own comment
  // for why a boundary word tap should redirect there instead of seeking
  // within the current (earlier) video. Null whenever the next daf's video
  // is the same recording, doesn't exist yet, or doesn't reach back this far.
  forwardAlignment: null,
  // Daf browser only -- fetched once from list-synced-dapim.mjs (see
  // loadTalmudIndex()), { "<Tractate>": { "<daf><amud>": ["regularEn",...] } }.
  // loadTalmudIndex() awaits that fetch before building either picker, so
  // this is never actually null by the time refreshDafPickerOptions reads it.
  syncedDapim: null,
};

const AUTO_SCROLL_RESUME_MS = 4000;
// A tap lands a little before the phrase so the reader hears its opening,
// and the highlight is pinned to that phrase until playback catches up.
const PHRASE_SEEK_LEAD = 0.4;
// After a phrase's own end, a real phrase keeps the highlight ahead of any
// estimated row for this long. Either way the highlight then stays on the
// latest phrase until the next one begins: it never goes dark between
// phrases, however long the maggid explains (asked for on Bechoros 58).
const GAP_IDLE_AFTER_END = 3;
// A one- or two-second silence is not a new place in the shiur. The status
// line keeps the last amud until the gap has lasted this long.
const STATUS_GAP_HOLD_S = 4;
// The Vilna page turns only once a different amud has been the phrase for
// two real phrases, or for this long without a break. One estimated blip,
// or a gap, does not turn it.
const VILNA_FOLLOW_HOLD_S = 3.5;
const MIN_ESTIMATED_VISIBLE = 0.8;

const $ = (id) => document.getElementById(id);
const htmlVideo = $('video');
const youtubeHost = $('youtubePlayerHost');
const scrubber = $('scrubber');
// Kept as (now single-element) arrays rather than rewritten to plain
// element references -- .player-controls/.scrubber-wrap used to carry a
// second "inline" copy of each of these (the only one reachable in native
// fullscreen, back when this bar sat below the video instead of docked
// inside .video-frame itself, see the HTML comment there), and every call
// site below already loops over the group rather than assuming exactly one
// element. Now that there's only ever one of each, .filter(Boolean) still
// does the right thing with zero behavior change.
const scrubberEls = [scrubber].filter(Boolean);
const volumeSliderEls = [$('volumeSlider')].filter(Boolean);
const muteButtonEls = [$('muteButton')].filter(Boolean);
const vaaterButtonEls = [$('vaaterButton')].filter(Boolean);
const dafPage = $('dafPage');
const editor = $('editor');
const editorBody = $('editorBody');

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
}

// Whole seconds (formatTime) reads fine for a scrubber/current-time display,
// but the alignment editor's nudge buttons move a segment by as little as
// 0.1s -- flooring that away would make the fine nudge look like it did
// nothing. Only used there.
function formatTimePrecise(seconds) {
  if (!Number.isFinite(seconds)) return '0:00.0';
  const total = Math.max(0, seconds);
  const minutes = Math.floor(total / 60);
  const secs = total - minutes * 60;
  return `${minutes}:${secs.toFixed(1).padStart(4, '0')}`;
}

function showToast(message, type = 'normal') {
  // In the reader's language, and a ref in a message is shown with the
  // masechta's display name (Eruchin; ערכין in Hebrew).
  message = T(String(message));
  message = READER_HE
    ? message.replace(/\b([A-Z][A-Za-z]*(?: [A-Z][a-z]+)?)\s+(\d{1,3})([ab])?\b/g,
      (all, name, daf, amud) => I18N.dafHebrew(name, Number(daf), amud || '') || all)
    : message.replace(/\b([A-Z][A-Za-z]*)(?=\s+\d)/g, (name) => displayTractate(name));
  const toast = $('toast');
  // A toast fired while a <dialog> is open (e.g. a sync-dialog validation
  // error -- "Sync from YouTube" clicked with the video not among the
  // channel's recent uploads, say) would otherwise render invisibly behind
  // that dialog: an open <dialog> paints in the browser's top layer, which
  // sits above all regular content regardless of z-index, and .toast is
  // just a regular fixed-position element. Re-parenting it into the open
  // dialog puts it in that same top-layer stacking context so it's
  // actually visible; parking it back under <body> once nothing's open
  // keeps the normal (non-dialog) case working exactly as before.
  const openDialog = document.querySelector('dialog[open]');
  const targetParent = openDialog || document.body;
  if (toast.parentElement !== targetParent) targetParent.appendChild(toast);
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.classList.toggle('error', type === 'error');
  toast.classList.add('show');
  // Reported directly: a fixed 3.2s was fine for a short confirmation
  // ("Restored the saved sync for Chullin 120a.") but nowhere near enough
  // to actually read a longer error message (the video-load failure toast
  // now runs 200+ characters with the ad-blocker/network guidance in it)
  // before it vanished. Scaled to roughly reading speed instead of a flat
  // duration, floored at the old 3200ms so short toasts aren't slowed
  // down, capped at 12s so a very long message doesn't linger indefinitely.
  const duration = Math.min(12000, Math.max(3200, 1200 + message.length * 60));
  state.toastTimer = setTimeout(() => toast.classList.remove('show'), duration);
}


function statusLabel(status) {
  const labels = {
    placeholder: 'Needs alignment',
    'in-progress': 'Alignment in progress',
    complete: 'Aligned draft'
  };
  return labels[status] || 'Needs alignment';
}

function updateAlignmentStatus(status = state.alignmentStatus) {
  state.alignmentStatus = status;
  const badge = $('alignmentStatus');
  if (!badge) return;
  badge.textContent = statusLabel(status);
  // Every published file is stamped in-progress, so the chip was a permanent
  // "Alignment in progress" for readers. Admins still see the real status.
  badge.className = `alignment-badge admin-only ${status === 'complete' ? 'complete' : status === 'in-progress' ? 'in-progress' : 'needs-work'}`;
}

function draftKey() {
  const sourceId = state.videoSource?.videoId || state.videoSource?.url || state.videoSource?.fileName || 'demo';
  return `dafsync:draft:${state.dafRef}:${sourceId}`;
}

function saveDraft(silent = false) {
  try {
    const payload = {
      schema: 'dafsync-draft-v1',
      projectId: state.currentProjectId,
      dafRef: state.dafRef,
      title: $('lectureTitle').textContent,
      videoSource: state.videoSource,
      alignmentStatus: state.alignmentStatus,
      editingIndex: state.editingIndex,
      duration: getDuration() || Number(scrubber.max) || 0,
      segments: state.segments,
      savedAt: new Date().toISOString()
    };
    localStorage.setItem(draftKey(), JSON.stringify(payload));
    if (!silent) showToast('Alignment draft saved in this browser.');
  } catch (error) {
    console.error(error);
    if (!silent) showToast('The browser could not save this draft.', 'error');
  }
}

// The raw text the engine actually heard for a segment's word range, pulled
// from state.wordTimeline (see loadAlignment()'s heardText mapping) rather
// than stored on the segment itself -- segments only carry the matched
// canonical text (he), never what was transcribed before matching. This is
// the "heard" half of the (heard, actual) pairs build_voice_confusions.py
// diffs to find real letter confusions.
function heardTextForSegment(segment) {
  if (!segment || segment.w0 == null || segment.w1 == null) return '';
  const parts = state.wordTimeline
    .filter((e) => e.ref === segment.ref && e.w1 >= segment.w0 && e.w0 <= segment.w1 && e.heardText)
    .map((e) => e.heardText);
  return [...new Set(parts)].join(' ').trim();
}

// Banks (what the voice engine originally guessed, what the admin actually
// corrected it to) as training data -- see save-voice-correction.mjs's own
// comment. Only fires from the explicit "Save draft" button click, not
// silent auto-saves elsewhere in this file, since each call commits a new
// file to the results branch -- an auto-save on every edit would spam it
// with near-duplicate commits.
async function bankVoiceCorrection() {
  const baseline = state.voiceCorrectionBaseline;
  if (!baseline || baseline.ref !== state.dafRef) return;
  // Paired by array position, not by ref -- a ref can now span several
  // phrase-chunk segments (see caption_ocr_align.py's _split_word_ranges),
  // so it no longer identifies a single segment. Splitting is deterministic
  // and the editor never adds/removes rows, so the baseline and current
  // arrays always stay the same length and order; position is what
  // actually identifies "the same phrase" here.
  const changed = baseline.segments.length !== state.segments.length || baseline.segments.some((orig, i) => {
    const now = state.segments[i];
    return !now || Math.abs(now.start - orig.start) > 0.05 || Math.abs(now.end - orig.end) > 0.05 || now.he !== orig.he;
  });
  if (!changed) return; // nothing actually corrected -- don't bank a no-op
  const withHeardText = (s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he, heardText: heardTextForSegment(s) });
  try {
    const response = await fetch('/api/save-voice-correction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: state.dafRef,
        original: baseline.segments.map(withHeardText),
        corrected: state.segments.map((s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he })),
      }),
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'save failed');
    showToast('Correction banked to help improve future voice-recognition syncs.');
    // The banked baseline is now the corrected version -- a second save
    // this session should only bank what changes *from here*, not re-diff
    // against the original engine guess again.
    state.voiceCorrectionBaseline = {
      ref: state.dafRef,
      segments: state.segments.map((s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he, w0: s.w0, w1: s.w1 })),
    };
  } catch (error) {
    console.error('Could not bank the voice-recognition correction.', error);
  }
}

function restoreDraftForCurrentProject() {
  try {
    const raw = localStorage.getItem(draftKey());
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!Array.isArray(data.segments) || !data.segments.length) return false;
    state.segments = data.segments;
    state.editingIndex = Math.min(Number(data.editingIndex) || 0, state.segments.length - 1);
    state.alignmentStatus = data.alignmentStatus || 'in-progress';
    state.usingDefaultAlignment = false;
    state.unsyncedDaf = false;
    renderDaf();
    updateAlignmentStatus();
    showToast(`Restored the saved ${state.dafRef || 'daf'} alignment draft.`);
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

// Separate from the manual-marking draft above: this remembers a fully
// synced alignment (imported, or produced by a Drive/local sync job) and
// the video source, per daf reference, so reopening the same daf doesn't
// require re-importing the sync file or re-pasting the video link. Keyed
// by daf reference alone (normalized), not by video source, since a saved
// alignment should come back regardless of which exact video the reader
// re-opens the site with.
const SAVED_PROJECT_PREFIX = 'dafsync:saved:';

function savedProjectKey(ref) {
  return SAVED_PROJECT_PREFIX + String(ref || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function saveProjectForRef(ref, patch) {
  if (!ref) return;
  try {
    const key = savedProjectKey(ref);
    const existing = JSON.parse(localStorage.getItem(key) || 'null') || {};
    localStorage.setItem(key, JSON.stringify({ ...existing, ...patch, dafRef: ref, savedAt: Date.now() }));
  } catch (error) {
    console.error('Could not save this daf locally.', error);
  }
}

function loadProjectForRef(ref) {
  if (!ref) return null;
  try {
    const raw = localStorage.getItem(savedProjectKey(ref));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// A Drive/server sync publishes its result once per daf reference it
// covers, at a predictable path -- results/by-ref/<ref>.json on the
// `results` branch -- so any device can fetch an already-synced daf
// directly, without needing anything saved in this browser. This is
// checked before the local-only saved project below, since it's the
// shared source of truth across devices; local storage only still
// matters for a manually imported file, which never gets published
// anywhere.
function refKey(ref, { voice = false } = {}) {
  // GitHub's raw file serving is case-sensitive, and the server side
  // (trigger-ocr-job.mjs, the sync dialog's picker-built ref list) always
  // publishes under the canonical tractate capitalization, so the lookup
  // has to normalize to that same canonical form -- not just whatever
  // case the reader happened to type ("chullin 86a" must resolve to the
  // same key as "Chullin 86a").
  const parsed = parseDafRef(ref);
  if (!parsed) return String(ref || '').trim().replace(/\s+/g, '-');
  // 'Voice-' is the outermost prefix, ahead of language/variant -- see
  // trigger-voice-job.mjs/voice-job.yml, which publish under this same
  // scheme. Kept separate from the caption-OCR engine's own by-ref/<ref>.json
  // key entirely so the two never race to overwrite each other when synced
  // for the same daf; the player fetches both and lets the reader choose.
  const voicePrefix = voice ? VOICE_KEY_PREFIX : '';
  const maggidPrefix = maggidKeyPrefix(parsed.maggid);
  const languagePrefix = parsed.language === 'he' ? HEBREW_KEY_PREFIX : '';
  const variantPrefix = parsed.variant === 'chazarah' ? CHAZARAH_KEY_PREFIX : '';
  return `${voicePrefix}${maggidPrefix}${languagePrefix}${variantPrefix}${parsed.tractate.replace(/\s+/g, '-')}-${parsed.daf}${parsed.amud}`;
}

// Narrows a fetched alignment down to just one daf's own segments. Only
// needed now for fetchAlignmentForVideo below -- checking whether some
// OTHER video's own recording happens to reach the daf being read, where
// only the slice for that one ref is wanted, not that video's own
// neighbouring dapim. fetchServerAlignment deliberately stopped calling
// this (see its own comment) once publish_alignment.py made a by-ref
// file's full, unscoped content -- including its lead-in review of the
// previous daf -- both trustworthy and worth keeping for the normal read.
// Segment refs are always plain Sefaria form ("Chullin 104a:2"), never
// carrying a Chazarah/Hebrew variant marker themselves (that's tracked only
// by the file's own key/prefix -- see refKey) -- realDafRef(ref) is exactly
// that same plain form, so a straight string compare against each
// segment's own daf prefix is enough, no further parsing needed.
function scopeAlignmentToDaf(data, ref) {
  if (!data || !Array.isArray(data.segments)) return data;
  const target = realDafRef(ref);
  const belongsToTarget = (r) => typeof r === 'string' && r.split(/[:.]/)[0].trim() === target;
  return {
    ...data,
    segments: data.segments.filter((s) => belongsToTarget(s?.ref)),
    wordTimeline: Array.isArray(data.wordTimeline)
      ? data.wordTimeline.filter((entry) => belongsToTarget(entry?.ref))
      : data.wordTimeline,
  };
}

// A run of consecutive segments (already start-ascending) that all belong
// to the same daf -- the unit dropStrayContextMatches below reasons about,
// since "which daf is on screen" only ever changes at a run boundary.
function buildDafRuns(segments) {
  const runs = [];
  for (const segment of segments) {
    const daf = realDafRef(segment?.ref);
    const last = runs[runs.length - 1];
    if (last && last.daf === daf) last.segments.push(segment);
    else runs.push({ daf, segments: [segment] });
  }
  return runs;
}

// How much wall-clock video a run actually occupies. Deliberately measured
// to the furthest segment END, not to the last segment's start: a run that
// is one single long segment covers real playing time but has no
// start-to-start distance at all, and scoring it as zero would let a
// genuine stretch of reading lose out to noise around it.
function dafRunSpanSeconds(run) {
  const ends = run.segments.map((segment) => Number(segment?.end ?? segment?.start) || 0);
  return Math.max(0, Math.max(...ends) - Number(run.segments[0].start));
}

// Sort key for "which daf comes first", so runs can be compared for forward
// progress: amud b follows amud a on the same daf, and daf N+1 follows both.
// Null for anything that doesn't parse as a daf ref at all.
function dafOrderValue(dafRef) {
  const parsed = parseDafRef(dafRef);
  return parsed ? parsed.daf * 2 + (parsed.amud === 'b' ? 1 : 0) : null;
}

// How long a run has to last to be worth turning the page for. Also the
// tie-breaker that keeps the chosen path from picking up zero-length
// estimated runs it gains nothing from -- they score negative, so they're
// only ever included when they genuinely bridge two real runs.
const DAF_RUN_MIN_MEANINGFUL_SECONDS = 2;

// Picks the subset of runs that tells one forward-moving story, keeping as
// much real playing time as possible.
//
// A shiur only ever moves forward through the dapim -- a lead-in review of
// the previous daf, then its own daf's amud a, then amud b, perhaps
// overrunning into the next. It never goes back. So the runs a recording
// really consists of form a non-decreasing sequence by daf order, and any
// run that breaks that ordering is the OCR matcher's fuzzy text search
// re-matching a stray phrase somewhere it doesn't belong.
//
// Choosing the highest-scoring such sequence (a longest-increasing-
// subsequence walk weighted by each run's duration) is what makes this
// robust where a simpler rule was not. Measured directly against real
// published data, daf 107's own recording opens on a 33-second STRAY match
// to 107b before its genuine 106b lead-in even starts -- long enough that
// no duration threshold would catch it, and positioned so that treating
// "the span of this recording's own daf" as trustworthy threw the entire
// real lead-in away instead. Weighing it against the alternative is what
// gets it right: keeping that opening 107b would force dropping the 106b
// lead-in and all of 107a to stay forward-moving, which costs vastly more
// playing time than the stray is worth.
function keepForwardProgressingRuns(runs) {
  const values = runs.map((run) => dafOrderValue(run.daf));
  // Defensive: a ref that doesn't parse can't be ordered, so there's no
  // sound story to pick. Showing everything is the pre-existing behaviour.
  if (values.some((value) => value === null)) return runs;

  const scores = runs.map((run) => dafRunSpanSeconds(run) - DAF_RUN_MIN_MEANINGFUL_SECONDS);
  const best = scores.slice();
  const cameFrom = runs.map(() => -1);
  for (let i = 0; i < runs.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (values[j] <= values[i] && best[j] + scores[i] > best[i]) {
        best[i] = best[j] + scores[i];
        cameFrom[i] = j;
      }
    }
  }
  let end = 0;
  for (let i = 1; i < runs.length; i += 1) if (best[i] > best[end]) end = i;
  const chosen = [];
  for (let i = end; i !== -1; i = cameFrom[i]) chosen.push(runs[i]);
  return chosen.reverse();
}

// Removes cross-daf matches that a recording can't really have made, so the
// active segment -- and with it the Vilna page image, which follows it --
// stops snapping back and forth between dapim mid-shiur.
//
// Confirmed directly against real published data (by-video/vZVdYYiHHPY.json,
// daf 103's own recording): 48 of its 228 segments match the PREVIOUS daf
// while scattered right through the middle of its own 103a/103b content,
// long after the shiur moved on. Left in, they flip the daf on screen 27
// times over one shiur, which is exactly the "the daf page sometimes
// changes randomly back and forth" report this fixes. Across the six
// shiurim measured, this cuts 64 such flips down to 12 -- two per shiur,
// which is simply the real lead-in -> amud a -> amud b progression.
//
// The keeping rule is forward progress, not proximity to any one daf --
// see keepForwardProgressingRuns for why the obvious alternative fails on
// real data. Word-level timing is filtered to match, since it drives the
// highlight boxes and a stray left there would paint words onto a daf the
// shiur isn't on.
function dropStrayContextMatches(data) {
  if (!Array.isArray(data?.segments) || !data.segments.length) return data;
  const ordered = [...data.segments].sort((a, b) => Number(a.start) - Number(b.start));
  const runs = keepForwardProgressingRuns(buildDafRuns(ordered));
  if (!runs.length) return data;

  const segments = runs.flatMap((run) => run.segments);
  // A safety net, not an expected outcome: if this ever wanted to throw
  // away most of a recording, the shape of that recording is nothing like
  // the model above assumes, and showing it unfiltered (the pre-existing
  // behaviour) beats showing a fraction of it. Measured worst case on real
  // data is 22%.
  if (segments.length < data.segments.length / 2) return data;

  // Each kept run owns the stretch of video from where it starts until the
  // next one does, so a word entry belongs only if its daf matches the run
  // covering its moment -- exactly the daf the page will be showing then.
  const startsAt = runs.map((run) => Number(run.segments[0].start));
  const dafPlayingAt = (time) => {
    let index = 0;
    while (index + 1 < startsAt.length && startsAt[index + 1] <= time) index += 1;
    return runs[index].daf;
  };

  return {
    ...data,
    segments,
    wordTimeline: Array.isArray(data.wordTimeline)
      ? data.wordTimeline.filter((entry) => realDafRef(entry?.ref) === dafPlayingAt(Number(entry?.start)))
      : data.wordTimeline,
  };
}

// The alignment measured against ONE specific recording, whatever dapim it
// happens to cover. by-ref/<ref>.json only ever holds the alignment from the
// shiur that daf is actually *about* (see publish_alignment.py) -- which is
// the right default, but it's the wrong answer while a neighbouring daf's
// video is the one playing. A shiur opens by reviewing the tail of the
// previous daf, so the daf-104 recording legitimately covers the end of
// 103b; asking for that stretch here is what lets the highlight follow along
// through the lead-in, instead of sitting dead until the video reaches its
// own daf. Timestamps only mean anything against the recording they were
// measured from, so this is fetched BY that recording, never by ref alone.
// optional=1 asks get-results-file to answer a missing file with 200 null
// instead of 404. Voice alignments, video links and test-run indexes are
// absent for most shiurim; a 404 there is the normal answer, and the
// browser logs every one of them.
function resultsFileUrl(path, optional = false) {
  return `/api/get-results-file?path=${encodeURIComponent(path)}${optional ? '&optional=1' : ''}`;
}

async function fetchAlignmentForVideo(videoId, ref, { voice = false, full = false } = {}) {
  if (!videoId) return null;
  try {
    const parsed = parseDafRef(ref);
    const prefix = (voice ? VOICE_KEY_PREFIX : '')
      + maggidKeyPrefix(parsed?.maggid)
      + (parsed?.language === 'he' ? HEBREW_KEY_PREFIX : '')
      + (parsed?.variant === 'chazarah' ? CHAZARAH_KEY_PREFIX : '');
    const url = resultsFileUrl(`by-video/${prefix}${videoId}.json`, true);
    const response = await fetch(url);
    if (!response.ok) return null;
    const data = await response.json();
    // Timestamps in this file are for this recording only. A missing or
    // different videoId means it must not be played against the live video.
    if (data?.videoId && data.videoId !== videoId) return null;
    if (full) {
      if (data?.videoId !== videoId) return null;
      return dropStrayContextMatches(data);
    }
    const scoped = scopeAlignmentToDaf(data, ref);
    // Only useful if this recording actually reaches the daf being read --
    // an empty scope means it doesn't, and the caller should keep whatever
    // it already had.
    if (!scoped?.segments?.length) return null;
    // The earliest moment this recording actually reaches ITS OWN daf
    // (primaryRefs, stamped by publish_alignment.py) -- attached so
    // loadDaf's forward-redirect check (state.forwardAlignment) can tell
    // a genuine lead-in match for `ref` (chronologically BEFORE this
    // point) apart from a stray fuzzy-text mismatch elsewhere in the same
    // video. Confirmed directly on real data: daf 103's own recording
    // (vZVdYYiHHPY) genuinely opens on ~2 minutes of "Chullin 102b:11-13"
    // before reaching "Chullin 103a:1" -- but it ALSO carries a spurious
    // "Chullin 102b:1" match 44 minutes in, long after 103a/103b were
    // already underway, almost certainly a fuzzy-text false positive
    // rather than a second review. Null (no filtering) if this video's
    // own primaryRefs never parsed at all, since that only happens for an
    // alignment published before primaryRefs existed.
    const ownRefs = new Set(Array.isArray(data.primaryRefs) ? data.primaryRefs.map(realDafRef) : []);
    const ownStarts = (data.segments || [])
      .filter((s) => ownRefs.has(realDafRef(s?.ref)))
      .map((s) => Number(s.start))
      .filter((t) => Number.isFinite(t));
    scoped.ownContentStart = ownStarts.length ? Math.min(...ownStarts) : null;
    return scoped;
  } catch {
    return null;
  }
}

async function fetchServerAlignment(ref, { voice = false } = {}) {
  try {
    // Proxied through get-results-file.mjs, not fetched straight from
    // raw.githubusercontent.com -- see that function's own comment for why
    // (a real reader hit a 429 on exactly this class of fetch).
    const url = resultsFileUrl(`by-ref/${refKey(ref, { voice })}.json`, true);
    const response = await fetch(url);
    if (!response.ok) return null;
    // Deliberately NOT scoped to just this ref (past versions of this
    // function called scopeAlignmentToDaf here). by-ref/<ref>.json is
    // always the FULL alignment for the one recording this daf is
    // primarily about (see publish_alignment.py) -- including its lead-in
    // review of the tail of the previous daf, in the video's own real
    // chronological order. Stripping that down used to be necessary
    // because a by-ref file could carry a totally unrelated daf's
    // segments from a mismatched publish; now that publish_alignment.py
    // guarantees single-video-sourced content, scoping here only threw
    // away the lead-in itself -- confirmed directly: a reader starting
    // daf 103's video (which opens by reviewing the tail of 102b) saw
    // "Chullin 103a" on screen from the first second, because the 102b
    // segments that would have shown while that lead-in was actually
    // playing had already been filtered out before ever reaching
    // state.segments. updateActiveSegment/renderDafWindow/renderVilnaPage
    // already switch what's shown to match whichever segment is actually
    // playing (via state.segments[state.activeIndex]), so keeping the
    // full batch is what makes that follow-along work.
    //
    // Keeping the full batch does mean the matcher's stray cross-daf
    // matches come along with it, though -- filtered out here rather than
    // by narrowing back to one daf, so the real lead-in survives and the
    // strays don't (see dropStrayContextMatches). Applied on this reader
    // path only: the sync-completion dialogs load their job result
    // directly, and an admin reviewing a fresh sync should see exactly
    // what the engine produced, strays included.
    return dropStrayContextMatches(await response.json());
  } catch {
    return null;
  }
}

// A synced alignment's own videoSource is never a real playable link --
// just the generic local filename the OCR job used internally -- so a
// YouTube/direct link is published separately, keyed by reference, the
// same way. Checked in resolvePreferredVideoSource below alongside
// whatever this browser has saved locally, so a link pasted on one
// device is still found on another.
async function fetchServerVideoLink(ref) {
  try {
    // Proxied through get-results-file.mjs -- see fetchServerAlignment above.
    const url = resultsFileUrl(`video-links/${refKey(ref)}.json`, true);
    const response = await fetch(url);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

// "Vaater" ("further"/"next"): originally built by cross-referencing the
// channel's shorter Chazarah Daf (review) recording, but that compared two
// entirely different recordings' pacing for the same text against each
// other, which turned out to be unreliable in both directions (flagging
// real reading as skippable when the review happened to move faster
// through a passage than the full shiur, and missing real explanation when
// it moved slower) -- confirmed against Chullin 95a's real synced data.
//
// This instead reads the full shiur's OWN word-level OCR data (wordTimeline
// -- already loaded with any real synced alignment) directly and always
// steps forward, uniformly, regardless of whether the current moment is
// mid-reading, mid-explanation, or in a gap between entries -- deliberately
// simpler than an earlier version that tried to detect "is this entry
// actually the rabbi explaining, not reading" by its pace (duration/word-
// count) and only step forward in that case, leaving a genuine no-op
// otherwise. That distinction added real complexity for a behavior
// confirmed not to be what a reader actually wants: pressing Vaater while
// genuinely mid-reading should still nudge forward to the next word, not
// sit there doing nothing.
//
// It does NOT simply jump to whichever entry comes next, though -- two
// separate real-world failure modes, confirmed against two different real
// synced dapim, each needing its own check:
//
// 1. A shiur that opens with 11 minutes of unrelated riffing (reading
//    emails, announcements) before actually starting the daf needed THREE
//    presses to get there, because the fuzzy matcher had thrown a couple of
//    short, isolated false-positive hits into that stretch (a phrase in
//    unrelated speech that happened to phonetically resemble a snippet of
//    daf text) -- each too short to trip MAX_PLAUSIBLE_QUOTE_WORDS'
//    exclusion (see voice_align.py), but each still just noise, not a
//    second and third separate thing worth landing on one press at a time.
//    A stray hit like that stands alone -- nothing else picks up near it,
//    on either side -- while genuine reading is a run of entries close
//    together in TIME (see isIsolatedHit).
// 2. Chullin 122a's OCR-synced data needed three presses for the same
//    underlying reason but a different shape entirely: its first two
//    wordTimeline entries run 374s and 261s respectively, each for a
//    single tracked word, with NO gap at all between them or the entry
//    after -- an OCR caption box left sitting on the same line for minutes
//    while the rabbi keeps talking produces one real entry with a hugely
//    disproportionate duration for how few words it spans, not a gap
//    between entries the way an unmatched voice-sync stretch does. Gap-
//    based isolation can't see this at all (adjacent entries, zero gap);
//    only the entry's own PACE -- duration per word it covers -- gives it
//    away (see isExplanationPaced).
//
// A candidate flagged by either check is skipped over in the same press,
// and the entry after it is checked the same way, all the way up to
// wherever real reading actually begins.
const SUSTAINED_GAP_THRESHOLD = 30; // seconds
const EXPLANATION_PACE_THRESHOLD = 6; // seconds/word -- real reading stays well under this
const EXPLANATION_MIN_DURATION = 12; // seconds -- ignore brief holds, not worth a skip

// The last wordTimeline entry whose start is at or before `time` -- same
// "most recently begun" rule as findSegmentAt, since entries are built in
// order and don't overlap.
function findWordTimelineIndexAt(time) {
  const timeline = state.wordTimeline;
  let lo = 0;
  let hi = timeline.length - 1;
  let index = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].start <= time) { index = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return index;
}

// An entry counts as an isolated stray hit -- skippable noise, not a real
// landing spot -- only when it's far (beyond SUSTAINED_GAP_THRESHOLD) from
// BOTH neighbors, not just the one ahead of it. One-sided (checking only
// the gap to the next entry) looked right for finding where a real run of
// reading STARTS, but wrongly flagged the LAST word of a real, if short,
// run as isolated too -- that word is close to the entry before it (part
// of the same run), just followed by a legitimate gap into whatever comes
// after the run ends (a tangent, or simply the video moving on). A
// timeline's own last entry has no "next" to compare against at all and is
// always kept -- there's nothing further to skip to regardless, so
// treating it as skippable noise would just disable Vaater outright with
// one real word still sitting right there.
function isIsolatedHit(timeline, index) {
  const entry = timeline[index];
  const next = timeline[index + 1];
  if (!next) return false;
  const prev = timeline[index - 1];
  const closeToPrev = prev && (entry.start - prev.end) <= SUSTAINED_GAP_THRESHOLD;
  const closeToNext = (next.start - entry.end) <= SUSTAINED_GAP_THRESHOLD;
  return !closeToPrev && !closeToNext;
}

// An entry counts as explanation-paced -- the OCR caption (or voice match)
// held on this word range far longer than actually reading it would take --
// regardless of the gap to its neighbors, unlike isIsolatedHit above. A
// short hold is just a natural pause, not worth a skip; MIN_DURATION
// filters those out before the pace ratio even applies.
function isExplanationPaced(entry) {
  const duration = entry.end - entry.start;
  if (duration < EXPLANATION_MIN_DURATION) return false;
  const words = Math.max(1, entry.w1 - entry.w0 + 1);
  return duration / words >= EXPLANATION_PACE_THRESHOLD;
}

// Either check disqualifies a candidate on its own -- see the two failure
// modes documented above nextReadingTime. Applied to phrase segments now,
// not to the OCR caption frames wordTimeline is made of.
function isSkippableSegment(index) {
  const segment = state.segments[index];
  if (!segment || segment.estimated) return true;
  // A voice sync's phrase is on screen until the next one he reads, so a line
  // he read and then explained for a minute looks "held" and was jumped over:
  // from the start of R' Bornstein's Eruchin 2, Vaater went past the first six
  // lines (11:58) to 15:23. Its rows mostly end where they start, too (the
  // moment the phrase was heard), which the length check below took for blips.
  // Everything such a sync placed is reading.
  if (state.straightPathSync) return !Number.isFinite(Number(segment.start));
  const duration = Number(segment.end) - Number(segment.start);
  if (!Number.isFinite(duration) || duration < 0.2) return true;
  return isIsolatedHit(state.segments, index) || isExplanationPaced(segment);
}

function samePhrase(a, b) {
  return Boolean(a && b && a.ref === b.ref && a.w0 === b.w0 && a.w1 === b.w1);
}

// Where Vaater jumps from `time`: the start of the next real synced phrase.
// wordTimeline is an OCR caption frame about every 0.34s, mostly repeating
// the phrase already on screen, so stepping through it barely moved.
// Estimated placeholders, zero-length gaps and the phrase already showing
// are not landing spots. Null when nothing further ahead qualifies.
function nextReadingTime(time = getCurrentTime()) {
  const segments = state.segments;
  if (!segments.length) return null;
  const current = segments[state.activeIndex];
  let startIndex = state.activeIndex >= 0 ? state.activeIndex + 1 : 0;
  if (current && samePhrase(current, segments[startIndex])) startIndex += 1;
  // Several rows can share a start (a zero-length twin beside the real
  // phrase). Keep the longer real one so Vaater does not land on the blip.
  let best = null;
  for (let index = Math.max(0, startIndex); index < segments.length; index++) {
    const segment = segments[index];
    if (samePhrase(segment, current)) continue;
    const start = Number(segment.start);
    if (!(start > time + 0.02)) continue;
    if (isSkippableSegment(index)) continue;
    const dur = Number(segment.end) - start;
    if (!best) {
      best = { start, dur };
      continue;
    }
    if (start <= best.start + 0.05) {
      if (dur > best.dur) best = { start, dur };
      continue;
    }
    return best.start;
  }
  return best ? best.start : null;
}

function updateVaaterButtonUi(time = getCurrentTime()) {
  const target = nextReadingTime(time);
  const available = state.segments.some((segment) => segment && !segment.estimated && Number.isFinite(Number(segment.start)));
  for (const button of vaaterButtonEls) {
    // Stay on the bar in every view, including a live recording that has
    // no alignment yet. Disabled, not removed, when there is nowhere to jump.
    button.hidden = false;
    button.disabled = !available || target === null;
    button.title = target === null
      ? 'Nothing further ahead to skip to'
      : 'Vaater — skip ahead to the next synced phrase';
  }
}

function skipToNextReading() {
  // A second press while the first jump is still buffering used to read the
  // pre-seek clock and ask for the same phrase again. Chain from the end of
  // the phrase already targeted, and keep that end even after the pending
  // clock is dropped — YouTube can report the target and then snap back.
  const now = performance.now();
  const chain = state.vaaterChain;
  const pending = state.pendingSeek;
  let base = readPlayerTime();
  const chainEnd = chain && now - chain.issuedAt < 2500 ? Number(chain.phraseEnd) : NaN;
  const pendingEnd = pending ? Number(pending.phraseEnd) : NaN;
  const pendingTime = pending ? Number(pending.time) : NaN;
  if (Number.isFinite(chainEnd)) base = Math.max(base, chainEnd);
  else if (Number.isFinite(pendingEnd) && pendingEnd > (Number.isFinite(pendingTime) ? pendingTime : pendingEnd - 1)) {
    base = Math.max(base, pendingEnd);
  } else if (Number.isFinite(pendingTime)) base = Math.max(base, pendingTime);
  const target = nextReadingTime(base);
  if (target == null) return;
  seek(target, true);
  const phraseEnd = phraseEndCovering(target);
  state.vaaterChain = {
    time: target,
    phraseEnd: Number.isFinite(phraseEnd) ? phraseEnd : target,
    issuedAt: performance.now(),
  };
  if (state.pendingSeek) state.pendingSeek.phraseEnd = state.vaaterChain.phraseEnd;
  updateVaaterButtonUi(target);
}

function saveVideoLinkToServer(ref, videoSource) {
  if (!ref || !videoSource || !['youtube', 'direct'].includes(videoSource.type)) return;
  fetch('/api/save-video-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref, videoSource }),
  }).catch((error) => console.error('Could not save the video link to the server.', error));
}

// A synced alignment can span several daf references in one video (e.g. a
// shiur that opens on the last few lines of one daf before the bulk moves
// to the next) -- pasting/connecting the real playable link once should
// make it findable from any of those refs, not just whichever one happened
// to be loaded at the time. Reads the distinct daf refs straight out of the
// loaded segments, the same source of truth the alignment publish itself
// covers.
function dafRefsCoveredByCurrentAlignment() {
  // Segment refs never carry the "(Chazarah Daf)"/"(Hebrew)" markers
  // themselves (the OCR engine's own refs are always the plain,
  // variant-/language-less tractate/daf/amud -- see real_ref() in
  // gui_app.py), so both have to be re-attached from the loaded alignment's
  // own dafRef to keep each of the four variant/language combinations under
  // its own namespace instead of colliding with the others.
  const loadedRef = parseDafRef(state.dafRef);
  const variant = loadedRef?.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const language = (loadedRef?.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(loadedRef?.maggid);
  const refs = new Set();
  for (const segment of state.segments) {
    const parsed = parseDafRef(segment.ref);
    if (parsed) refs.add(`${parsed.tractate} ${parsed.daf}${parsed.amud}${variant}${language}`);
  }
  if (!refs.size && state.dafRef) refs.add(state.dafRef);
  return [...refs];
}

// publish_alignment.py stamps primaryRefs onto a published alignment with
// the daf(s) that recording is actually ABOUT (most covered refs wins, see
// that module's own primary_daf()) -- always as plain refs, since the
// variant/language markers never applied to the OCR/voice engine's own refs
// at all, only to the display/storage ref the alignment as a whole was
// fetched under. Reattaches this load's variant/language the same way
// dafRefsCoveredByCurrentAlignment() does, so the saved video-link key still
// lands in the right namespace.
function reattachVariantLanguage(refs, dafRef) {
  const loaded = parseDafRef(dafRef);
  const variant = loaded?.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const language = (loaded?.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(loaded?.maggid);
  return refs.map((ref) => {
    const parsed = parseDafRef(ref);
    return parsed ? `${parsed.tractate} ${parsed.daf}${parsed.amud}${variant}${language}` : ref;
  });
}

// `refs`, when given, overrides the refs derived from state.segments -- used
// by loadDaf()'s own early video-link restore, which runs before the daf
// being navigated to has replaced the *previous* daf's segments, so reading
// "covered refs" from live state there would tag the link onto the wrong
// (stale) references.
function saveVideoLinkForCoveredRefs(videoSource, refs = null) {
  for (const ref of (refs && refs.length ? refs : dafRefsCoveredByCurrentAlignment())) {
    saveVideoLinkToServer(ref, videoSource);
  }
}

// The server copy wins whenever it exists: saveVideoLinkToServer() already
// pushes every local save there in lockstep, so it's the more authoritative
// (and, since youtube-channel-sync.mjs can replace it later, potentially
// fresher) of the two -- preferring the local cache unconditionally used to
// mean this device's own browser could keep showing an outdated cut of a
// shiur even after the server had already healed to the finished edit. The
// local copy is only a fallback for when the server has nothing yet (e.g. a
// save made while offline never reached it).
async function resolvePreferredVideoSource(ref, localSaved) {
  const serverSource = await fetchServerVideoLink(ref);
  if (serverSource) return serverSource;
  if (localSaved?.videoSource && ['youtube', 'direct'].includes(localSaved.videoSource.type)) {
    return localSaved.videoSource;
  }
  return null;
}

function flattenText(value) {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.flatMap(flattenText).filter(Boolean);
}

function stripHtml(text) {
  const doc = new DOMParser().parseFromString(text, 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function normalizeHebrew(text) {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[\u200e\u200f]/g, '')
    .replace(/[^\u05D0-\u05EA\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text || '';
  return div.innerHTML;
}

function readPlayerTime() {
  if (state.playerType === 'youtube' && state.youtubeReady) {
    return Number(state.youtubePlayer?.getCurrentTime?.()) || 0;
  }
  return Number(htmlVideo.currentTime) || 0;
}

// The end of the real phrase a Vaater press lands on. A second press chains
// from here, so it cannot stop on a word that shares the landing second.
function phraseEndCovering(time) {
  let end = null;
  const segments = state.segments || [];
  for (let index = 0; index < segments.length; index++) {
    if (isSkippableSegment(index)) continue;
    const segment = segments[index];
    const start = Number(segment.start);
    const segEnd = Number(segment.end);
    if (!Number.isFinite(start) || !Number.isFinite(segEnd) || !(segEnd > start)) continue;
    if (Math.abs(start - time) <= 0.05 && (end == null || segEnd > end)) end = segEnd;
  }
  return end;
}
function armPendingSeek(time) {
  const phraseEnd = phraseEndCovering(time);
  state.pendingSeek = {
    time,
    issuedAt: performance.now(),
    phraseEnd: Number.isFinite(phraseEnd) ? phraseEnd : null,
  };
}

// Until the player catches up (or the request is clearly abandoned), report
// the time we asked for. Otherwise the  playback poll reads the pre-seek
// time and paints the phrase the reader just left.
function getCurrentTime() {
  const pending = state.pendingSeek;
  if (!pending) return readPlayerTime();
  const actual = readPlayerTime();
  const age = performance.now() - pending.issuedAt;
  // A paused-frame blip plays for a moment so YouTube will paint. During
  // that blip the clock is still the pre-seek time; reporting it makes a
  // Vaater jump look like it did nothing.
  if (state.pausedFrameRefresh) return pending.time;
  if (Math.abs(actual - pending.time) <= 0.45) {
    // Buffering reports a time near the ask before the frame has loaded.
    // Dropping the pending target there made a second Vaater press repeat
    // the jump that was already in flight.
    const live = state.playerType === 'youtube' ? Number(state.youtubeState) : 1;
    if (live === 3 || live === -1) return pending.time;
    state.pendingSeek = null;
    return actual;
  }
  // Keep the requested time on screen until the player actually arrives.
  // Releasing the hold on a timer and falling back to the old clock is
  // what snapped the readout backwards after a paused seek.
  if (age > 4000) {
    state.pendingSeek = null;
    return actual;
  }
  return pending.time;
}

function getDuration() {
  if (state.playerType === 'youtube' && state.youtubeReady) {
    return Number(state.youtubePlayer?.getDuration?.()) || 0;
  }
  return Number.isFinite(htmlVideo.duration) ? htmlVideo.duration : 0;
}

let isPausedLastLogged = null;
function isPaused() {
  if (state.playerType === 'youtube') {
    // Reads the player's own live state via getPlayerState() rather than
    // trusting state.youtubeState (a mirror only updated by the
    // onStateChange event) -- reported directly: the play/pause button
    // could get stuck showing "play" even though the video was visibly
    // progressing, meaning onStateChange isn't reliably firing for every
    // real transition in every environment. getPlayerState() asks the
    // player what it's actually doing right now, so the icon can't go
    // stale even if a state-change event was missed. Falls back to the
    // mirrored value only if the player object itself isn't ready yet.
    const live = state.youtubePlayer?.getPlayerState?.();
    const result = (live ?? state.youtubeState) !== 1;
    // Logged only on change, not every call -- this runs on every 100ms
    // poll tick, which would otherwise flood the debugplay panel and bury
    // the togglePlay()/click events it actually needs to catch.
    if (typeof debugPlayLog === 'function' && result !== isPausedLastLogged) {
      isPausedLastLogged = result;
      debugPlayLog(`isPaused() changed: live getPlayerState()=${live} state.youtubeState=${state.youtubeState} -> ${result}`);
    }
    return result;
  }
  return htmlVideo.paused;
}

function setSourceBadge(label) {
  $('videoSourceBadge').textContent = label;
  $('videoSourceBadge').hidden = false;
  $('videoEmpty').hidden = true;
}

// Kept in step with shouldHighlightWords() in shared/live-broadcast.mjs.
function liveBroadcastHidesHighlight(source, alignment) {
  if (!source?.liveBroadcast) return false;
  if (source.liveStatus === 'live' || source.liveStatus === 'upcoming') return true;
  const sameVideo = alignment?.videoId && alignment.videoId === source.videoId
    && Array.isArray(alignment.segments) && alignment.segments.length;
  return !sameVideo;
}

function syncLiveBroadcastChrome(source, plain) {
  document.body.classList.toggle('is-live-broadcast', Boolean(plain));
  // A stream that is on the air may have a reader following its captions
  // (live-captions.js). Anything else on screen turns that off.
  window.dafLiveCaptions?.sync(source, Boolean(plain));
  let banner = document.getElementById('liveBroadcastBanner');
  if (!plain) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('p');
    banner.id = 'liveBroadcastBanner';
    banner.className = 'live-broadcast-banner';
    const title = $('lectureTitle');
    if (title?.parentElement) title.insertAdjacentElement('afterend', banner);
  }
  const unavailable = Boolean(source?.liveUnavailable);
  const onAir = source?.liveStatus === 'live' && !unavailable;
  banner.dataset.onAir = onAir ? 'true' : 'false';
  banner.textContent = unavailable
    ? 'This live recording is no longer available. The edited shiur will show up here when its sync is ready.'
    : onAir
      ? 'Live. The shiur is on now. The daf is below. Words are not highlighted until the edited recording is posted.'
      : 'Live recording. Words are not highlighted until the edited shiur is posted.';
  if (unavailable && youtubeHost) youtubeHost.hidden = true;
}

function switchPlayerType(type) {
  if (type === state.playerType) return;

  if (state.playerType === 'youtube' && state.youtubeReady) {
    state.youtubePlayer.pauseVideo();
  } else {
    htmlVideo.pause();
  }

  state.playerType = type;
  const isYouTube = type === 'youtube';
  htmlVideo.hidden = isYouTube;
  youtubeHost.hidden = !isYouTube;
  $('videoFrame').classList.toggle('youtube-active', isYouTube);

  if (isYouTube && !isPaused()) startYouTubePoll(); else stopYouTubePoll();
  // A direct-link <video> has no quality ladder to expose -- hide the
  // control immediately rather than waiting for a stale YouTube-only value
  // to linger on screen. Switching TO YouTube re-shows it itself, from
  // ensureYouTubePlayer's onStateChange/onPlaybackQualityChange handlers
  // (see refreshQualityOptions) once real levels are actually known.
  if (!isYouTube) {
    const control = $('qualityControl');
    if (control) control.hidden = true;
  }
  updatePlayUi();
}

// First timestamp that came from a real sync, not a gap-fill placeholder.
// Null when the whole daf is still estimated, so those pages keep highlighting.
function firstRealSegmentStart(segments = state.segments) {
  for (const segment of segments) {
    if (segment && !segment.estimated && Number.isFinite(Number(segment.start))) return Number(segment.start);
  }
  return null;
}

// The last phrase with a timestamp from a real sync (-1 when there is none).
// The lines after it were never placed: their times are placeholders a second
// apart, counted on from this one (fillMissingDafText, and the engine's own
// gap fill), and say nothing about when they are read.
function lastRealSegmentIndex(segments = state.segments) {
  let last = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || segment.estimated || !Number.isFinite(Number(segment.start))) continue;
    if (last < 0 || Number(segment.start) >= Number(segments[last].start)) last = i;
  }
  return last;
}

// A line that comes after the last one synced: it has a row and a
// placeholder time, but no moment in the recording.
function isUnplacedTail(index, segments = state.segments) {
  const segment = segments[index];
  if (!segment || !segment.estimated) return false;
  const last = lastRealSegmentIndex(segments);
  return last >= 0 && Number(segment.start) > Number(segments[last].start);
}

// A real phrase still on the clock. Zero-length marks do not count: they
// are a single timestamp, and treating them as a span let a later blip
// cover the phrase that was actually playing.
function segmentStrictlyCovers(segment, time) {
  if (!segment || segment.estimated) return false;
  const start = Number(segment.start);
  const end = Number(segment.end);
  if (!Number.isFinite(start)) return false;
  const effectiveEnd = Number.isFinite(end) ? end : start;
  if (effectiveEnd <= start + 0.05) return false;
  return time >= start - 0.001 && time < effectiveEnd;
}

// The real phrase that owns `time`: one whose interval still contains it,
// or, if none does, the latest real phrase that has not yet gone idle.
// Estimated fillers published inside that interval must not take the
// highlight (Bekhorot 44a Chazarah, ~81–95s: 43b:7 and 43b:5 were painted
// while 43b:13 was still the phrase on screen).
function owningRealSegment(segments, time) {
  let strict = -1;
  let hold = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || segment.estimated) continue;
    const start = Number(segment.start);
    if (!Number.isFinite(start) || start > time + 0.001) continue;
    if (segmentStrictlyCovers(segment, time)) {
      if (strict < 0 || start >= Number(segments[strict].start)) strict = i;
      continue;
    }
    const end = Number(segment.end);
    const effectiveEnd = Number.isFinite(end) ? end : start;
    if (time < effectiveEnd + GAP_IDLE_AFTER_END && (hold < 0 || start >= Number(segments[hold].start))) hold = i;
  }
  return strict >= 0 ? strict : hold;
}

function findSegmentAt(time) {
  if (state.liveFollow?.active) return state.liveFollow.activeIndex;
  if (state.liveCaptions) return state.liveCaptions.activeIndex;
  const segments = state.segments;
  if (!segments.length) return -1;
  // Estimated placeholders packed in front of the first real anchor are not
  // the phrase being read. Bekhorot 31a stores 30b:1–14 that way, in the
  // first ~1.4s, and activating them highlighted the previous daf (often as
  // two boxes) during the intro. An all-estimated daf has no anchor and
  // keeps the previous behavior.
  const anchor = firstRealSegmentStart(segments);
  if (anchor != null && time < anchor - 0.001) return -1;
  // Starts are sorted when an alignment is loaded (loadAlignmentData /
  // fillMissingDafText). Binary search for the rightmost start still at or
  // before `time`. A run of identical starts used to resolve to the later
  // index, which handed a tap (and playback) the neighboring phrase; among
  // a tie, prefer a real timestamp over an estimate, then the earlier one.
  let lo = 0;
  let hi = segments.length - 1;
  let index = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start <= time + 1e-6) { index = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  // Unsorted edits (a manual mark that hasn't been re-sorted) fall back to
  // a linear scan so a single out-of-order start can't hide the real phrase.
  if (index >= 0 && index + 1 < segments.length && segments[index + 1].start <= time
      && segments[index + 1].start < segments[index].start) {
    index = -1;
    let bestStart = -Infinity;
    for (let i = 0; i < segments.length; i++) {
      const start = segments[i].start;
      if (start <= time && start >= bestStart) { bestStart = start; index = i; }
    }
  }
  if (index < 0) return -1;
  const start = segments[index].start;
  let best = index;
  for (let i = index - 1; i >= 0 && Math.abs(segments[i].start - start) < 0.051; i--) {
    const challenger = segments[i];
    const current = segments[best];
    if (Boolean(current.estimated) !== Boolean(challenger.estimated)) {
      if (current.estimated) best = i;
      continue;
    }
    best = i;
  }
  const segment = segments[best];
  const owner = owningRealSegment(segments, time);
  if (owner >= 0 && (!segment || segment.estimated || !segmentStrictlyCovers(segment, time))) return owner;
  // The mirror of the anchor rule above. Estimated placeholders packed after
  // the last real phrase are not being read either: a maggid who stops a few
  // lines short and discusses the daf for the rest of the hour (R' Bornstein's
  // Eruchin 4 ends at 35:24, on line 20 of 4b) had the highlight run through
  // the rest of the amud and all of the next one in half a minute, and sit on
  // its last line until the end. The last line read keeps the highlight.
  if (segment && segment.estimated) {
    const last = lastRealSegmentIndex(segments);
    if (last >= 0 && Number(segment.start) > Number(segments[last].start)) return last;
  }
  return best;
}

// How many segments of context to show before/after the active one. The daf
// pane is meant for checking sync against the video side by side, not for
// reading the whole daf -- showing everything pushes the currently-spoken
// text far down the page and makes it hard to keep the video and the
// highlight in view together.
const DAF_WINDOW_BEFORE = 2;
const DAF_WINDOW_AFTER = 3;

function buildSegmentSpan(segment, index) {
  const span = document.createElement('span');
  const classes = ['daf-segment'];
  if (index === state.editingIndex) classes.push('mark-target-segment');
  if (segment.estimated) classes.push('estimated');
  if (index === state.activeIndex) classes.push('active');
  else if (state.activeIndex >= 0 && index < state.activeIndex) classes.push('past');
  span.className = classes.join(' ');
  span.dataset.index = String(index);
  span.dataset.start = String(segment.start);
  span.dataset.ref = segment.ref || '';
  span.tabIndex = 0;
  span.setAttribute('role', 'button');
  span.setAttribute('aria-label', `Jump to ${formatTime(segment.start)}: ${segment.he}`);
  span.innerHTML = `<sup class="segment-marker">${index + 1}</sup>${escapeHtml(segment.he)} `;
  span.addEventListener('click', () => {
    // The click that ends a text-selection drag lands here too -- a reader
    // selecting words to copy (or to right-click) is not asking to seek.
    if (window.getSelection?.()?.toString().trim()) return;
    hapticTap();
    seekToSegment(index);
  });
  span.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      hapticTap();
      seekToSegment(index);
    }
  });
  // The note button only exists on pages that ship notes.js's dialog markup
  // (browse/player/watch) -- studio has no #noteDialog, so this stays a
  // silent no-op there instead of needing its own page-mode check.
  if (segment.ref && document.getElementById('noteDialog')) {
    const noteButton = document.createElement('button');
    noteButton.type = 'button';
    noteButton.className = 'segment-note-button';
    noteButton.dataset.ref = segment.ref;
    noteButton.title = 'Notes for this line';
    noteButton.setAttribute('aria-label', 'Notes for this line');
    noteButton.textContent = '🗒';
    noteButton.addEventListener('click', (event) => {
      event.stopPropagation();
      window.DafNotes?.open(segment.ref, segment.he);
    });
    span.appendChild(noteButton);
  }
  // Wraps whichever of this segment's words the reader has highlighted --
  // optional in the same way the note button above is, since highlights.js
  // only ships on the pages that have the notes UI at all.
  window.DafHighlights?.applyToSegmentSpan(span, segment);
  // Flashes this WHOLE segment when it's the one a "Search in Shas" result
  // just landed on (see shas-search.js) -- optional the same way, since
  // shas-search.js only ships on the same pages as the notes UI.
  window.ShasSearch?.applyFlashToSegmentSpan(span, segment);
  return span;
}

function renderDafWindow() {
  if (!dafPage) return;
  if (!state.segments.length) {
    dafPage.dataset.window = '';
    dafPage.innerHTML = '';
    const note = document.createElement('p');
    note.className = 'daf-empty-note';
    note.textContent = 'No daf loaded yet. Enter a reference above and press "Load daf."';
    dafPage.appendChild(note);
    return;
  }
  // A gap (no phrase) used to snap the window back to segment 0 and rebuild
  // the pane. Keep the last real phrase's window; only the highlight moves.
  const anchor = state.activeIndex >= 0 ? state.activeIndex : (state.dafWindowAnchor || 0);
  if (state.activeIndex >= 0) state.dafWindowAnchor = state.activeIndex;
  const lo = Math.max(0, anchor - DAF_WINDOW_BEFORE);
  const hi = Math.min(state.segments.length - 1, anchor + DAF_WINDOW_AFTER);
  const windowKey = `${lo}:${hi}:${state.segments.length}`;
  if (dafPage.dataset.window === windowKey) {
    dafPage.querySelectorAll('.daf-segment').forEach((node) => {
      const index = Number(node.dataset.index);
      const segment = state.segments[index];
      node.classList.toggle('active', index === state.activeIndex);
      node.classList.toggle('past', state.activeIndex >= 0 && index < state.activeIndex);
      node.classList.toggle('estimated', Boolean(segment?.estimated));
      node.classList.toggle('mark-target-segment', index === state.editingIndex);
    });
    return;
  }
  dafPage.dataset.window = windowKey;
  dafPage.innerHTML = '';
  if (lo > 0) {
    const more = document.createElement('p');
    more.className = 'daf-window-more';
    more.textContent = `··· ${lo} earlier segment${lo === 1 ? '' : 's'} ···`;
    dafPage.appendChild(more);
  }
  for (let index = lo; index <= hi; index++) {
    dafPage.appendChild(buildSegmentSpan(state.segments[index], index));
  }
  if (hi < state.segments.length - 1) {
    const remaining = state.segments.length - 1 - hi;
    const more = document.createElement('p');
    more.className = 'daf-window-more';
    more.textContent = `··· ${remaining} later segment${remaining === 1 ? '' : 's'} ···`;
    dafPage.appendChild(more);
  }
}

// forceActiveSegment: true (default) re-derives state.activeIndex from
// getCurrentTime() via updateActiveSegment(true) -- correct for a genuine
// load/reset, where there's no meaningful "current" segment yet. false skips
// that recompute entirely, for a caller that already fixed up
// state.activeIndex itself (see fillMissingDafText's own call site) and
// doesn't want a fresh, potentially inaccurate time-based guess -- e.g. one
// built from freshly-interpolated placeholder segments -- silently
// overriding it mid-playback.
function renderDaf({ forceActiveSegment = true } = {}) {
  if (dafPage) dafPage.dataset.window = '';
  $('segmentCount').textContent = `${state.segments.length} synchronized segment${state.segments.length === 1 ? '' : 's'}`;
  updateMarkTargetUi();
  // false means the caller already placed state.activeIndex (fill-in text
  // reindexes the array) and a clock reading must not overwrite it.
  if (forceActiveSegment) updateActiveSegment(true);
  else {
    renderDafWindow();
    updateActiveWords(getCurrentTime());
    updateVilnaOverlay();
    document.querySelectorAll('.editor-row').forEach((node, i) => node.classList.toggle('active', i === state.activeIndex));
    updateReaderNotes(getCurrentTime(), state.activeIndex);
  }
  renderEditor();
  renderVilnaPage();
  // The player chrome's timeline markers are built from state.segments (see
  // player-chrome.js) -- refreshed here, through the one funnel every other
  // segment-driven view already re-renders through, so all seven places that
  // assign state.segments don't each have to know the chrome exists. Optional
  // on purpose: pages without the chrome script, and the first renderDaf()
  // that runs before it has loaded, simply skip it.
  window.DafSyncPlayerChrome?.refreshChapterMarkers();
}

// --- Vilna page-image view -------------------------------------------------
// Fetches a real Vilna-style daf page (via the daf-page proxy function, which
// forwards to shas.org's Daf PDF API) and rasterizes page 1 with pdf.js so it
// can be shown as a plain image. The pages are used with Shas.org's
// permission, on the condition that they stay free and are credited: see
// addDafPageCredit() below and /credits/.

// The credit under every printed daf, in the words Shas.org asks for
// (https://www.shas.org/daf-pdf/api/api-documentation.html). Made here, once,
// because four pages carry the printed daf. It shows only under a page that
// has been drawn (styles.css), and every link opens a new tab, so following
// one never stops the shiur.
const DAF_CREDIT_LINKS = {
  shas: 'https://www.shas.org/dafviewer/',
  hebrewBooks: 'https://www.hebrewbooks.org/shas',
  license: 'https://web.archive.org/web/20101028043253/http://hebrewbooks.org/media/terms.html',
};
function addDafPageCredit() {
  const wrap = $('vilnaPageWrap');
  if (!wrap || $('dafPageCredit')) return;
  const link = (href, text) => {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = text;
    return a;
  };
  const credit = document.createElement('div');
  credit.id = 'dafPageCredit';
  credit.className = 'daf-page-credit';
  const text = document.createElement('span');
  text.append(
    T('Scanned Shas provided courtesy of'), ' ', link(DAF_CREDIT_LINKS.shas, 'shas.org'), ', ',
    link(DAF_CREDIT_LINKS.hebrewBooks, 'hebrewbooks.org'), ' ', T('and Moznaim (הוצאת ח. וגשל).'), ' ',
    T('Redistributed free for non-commercial, educational use under the'), ' ',
    link(DAF_CREDIT_LINKS.license, T('HebrewBooks License')), '. ', link('/credits/', T('Credits')),
  );
  credit.append(text);
  wrap.after(credit);
  // The page's own height changes with the daf and the width of its pane.
  if (typeof ResizeObserver === 'function') new ResizeObserver(placeDafPageCredit).observe(wrap);
}
// Zooming only scales the page's picture (applyVilnaPageZoom), not the room it
// takes in the layout, so the credit is moved to where the page now ends.
function placeDafPageCredit() {
  const wrap = $('vilnaPageWrap');
  const credit = $('dafPageCredit');
  if (!wrap || !credit) return;
  const zoom = state.vilnaPageZoom || 1;
  const down = Math.round(wrap.offsetHeight * (zoom - 1));
  credit.style.transform = down ? `translateY(${down}px)` : '';
  credit.style.width = zoom > 1 ? `${Math.round(wrap.offsetWidth * zoom)}px` : '';
}

const PDFJS_VERSION = '6.1.200';
let pdfjsLibPromise = null;

function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import(`https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`)
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc =
          `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
        return lib;
      });
  }
  return pdfjsLibPromise;
}

const CANONICAL_TRACTATE_NAMES = [
  'Berakhot', 'Shabbat', 'Eruvin', 'Pesachim', 'Yoma', 'Sukkah', 'Beitzah', 'Rosh Hashanah',
  'Taanit', 'Megillah', 'Moed Katan', 'Chagigah', 'Yevamot', 'Ketubot', 'Nedarim', 'Nazir',
  'Sotah', 'Gittin', 'Kiddushin', 'Bava Kamma', 'Bava Metzia', 'Bava Batra', 'Sanhedrin',
  'Makkot', 'Shevuot', 'Avodah Zarah', 'Horayot', 'Zevachim', 'Menachot', 'Chullin', 'Bekhorot',
  'Arakhin', 'Temurah', 'Keritot', 'Meilah', 'Niddah'
];
const TRACTATE_NAME_BY_LOWERCASE = new Map(CANONICAL_TRACTATE_NAMES.map((name) => [name.toLowerCase(), name]));
// Namespaces a Chazarah Daf / Hebrew-shiur reading's alignment key so it
// never collides with the regular/English shiur's for the same daf -- must
// match exactly what trigger-ocr-job.mjs, save-video-link.mjs, and
// ocr-job.yml's publish step compute server-side. The two prefixes compose
// independently (a Hebrew Chazarah reading gets both), since the channel
// this site tracks publishes all four combinations as separate recordings.
const CHAZARAH_KEY_PREFIX = 'Chazarah-Daf-';
const HEBREW_KEY_PREFIX = 'Hebrew-';
// Namespaces the voice-recognition engine's own published alignment,
// separate from the caption-OCR engine's -- must match
// trigger-voice-job.mjs/voice-job.yml exactly. See refKey().
const VOICE_KEY_PREFIX = 'Voice-';

// How DafSync names a masechta on screen where that differs from Sefaria's name,
// which refs, files and keys keep: "Eruchin" (shared/masechtos.mjs).
// In Hebrew (i18n.js) the masechta and the daf are said in Hebrew: חולין פט ע״א.
const TRACTATE_DISPLAY_NAMES = { Arakhin: 'Eruchin' };
const I18N = window.DafSyncI18n || null;
const READER_HE = Boolean(I18N && I18N.he);
const T = (text) => (I18N ? I18N.t(text) : text);
// "Switch shiur" (two arrows), wherever a button for it is drawn.
const SWITCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8h12m0 0-3.2-3.2M18 8l-3.2 3.2M18 16H6m0 0 3.2-3.2M6 16l3.2 3.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function displayTractate(name) {
  if (READER_HE) {
    const hebrew = I18N.masechtaHebrew(name);
    if (hebrew) return hebrew;
  }
  return TRACTATE_DISPLAY_NAMES[name] || name;
}
function displayRef(ref) {
  if (READER_HE) return I18N.refName(String(ref || ''));
  return String(ref || '').replace(/^([A-Za-z][A-Za-z ]*?)(?=\s+\d)/, (name) => displayTractate(name));
}
// A shiur's own title is shown as its maggid wrote it, in whatever language
// that is, on the Hebrew site too: translate="no" keeps i18n.js from turning
// a title such as "Eruchin 5" into Hebrew. Only the page's own words are
// translated. With no title of its own, the daf's name stands in for one.
function showShiurTitle(label, fallback = '') {
  const el = $('lectureTitle');
  if (!el) return;
  if (label) {
    el.setAttribute('translate', 'no');
    el.textContent = label;
  } else {
    el.removeAttribute('translate');
    el.textContent = fallback;
  }
}

function parseDafRef(ref) {
  // Accepts both a bare daf ref ("Chullin 86a") and a segment ref, ignoring
  // an optional trailing segment number. Segment refs use two different
  // separators depending on where they came from: a synced alignment's
  // segments use a colon ("Chullin 86a:3", built server-side), while
  // loadDaf()'s own fresh-Sefaria-fetch fallback (used for any daf that
  // hasn't been through the sync pipeline yet) builds them with a dot
  // ("Chullin 88a.1", from `${sectionRef}.${index+1}`) -- both need to
  // parse here, or the Vilna page silently never loads for any such daf
  // (currentVilnaPageKey() reads state.segments[i].ref first and only
  // falls back to state.dafRef when that's empty, not when it's just
  // unparseable). The tractate name is normalized to its canonical
  // capitalization regardless of how it was typed/cased, since it flows
  // into case-sensitive lookups downstream (GitHub raw file paths, and
  // server-side tractate whitelists). Optional trailing " (Chazarah Daf)"
  // and " (Hebrew)" markers can appear in either order -- stripped in a
  // small loop rather than a fixed-order regex so "X (Hebrew) (Chazarah
  // Daf)" and "X (Chazarah Daf) (Hebrew)" both parse the same way. Neither
  // marker changes the Gemara text/page looked up (Sefaria and the Vilna
  // page/pagemap lookups always use tractate/daf/amud alone, never
  // .variant/.language), but each needs its own separate alignment/video,
  // which is what .variant/.language thread through refKey() for.
  let working = String(ref || '').trim();
  let variant = 'regular';
  let language = 'en';
  // Deliberately NOT anchored to the end of the string. Some published
  // alignments carry the marker in the MIDDLE of a segment ref -- e.g.
  // "Chullin 98b (Chazarah Daf):1", where the paragraph number follows it
  // -- and an end-anchored strip left those refs unparseable, which then
  // silently disabled everything keyed off a parsed ref: no Vilna page
  // (currentVilnaPageKey bails on a null parse), no word highlighting and
  // no tap-to-seek (the ref never normalized to the dot form word boxes
  // use). 24 of the 150 published alignments are in exactly that shape.
  // Each marker appears at most once, so a single non-anchored strip each
  // handles both orders and both positions.
  const chazarahMarker = /\s*\(Chazarah Daf\)/i;
  const hebrewMarker = /\s*\(Hebrew\)/i;
  if (chazarahMarker.test(working)) { variant = 'chazarah'; working = working.replace(chazarahMarker, ''); }
  if (hebrewMarker.test(working)) { language = 'he'; working = working.replace(hebrewMarker, ''); }
  let maggid = null;
  for (const entry of MAGGIDIM) {
    if (!entry.marker) continue;
    const markerPattern = new RegExp(`\\s*\\(${entry.marker}\\)`, 'i');
    if (markerPattern.test(working)) { maggid = entry.id; working = working.replace(markerPattern, ''); }
  }
  const match = /^(.+?)\s+(\d+)\s*([abAB])(?:[:.]\d+)?$/i.exec(working.trim());
  if (!match) return null;
  const typedTractate = match[1].trim();
  const tractate = TRACTATE_NAME_BY_LOWERCASE.get(typedTractate.toLowerCase()) || typedTractate;
  return {
    tractate,
    daf: Number(match[2]),
    amud: match[3].toLowerCase(),
    variant,
    language,
    maggid
  };
}

// Rebuilds a daf ref string with canonical tractate capitalization (e.g.
// "chullin 86a" -> "Chullin 86a"), used wherever a reader-typed ref is
// about to be saved/looked-up server-side, so it lands under the same
// key regardless of how it was typed. Falls back to the input unchanged
// if it doesn't parse as a daf ref at all. Preserves "(Chazarah Daf)"/
// "(Hebrew)" suffixes if the input had them, so re-canonicalizing an
// already-variant ref doesn't silently drop them.
function canonicalDafRef(ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return String(ref || '').trim();
  const variantSuffix = parsed.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (parsed.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(parsed.maggid);
  return `${parsed.tractate} ${parsed.daf}${parsed.amud}${variantSuffix}${languageSuffix}`;
}

// Strips a "(Chazarah Daf)" marker back down to the real Sefaria ref --
// Sefaria and shas.org only know the underlying tractate/daf/amud, never
// the shiur variant, so anything sent to them (or to the OCR engine's own
// Sefaria fetch) needs this instead of the display/storage ref.
function realDafRef(ref) {
  const parsed = parseDafRef(ref);
  return parsed ? `${parsed.tractate} ${parsed.daf}${parsed.amud}` : String(ref || '').trim();
}

// The ref one amud after the given one, in the same tractate/variant/
// language -- amud 'a' advances to 'b' on the same daf, 'b' advances to
// the next daf's 'a'. Used by loadDaf() to check whether the NEXT daf's
// own recording reviews the tail of THIS one as its lead-in (see
// seekToVilnaWord's forward-redirect) -- doesn't need to know a
// tractate's real last daf; asking about a ref past the end just gets an
// empty/404 response back like any other never-synced daf.
function nextDafRef(ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return null;
  const daf = parsed.amud === 'a' ? parsed.daf : parsed.daf + 1;
  const amud = parsed.amud === 'a' ? 'b' : 'a';
  const variantSuffix = parsed.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (parsed.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(parsed.maggid);
  return `${parsed.tractate} ${daf}${amud}${variantSuffix}${languageSuffix}`;
}

// The ref one amud before the given one -- 'b' goes back to 'a' on the same
// daf, 'a' to the previous daf's 'b' -- or null before the first daf there can
// be. The mirror of nextDafRef; Live Follow reads the amud before the one
// chosen too, as the regular alignments do, for a shiur that begins from the
// end of the previous daf.
function prevDafRef(ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return null;
  const daf = parsed.amud === 'b' ? parsed.daf : parsed.daf - 1;
  if (daf < 2) return null;
  const amud = parsed.amud === 'b' ? 'a' : 'b';
  const variantSuffix = parsed.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (parsed.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(parsed.maggid);
  return `${parsed.tractate} ${daf}${amud}${variantSuffix}${languageSuffix}`;
}

// Same Sefaria calendar lookup index.html's own hero card uses to find
// today's Daf Yomi -- duplicated here (rather than shared) since the two
// pages have no module system to share it through. Used by the Daf browser
// to default to today's daf instead of the picker's arbitrary first option.
// Returns a ref string like "Chullin 86a" (amud "a", the conventional
// starting point for a daf someone hasn't specified a side for), or null if
// the lookup fails or today isn't a Talmud Daf Yomi day.
async function fetchTodaysDafRef() {
  try {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    // Proxied the same way fetchSefariaParagraphs proxies text reads (try our
    // own Netlify Function first, fall straight to Sefaria directly if that
    // fails) -- this used to call sefaria.org straight from the browser, the
    // one Sefaria read in the codebase that skipped the proxy.
    let response;
    try {
      response = await fetch(`/api/sefaria-calendars?timezone=${encodeURIComponent(timezone)}`);
      if (!response.ok) throw new Error('Proxy unavailable');
    } catch {
      response = await fetch(`https://www.sefaria.org/api/calendars?timezone=${encodeURIComponent(timezone)}`);
    }
    if (!response.ok) throw new Error(`Sefaria returned ${response.status}`);
    const data = await response.json();
    const item = (data.calendar_items || []).find((i) => i.category === 'Talmud' && i.title?.en === 'Daf Yomi');
    if (!item) return null;
    const match = /^(.+?)\s+(\d+)$/.exec(String(item.displayValue?.en || '').trim());
    return match ? `${match[1]} ${match[2]}a` : null;
  } catch (error) {
    console.error('Could not load today’s daf.', error);
    return null;
  }
}

// Fetches a ref's full canonical text straight from Sefaria (proxied, with
// a direct-API fallback) and returns it as one entry per paragraph -- the
// same shape loadDaf()'s from-scratch fallback builds segments from, and
// what fillMissingDafText() below diffs a loaded alignment against. `ref`
// must already be Sefaria's own tractate/daf/amud form (see realDafRef),
// not a display ref carrying a "(Chazarah Daf)"/"(Hebrew)" marker.
async function fetchSefariaParagraphs(sefariaRef) {
  let response;
  try {
    response = await fetch(`/api/sefaria?ref=${encodeURIComponent(sefariaRef)}`);
    if (!response.ok) throw new Error('Proxy unavailable');
  } catch {
    response = await fetch(`https://www.sefaria.org/api/v3/texts/${encodeURIComponent(sefariaRef)}?version=source&version=translation&return_format=text_only`);
  }
  if (!response.ok) throw new Error(`Sefaria returned ${response.status}`);
  const data = await response.json();
  const versions = Array.isArray(data.versions) ? data.versions : [];
  const sourceVersion = versions.find((version) => String(version.language || '').toLowerCase().includes('hebrew')) || versions[0];
  const translationVersion = versions.find((version) => String(version.language || '').toLowerCase().includes('english')) || versions[1];
  const he = flattenText(sourceVersion?.text ?? data.he).map(stripHtml).filter(Boolean);
  const en = flattenText(translationVersion?.text ?? data.text).map(stripHtml).filter(Boolean);
  if (!he.length) throw new Error('No Hebrew text was returned for this reference.');
  return {
    heRef: data.heRef || sefariaRef,
    paragraphs: he.map((text, index) => ({
      ref: data.sectionRef ? `${data.sectionRef}.${index + 1}` : `${sefariaRef}.${index + 1}`,
      he: text,
      en: en[index] || ''
    }))
  };
}

// A published alignment (OCR or voice) only ever carries segments for
// canonical paragraphs a match actually covered at the time it was
// generated -- older published files predate build_outputs() filling that
// gap server-side (see caption_ocr_align.py's _fill_segment_gaps), and
// even a fresh one only fills gaps *between* matches, not a paragraph a
// relocalization jump skipped past entirely. Rather than requiring a slow
// re-run of the actual transcription just to get the rest of the daf's
// text on screen -- filling in missing text is a plain textual diff
// against Sefaria, nothing the engine needs to redo -- this reconciles
// state.segments against Sefaria's full paragraph list right after any
// server alignment loads, inserting an "estimated" placeholder row for
// any paragraph no segment covers at all, so the whole daf is always
// there to review/correct regardless of how old or partial the published
// file is. Returns true if it actually added anything.
async function fillMissingDafText(sefariaRef) {
  let paragraphs;
  try {
    ({ paragraphs } = await fetchSefariaParagraphs(sefariaRef));
  } catch (error) {
    console.error('Could not check for missing daf text.', error);
    return false;
  }
  const coveredRefs = new Set(state.segments.map((s) => s.ref));
  if (paragraphs.every((p) => coveredRefs.has(p.ref))) return false;

  // Anchor time for each paragraph already covered: the earliest segment
  // start touching it. Missing paragraphs interpolate/extrapolate a
  // placeholder time from their nearest covered neighbors, same approach
  // as _fill_segment_gaps server-side.
  const anchors = paragraphs.map((p) => {
    const covering = state.segments.filter((s) => s.ref === p.ref);
    return covering.length ? Math.min(...covering.map((s) => s.start)) : null;
  });

  const additions = [];
  for (let i = 0; i < paragraphs.length; i++) {
    if (anchors[i] != null) continue;
    let before = null, beforeIdx = -1;
    for (let j = i - 1; j >= 0; j--) { if (anchors[j] != null) { before = anchors[j]; beforeIdx = j; break; } }
    let after = null, afterIdx = -1;
    for (let j = i + 1; j < paragraphs.length; j++) { if (anchors[j] != null) { after = anchors[j]; afterIdx = j; break; } }
    let t;
    if (before != null && after != null) t = before + (after - before) * (i - beforeIdx) / (afterIdx - beforeIdx);
    else if (before != null) t = before + (i - beforeIdx);
    else if (after != null) t = Math.max(0, after - (afterIdx - i));
    else t = 0;
    const words = paragraphs[i].he.trim().split(/\s+/);
    additions.push({
      id: `${paragraphs[i].ref.replace(/\W+/g, '-').toLowerCase()}-fill`,
      ref: paragraphs[i].ref,
      start: Number(t.toFixed(2)),
      end: Number((t + 0.1).toFixed(2)),
      he: paragraphs[i].he,
      en: paragraphs[i].en,
      estimated: true,
      w0: 0,
      w1: words.length - 1
    });
  }
  if (!additions.length) {
    applySefariaEnglish(paragraphs);
    return false;
  }
  state.segments = stabilizeEstimatedSegments([...state.segments, ...additions].sort((a, b) => a.start - b.start));
  applySefariaEnglish(paragraphs);
  // bankVoiceCorrection() diffs state.segments against voiceCorrectionBaseline
  // by array position (see its own comment) -- since this just changed the
  // segment count, the baseline (captured by loadAlignmentData before this
  // ran) needs to be re-snapshotted now, or the newly-added placeholder rows
  // alone would look like a "correction" the moment Save draft is clicked,
  // with nothing the admin actually did yet to bank.
  if (state.voiceCorrectionBaseline) {
    state.voiceCorrectionBaseline = {
      ref: state.dafRef,
      segments: state.segments.map((s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he }))
    };
  }
  return true;
}

function applySefariaEnglish(paragraphs) {
  const byRef = new Map((paragraphs || []).map((paragraph) => [normalizeDafParagraphRef(paragraph.ref), paragraph.en || '']));
  let changed = false;
  for (const segment of state.segments) {
    if (segment.en) continue;
    const english = byRef.get(normalizeDafParagraphRef(segment.ref));
    if (!english) continue;
    segment.en = english;
    changed = true;
  }
  if (changed && state.activeIndex >= 0) updateReaderNotes(getCurrentTime(), state.activeIndex);
}

function mergeEstimatedGroup(group, start, end) {
  const first = group[0];
  const w0s = group.map((segment) => segment.w0).filter((value) => value != null);
  const w1s = group.map((segment) => segment.w1).filter((value) => value != null);
  return {
    ...first,
    he: group.map((segment) => segment.he).filter(Boolean).join(' '),
    en: group.map((segment) => segment.en).filter(Boolean).join(' '),
    start: Number(start.toFixed(2)),
    end: Number(Math.max(end, start).toFixed(2)),
    estimated: true,
    w0: w0s.length ? Math.min(...w0s) : first.w0,
    w1: w1s.length ? Math.max(...w1s) : first.w1,
  };
}

// Consecutive estimated placeholders are often a few hundredths of a second
// apart and look identical to real highlights. Merge each same-ref run so
// every visible piece lasts at least ~0.8s, without moving a real timestamp.
function stabilizeEstimatedSegments(segments) {
  const out = [];
  let i = 0;
  while (i < segments.length) {
    if (!segments[i].estimated) { out.push(segments[i]); i += 1; continue; }
    let j = i + 1;
    while (j < segments.length && segments[j].estimated && segments[j].ref === segments[i].ref) j += 1;
    const run = segments.slice(i, j);
    let nextReal = null;
    for (let k = j; k < segments.length; k += 1) {
      if (!segments[k].estimated) { nextReal = segments[k].start; break; }
    }
    const start = run[0].start;
    const limit = nextReal == null ? Infinity : nextReal;
    const room = Number.isFinite(limit) ? Math.max(0, limit - start) : run.length * MIN_ESTIMATED_VISIBLE;
    const slots = Math.max(1, Math.min(run.length, Math.floor(room / MIN_ESTIMATED_VISIBLE) || 1));
    for (let g = 0; g < slots; g += 1) {
      const from = Math.floor(g * run.length / slots);
      const to = Math.floor((g + 1) * run.length / slots);
      const group = run.slice(from, Math.max(to, from + 1));
      const gStart = start + (Number.isFinite(limit) ? (room * g) / slots : g * MIN_ESTIMATED_VISIBLE);
      let gEnd = start + (Number.isFinite(limit) ? (room * (g + 1)) / slots : (g + 1) * MIN_ESTIMATED_VISIBLE);
      if (!Number.isFinite(limit)) gEnd = Math.max(gEnd, gStart + MIN_ESTIMATED_VISIBLE);
      if (gEnd - gStart < MIN_ESTIMATED_VISIBLE && (!Number.isFinite(limit) || gStart + MIN_ESTIMATED_VISIBLE <= limit + 0.001)) {
        gEnd = gStart + MIN_ESTIMATED_VISIBLE;
      }
      if (Number.isFinite(limit)) gEnd = Math.min(gEnd, limit);
      out.push(mergeEstimatedGroup(group.length ? group : [run[Math.min(g, run.length - 1)]], gStart, Math.max(gEnd, gStart)));
    }
    i = j;
  }
  return out.sort((a, b) => a.start - b.start);
}

function setVilnaPageStatus(message, { keepCanvas = false } = {}) {
  const status = $('vilnaPageStatus');
  const text = $('vilnaPageStatusText');
  if (text) text.textContent = message;
  if (status) status.hidden = keepCanvas;
  // Replacing a page that is already on screen keeps that image up until
  // the next raster is ready. Hiding it here was the grey skeleton flash
  // every time the amud key flickered.
  if (!keepCanvas) $('vilnaPageCanvas').hidden = true;
}

function vilnaKeyFromRef(ref) {
  const parsed = parseDafRef(ref);
  return parsed ? `${parsed.tractate}|${parsed.daf}|${parsed.amud}` : null;
}

function resetVilnaFollow(ref = state.dafRef) {
  state.vilnaFollowKey = vilnaKeyFromRef(ref);
  state.vilnaFollowCandidate = null;
  state.vilnaFollowCount = 0;
  state.vilnaFollowSince = 0;
  state.vilnaFollowPhrase = -1;
  state.statusHoldText = '';
  state.statusHoldUntil = 0;
  state.dafWindowAnchor = 0;
}

// Real phrases only. Estimated fillers are what sprinkle the other amud
// through a run (Bekhorot 44a has 132 of them) and must not turn the page.
function segmentVilnaKey(segment) {
  if (!segment || segment.estimated) return null;
  return vilnaKeyFromRef(segment.ref);
}

// Bekhorot 44a (and 30a/31a, regular and Chazarah) review the previous amud
// in short phrases with 1–7s gaps. findSegmentAt goes idle in those gaps,
// and the page key used to fall back to the loaded daf — 43b, then 44a,
// then 43b, about once a phrase. A gap never turns the page. A new amud
// turns it after two real phrases, or after one phrase has been current
// for VILNA_FOLLOW_HOLD_S. A seek (immediate) turns at once.
// Returns true when the committed page changed.
function noteVilnaFollow(index, time, immediate) {
  if (!state.vilnaFollowKey) state.vilnaFollowKey = vilnaKeyFromRef(state.dafRef);
  if (index < 0) return false;
  const key = segmentVilnaKey(state.segments[index]);
  if (!key) return false;
  if (key === state.vilnaFollowKey) {
    state.vilnaFollowCandidate = null;
    state.vilnaFollowCount = 0;
    state.vilnaFollowPhrase = -1;
    return false;
  }
  if (immediate) {
    state.vilnaFollowKey = key;
    state.vilnaFollowCandidate = null;
    state.vilnaFollowCount = 0;
    state.vilnaFollowPhrase = -1;
    return true;
  }
  if (state.vilnaFollowCandidate !== key) {
    state.vilnaFollowCandidate = key;
    state.vilnaFollowCount = 1;
    state.vilnaFollowSince = time;
    state.vilnaFollowPhrase = index;
    return false;
  }
  if (index !== state.vilnaFollowPhrase) {
    state.vilnaFollowCount += 1;
    state.vilnaFollowPhrase = index;
  }
  if (state.vilnaFollowCount >= 2 || time - state.vilnaFollowSince >= VILNA_FOLLOW_HOLD_S) {
    state.vilnaFollowKey = key;
    state.vilnaFollowCandidate = null;
    state.vilnaFollowCount = 0;
    state.vilnaFollowPhrase = -1;
    return true;
  }
  return false;
}

// The daf shown can change mid-flight (a user seeking back and forth across
// an amud boundary while the previous page image/map fetch is still in the
// air) -- render/load calls below re-check this at every await point instead
// of trusting a value captured when they started, so a slow, now-stale
// response can never clobber a faster, newer one. Without this, the exact
// failure seen in practice: the canvas stayed on the old amud's image (which
// can have large blank stretches) while the *overlay* had already moved on
// to the new amud's word positions, landing highlights in blank space that
// belonged on a page that was no longer the one on screen.
function currentVilnaPageKey() {
  // The daf browser pins a page explicitly. Playback uses the committed
  // follow key, not whichever phrase (or gap) is active this tick.
  if (state.browsePageRef) {
    const pinned = parseDafRef(state.browsePageRef);
    if (!pinned) return { parsed: null, key: null };
    return { parsed: pinned, key: `${pinned.tractate}|${pinned.daf}|${pinned.amud}` };
  }
  const key = state.vilnaFollowKey || vilnaKeyFromRef(state.dafRef);
  if (!key) return { parsed: null, key: null };
  const [tractate, daf, amud] = key.split('|');
  const base = parseDafRef(state.dafRef) || {};
  return {
    parsed: { ...base, tractate, daf: Number(daf), amud },
    key,
  };
}

// The source PDF (proxied as-is from shas.org) is real vector text -- ~50
// embedded Type1C fonts, no raster /Image XObject anywhere in it -- so it's
// crisp at any resolution; shas.org isn't the quality ceiling. QUALITY_OVERSAMPLE
// renders noticeably above 1:1 device pixels so the page still looks sharp
// zoomed in a bit, and rerenderVilnaPageForZoom below re-rasterizes from the
// same cached page at a resolution matching the current zoom level instead of
// just CSS-stretching a fixed-resolution bitmap (which is blurry the same way
// stretching any raster image is, vector source or not).
const QUALITY_OVERSAMPLE = 1.6;
const MAX_CANVAS_WIDTH_PX = 2600;
let vilnaCanvasRenderQueue = Promise.resolve();

// PDF.js rejects if the same canvas is used by two render tasks at once.
// Reading Mode, fullscreen, and a pinch-zoom can all request a new raster
// size within the same moment, so serialize main-page paints. Each queued
// job reads the newest page/zoom dimensions before it is scheduled by its
// caller; a later job then naturally settles the canvas on the latest size.
function renderVilnaCanvas(page, canvas, viewport) {
  const job = async () => {
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  };
  vilnaCanvasRenderQueue = vilnaCanvasRenderQueue.catch(() => {}).then(job);
  return vilnaCanvasRenderQueue;
}

function vilnaPageRenderScale(baseViewportWidth, containerWidth, qualityMultiplier) {
  const scale = (containerWidth / baseViewportWidth) * (window.devicePixelRatio || 1) * QUALITY_OVERSAMPLE * qualityMultiplier;
  const maxScale = MAX_CANVAS_WIDTH_PX / baseViewportWidth;
  return Math.min(scale, maxScale);
}

async function renderVilnaPage() {
  const canvas = $('vilnaPageCanvas');
  const view = $('vilnaPlaceholder');
  // The daf card itself (not just the Vilna/text view-switch, checked via
  // view.hidden below) can be hidden now too -- while the alignment editor
  // is open, it takes this card's spot in the layout (see editModeButton).
  // A hidden ancestor reports 0 for every size measurement below, so
  // skip entirely rather than sizing the canvas off a bogus 0 width;
  // closeEditorButton re-calls this once the card is visible again.
  if (!canvas || !view || view.hidden || $('dafCard')?.hidden) return;
  if (state.deferVilnaRaster) return;

  // Follow the daf the video is actually on, not just whichever ref the
  // player started with -- a synced video can span more than one daf
  // (e.g. finishing 86a partway through and continuing into 86b), and
  // the Vilna page should turn with it.
  const { parsed, key } = currentVilnaPageKey();
  if (!parsed) {
    state.vilnaPageKey = null;
    setVilnaPageStatus('Load a daf reference to see the Vilna page image.');
    return;
  }
  if (state.vilnaPageKey === key) {
    // This page is already rendered -- but a render that started for a
    // DIFFERENT key may have hidden the canvas on its way in
    // (setVilnaPageStatus does that) and then bailed at its own
    // stillWanted() check without ever restoring it. That's what turned a
    // momentary daf excursion into a page that just went blank and stayed
    // blank: the excursion hid the canvas, the flip back landed here, and
    // this early return left it hidden. Restore instead of only returning.
    if (canvas.hidden) {
      $('vilnaPageStatus').hidden = true;
      canvas.hidden = false;
    }
    return;
  }
  if (state.vilnaPageLoadingKey === key) return;
  state.vilnaPageLoadingKey = key;
  const stillWanted = () => currentVilnaPageKey().key === key;

  const keepCanvas = Boolean(state.vilnaPageKey) && !canvas.hidden;
  setVilnaPageStatus(`Loading the Vilna page for ${parsed.tractate} ${parsed.daf}${parsed.amud}…`, { keepCanvas });
  try {
    const [lib, response] = await Promise.all([
      loadPdfJs(),
      fetch(`/api/daf-page?tractate=${encodeURIComponent(parsed.tractate)}&daf=${parsed.daf}&amud=${parsed.amud}`)
    ]);
    if (!stillWanted()) return;
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `Page image request failed (${response.status}).`);
    }
    const bytes = await response.arrayBuffer();
    const pdf = await lib.getDocument({ data: bytes }).promise;
    if (!stillWanted()) return;
    const page = await pdf.getPage(1);
    if (!stillWanted()) return;

    // Measure the canvas's actual containing block (.vilna-page-wrap), not
    // #vilnaPlaceholder itself -- that has 20px of padding, so using its
    // clientWidth overstates the space really available by 40px. That
    // overstated width got clamped back down by the canvas's own
    // max-width:100% rule when displayed, but the explicit pixel height set
    // below was computed from the same overstated width and never got
    // reclamped along with it -- stretching the displayed image out of its
    // real aspect ratio, which is exactly what would shift a highlight box
    // meant for a Gemara word onto the Rashi column next to it. Leaving
    // the CSS height:auto rule in charge (by not setting an explicit
    // height at all) keeps the display proportional to whatever width it
    // actually renders at, however that gets constrained.
    const containerWidth = $('vilnaPageWrap').clientWidth || view.clientWidth || 640;
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = vilnaPageRenderScale(baseViewport.width, containerWidth, 1);
    const viewport = page.getViewport({ scale });

    canvas.style.width = `${containerWidth}px`;
    canvas.style.removeProperty('height');
    await renderVilnaCanvas(page, canvas, viewport);
    if (!stillWanted()) return;

    state.vilnaPageKey = key;
    state.vilnaPdfPage = page;
    state.vilnaPdfContainerWidth = containerWidth;
    $('vilnaPageStatus').hidden = true;
    canvas.hidden = false;
    loadVilnaPageMap(parsed, stillWanted);
  } catch (error) {
    if (!stillWanted()) return;
    state.vilnaPageKey = null;
    setVilnaPageStatus(`Couldn't load the Vilna page for ${parsed.tractate} ${parsed.daf}${parsed.amud}: ${error.message}`);
  } finally {
    if (state.vilnaPageLoadingKey === key) state.vilnaPageLoadingKey = null;
  }
}

function pageMapKey(parsed) {
  return `${parsed.tractate.replace(/\s+/g, '-')}-${parsed.daf}${parsed.amud}`;
}

// Sefaria's text API returns paragraph refs with a period ("Chullin
// 81a.15"), while the page-OCR pipeline historically published the same
// refs with a colon ("Chullin 81a:15"). They identify the exact same text,
// but every word-highlight/seek lookup is intentionally an exact match. Put
// incoming page-map refs into Sefaria's canonical shape once at the boundary
// so the existing player, scanner, and Reading Mode all share one key.
function normalizeDafParagraphRef(ref) {
  return String(ref || '').trim()
    // A Vilna page/scan word box's ref is always the plain tractate/daf/
    // amud form, never carrying a "(Chazarah Daf)"/"(Hebrew)" marker (the
    // variant is tracked by the alignment's own key -- see refKey), so a
    // segment ref that does carry one could never string-equal the word
    // box it belongs to. Stripped here so both sides land in the same
    // shape, which is what the exact-string comparisons in
    // updateVilnaOverlay/updateScanOverlay/seekToVilnaWord all rely on.
    // No-op for the refs that were already plain.
    .replace(new RegExp(`\\s*\\((?:Chazarah Daf|Hebrew${MAGGIDIM.filter((m) => m.marker).map((m) => `|${m.marker}`).join('')})\\)`, 'gi'), '')
    .replace(/(\d+[ab])[:.](\d+)$/i, '$1.$2');
}

function normalizePageWordBoxes(wordBoxes) {
  return Array.isArray(wordBoxes)
    ? wordBoxes.map((box) => ({ ...box, ref: normalizeDafParagraphRef(box.ref) }))
    : [];
}

// The OCR pipeline (tools/caption-sync/page_ocr_align.py) deliberately reads
// the WHOLE page -- Gemara, Rashi, Tosafot, marginal reference columns, all
// of it -- and relies on matching against the *known* Gemara word list to
// pick out real Gemara words, rather than a fixed spatial crop (see that
// file's own comment on why: real pages don't hold Gemara to one constant
// column width). Rashi and Tosafot routinely quote the Gemara verbatim (a
// "dibur hamatchil") before commenting on it, so that textual match can
// occasionally succeed against the WRONG physical occurrence -- the
// quotation sitting in Rashi's or Tosafot's own column, not the real Gemara
// text. Reported directly: the "now playing" highlight sometimes jumping
// fully or partially into Rashi or Tosafot.
//
// textBlock (present on any page OCR'd since the pipeline's v2 output) is
// the Gemara column's own bounding box on that specific page, computed
// there from where the aligned words actually landed -- not a fixed
// fraction, since real pages don't hold Gemara to one constant width
// either. Filtering every word box to it here, once, at the one place a
// results file becomes state.vilnaPageMap, is what keeps every consumer
// (the click-target overlay, the "now playing" highlight, Select Text, the
// context menu's word lookup, ...) from ever drawing anything outside the
// Gemara column, rather than teaching each of them the same bounds check
// separately.
//
// A box's CENTER is what has to fall inside the block, not its whole
// extent -- a word right at the column's edge can have its own bounding
// box straddle the boundary by a pixel or two without actually being a
// misplaced word.
//
// No textBlock at all (an older, pre-v2 results file) leaves every box in
// place rather than filtering the page down to nothing: no bounds to check
// against is a reason to skip this pass, not to treat every word as out of
// bounds.
function restrictWordBoxesToGemaraBlock(wordBoxes, textBlock) {
  if (!textBlock) return wordBoxes;
  const { left, right, top, bottom } = textBlock;
  if (![left, right, top, bottom].every(Number.isFinite)) return wordBoxes;
  return wordBoxes.filter((box) => {
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    return cx >= left && cx <= right && cy >= top && cy <= bottom;
  });
}

// textBlock alone turned out not to be enough. The pipeline measures it from
// the matched words themselves, wrong ones included, so a single word matched
// in the outer margin stretches the block across the whole page and the check
// above lets everything through (Temurah 7a: a block from 3% to 91% of the
// page's width, for a Gemara column that runs from 34% to 61%). A highlight is
// one bar from the leftmost to the rightmost word of its line, so each of
// those words drew a bar out of the Gemara, across Rashi or Tosafot.
//
// So the column is worked out here from the words, in two steps:
//   1. chainWordBoxes: the longest run of words that reads the way a printed
//      column does (right to left along a line, then down to the next one).
//      A quotation matched in Rashi is a jump there and a jump back.
//   2. gemaraColumnRows: those words give each printed line's left and right
//      edges. They have to be per line, since the Gemara widens and narrows
//      down the page as the commentaries beside it run out.
// A word outside those lines loses its place, and gets the right one when the
// words around it leave only one (placeWordBoxesInGaps). A page with too few
// words to tell is left alone.
const GEMARA_EDGE_TOLERANCE = 0.012;

function wordBoxCentreY(box) {
  return box.y + box.h / 2;
}

// Each word with its place (order) in the whole amud's text, so the number of
// words missing between any two is known. A paragraph is taken to end at its
// last matched word, so across paragraphs that number is the fewest it can be.
function wordBoxesInTextOrder(wordBoxes) {
  const paragraphOf = (box) => Number(/(\d+)$/.exec(box.ref)?.[1] ?? 0);
  const words = wordBoxes
    .map((box) => ({ box, paragraph: paragraphOf(box), cy: wordBoxCentreY(box), order: 0 }))
    .sort((a, b) => a.paragraph - b.paragraph || a.box.wordIndex - b.box.wordIndex);
  const lastIndex = new Map();
  for (const word of words) lastIndex.set(word.paragraph, word.box.wordIndex);
  const startOf = new Map();
  let total = 0;
  for (const [paragraph, last] of lastIndex) {
    startOf.set(paragraph, total);
    total += last + 1;
  }
  for (const word of words) word.order = startOf.get(word.paragraph) + word.box.wordIndex;
  return words;
}

function chainWordBoxes(wordBoxes, pitch, typicalHeight) {
  const words = wordBoxesInTextOrder(wordBoxes);

  // What a jump costs, in words: a stray run shorter than two jumps (there
  // and back) is never worth taking.
  const JUMP_COST = 6;
  const LOOK_BACK = 200;
  const readsOn = (from, to) => {
    const missing = Math.max(0, to.order - from.order - 1);
    const down = to.cy - from.cy;
    const sameLine = Math.max(pitch * 0.6, Math.max(from.box.h, to.box.h) / 2);
    if (Math.abs(down) <= sameLine) {
      // One printed abbreviation can stand for several words of the text.
      if (from.box.x === to.box.x && from.box.y === to.box.y) return true;
      const gap = from.box.x - (to.box.x + to.box.w);
      if (gap > -0.012 && gap <= 0.035 + missing * 0.06) return true;
    }
    // A later line: no further down than the missing words could fill.
    return down > pitch * 0.35 && down / pitch <= 1.6 + missing / 3;
  };

  const best = [];
  const previous = [];
  let end = 0;
  for (let i = 0; i < words.length; i += 1) {
    // Print much smaller than the Gemara's own counts for little.
    const worth = words[i].box.h < typicalHeight * 0.6 ? 0.3 : 1;
    best[i] = worth;
    previous[i] = -1;
    for (let j = Math.max(0, i - LOOK_BACK); j < i; j += 1) {
      const score = best[j] + worth - (readsOn(words[j], words[i]) ? 0 : JUMP_COST);
      if (score > best[i]) {
        best[i] = score;
        previous[i] = j;
      }
    }
    if (best[i] > best[end]) end = i;
  }
  const chain = [];
  for (let i = end; i >= 0; i = previous[i]) chain.push(words[i].box);
  return chain;
}

function groupWordBoxesByLine(wordBoxes, pitch) {
  const lines = [];
  for (const box of [...wordBoxes].sort((a, b) => wordBoxCentreY(a) - wordBoxCentreY(b))) {
    const line = lines[lines.length - 1];
    if (line && wordBoxCentreY(box) - line.cy <= pitch * 0.5) {
      line.boxes.push(box);
      line.cy = medianOf(line.boxes.map(wordBoxCentreY));
    } else {
      lines.push({ cy: wordBoxCentreY(box), boxes: [box] });
    }
  }
  return lines;
}

// The largest group of words on one line with no gap wider than maxGap.
function largestWordCluster(boxes, maxGap) {
  const clusters = [];
  let leftEdge = -Infinity;
  for (const box of [...boxes].sort((a, b) => b.x - a.x)) {
    if (!clusters.length || leftEdge - (box.x + box.w) > maxGap) {
      clusters.push([box]);
      leftEdge = box.x;
    } else {
      clusters[clusters.length - 1].push(box);
      leftEdge = Math.min(leftEdge, box.x);
    }
  }
  return clusters.reduce((a, b) => (b.length > a.length ? b : a));
}

function wordBoxExtent(boxes) {
  return {
    left: Math.min(...boxes.map((box) => box.x)),
    right: Math.max(...boxes.map((box) => box.x + box.w)),
  };
}

// The Gemara's printed lines, as { cy, left, right }, or null when there is
// too little on the page to say.
function gemaraColumnRows(wordBoxes, pitch, typicalHeight) {
  const MIN_WORDS = 4;
  const fullSize = (box) => box.h >= typicalHeight * 0.6;
  const rows = groupWordBoxesByLine(chainWordBoxes(wordBoxes, pitch, typicalHeight).filter(fullSize), pitch)
    .map((line) => {
      const cluster = largestWordCluster(line.boxes, 0.07);
      const core = wordBoxExtent(largestWordCluster(cluster, 0.03));
      return { cy: line.cy, boxes: line.boxes, count: cluster.length, core, ...core };
    })
    .filter((row) => row.count >= MIN_WORDS);
  // Past a gap (words the OCR missed), a line only reaches as far as a line
  // near it does: the text is justified, so the real edges agree, and a word
  // in the next column over agrees with none of them.
  for (const row of rows) {
    const nearby = rows.filter((other) => other !== row && Math.abs(other.cy - row.cy) <= pitch * 2.5);
    for (const box of row.boxes) {
      const right = box.x + box.w;
      if (box.x < row.left && nearby.some((other) => Math.abs(other.core.left - box.x) < GEMARA_EDGE_TOLERANCE)) row.left = box.x;
      if (right > row.right && nearby.some((other) => Math.abs(other.core.right - right) < GEMARA_EDGE_TOLERANCE)) row.right = right;
    }
  }

  const overlap = (a, b) => (Math.min(a.right, b.right) - Math.max(a.left, b.left))
    / Math.min(a.right - a.left, b.right - b.left);
  const blocks = [];
  for (const row of rows) {
    const block = blocks[blocks.length - 1];
    const above = block?.[block.length - 1];
    const drop = above ? row.cy - above.cy : Infinity;
    // The very next line may stick out a long way (where the Gemara widens).
    if (drop <= pitch * 3.5 && overlap(row, above) > (drop <= pitch * 1.6 ? 0.15 : 0.6)) block.push(row);
    else blocks.push([row]);
  }
  if (!blocks.length) return null;
  const wordCount = (block) => block.reduce((sum, row) => sum + row.count, 0);
  const main = blocks.reduce((a, b) => (wordCount(b) > wordCount(a) ? b : a));
  if (main.length < 3) return null;
  const span = (block) => ({
    left: medianOf(block.map((row) => row.left)),
    right: medianOf(block.map((row) => row.right)),
  });
  // Other parts of the same column, e.g. either side of a new perek's title.
  const column = blocks.filter((block) => {
    if (block === main) return true;
    const enough = block.length > 1
      ? wordCount(block) >= 10
      : wordCount(block) >= 8 && main.some((row) => Math.abs(row.cy - block[0].cy) <= pitch * 5);
    return enough && overlap(span(block), span(main)) > 0.6;
  }).flat();

  // Lines the chain skipped (a repeated phrase matched out of order) that
  // still fill the column right beside a line already in it.
  const lines = groupWordBoxesByLine(wordBoxes.filter(fullSize), pitch);
  for (let grew = true; grew;) {
    grew = false;
    for (const line of lines) {
      if (column.some((row) => Math.abs(row.cy - line.cy) < pitch * 0.5)) continue;
      const beside = column.find((row) => {
        if (Math.abs(row.cy - line.cy) > pitch * 2.5) return false;
        const inside = line.boxes.filter((box) => box.x >= row.left - GEMARA_EDGE_TOLERANCE
          && box.x + box.w <= row.right + GEMARA_EDGE_TOLERANCE);
        if (inside.length < MIN_WORDS) return false;
        const cluster = largestWordCluster(inside, 0.07);
        const extent = wordBoxExtent(cluster);
        return cluster.length >= MIN_WORDS && extent.right - extent.left >= 0.6 * (row.right - row.left);
      });
      if (!beside) continue;
      column.push({ cy: line.cy, left: beside.left, right: beside.right });
      grew = true;
    }
  }
  return column;
}

// A word matched in the wrong column is still printed somewhere in the Gemara,
// and mostly there is only one place it can be: the empty stretch between the
// words before and after it. It goes there, sharing that stretch evenly with
// any other words missing from it, so the phrase it belongs to is still
// highlighted. Where the stretch is long or doesn't fit the number of words,
// the word is left out.
function placeWordBoxesInGaps(keptBoxes, droppedBoxes, column, pitch) {
  const MAX_MISSING = 6;
  const dropped = new Set(droppedBoxes);
  const words = wordBoxesInTextOrder([...keptBoxes, ...droppedBoxes]);
  // Where the printed line at this height starts and ends. The line's own
  // words can stop short of that (that is why there is a gap), so the lines
  // above and below it are asked too, and believed where they agree.
  const lineEdges = (cy) => {
    const reach = (rows) => (rows.length
      ? { left: Math.min(...rows.map((row) => row.left)), right: Math.max(...rows.map((row) => row.right)) }
      : null);
    const own = reach(column.filter((row) => Math.abs(row.cy - cy) <= pitch * 0.5));
    const above = reach(column.filter((row) => row.cy < cy - pitch * 0.5 && row.cy >= cy - pitch * 2.5));
    const below = reach(column.filter((row) => row.cy > cy + pitch * 0.5 && row.cy <= cy + pitch * 2.5));
    const agreed = above && below
      ? { left: Math.max(above.left, below.left), right: Math.min(above.right, below.right) }
      : null;
    if (!own || !agreed) return own || agreed;
    return { left: Math.min(own.left, agreed.left), right: Math.max(own.right, agreed.right) };
  };
  const placed = [];
  let before = null;
  for (let i = 0; i < words.length; i += 1) {
    if (!dropped.has(words[i].box)) { before = words[i]; continue; }
    let next = i;
    while (next < words.length && dropped.has(words[next].box)) next += 1;
    const run = words.slice(i, next);
    const after = words[next];
    i = next - 1;
    if (!before || !after) continue;
    const missing = after.order - before.order - 1;
    if (missing > MAX_MISSING) continue;
    // The empty stretch, right to left: on one line, or the end of a line and
    // the start of the next.
    const down = after.cy - before.cy;
    const afterRight = after.box.x + after.box.w;
    const stretches = [];
    if (Math.abs(down) <= pitch * 0.5) {
      stretches.push({ box: before.box, right: before.box.x, left: afterRight });
    } else if (down > 0 && down <= pitch * 1.5) {
      const upper = lineEdges(before.cy);
      const lower = lineEdges(after.cy);
      if (!upper || !lower) continue;
      stretches.push({ box: before.box, right: before.box.x, left: upper.left });
      stretches.push({ box: after.box, right: lower.right, left: afterRight });
    }
    const open = stretches.filter((stretch) => stretch.right - stretch.left >= 0.012);
    const share = open.reduce((sum, stretch) => sum + stretch.right - stretch.left, 0) / missing;
    if (!(share >= 0.012 && share <= 0.06)) continue;
    for (const word of run) {
      // Where this word's middle falls along the stretch(es).
      let along = (word.order - before.order - 0.5) * share;
      for (const { box, right, left } of open) {
        if (along > right - left) { along -= right - left; continue; }
        const from = Math.max(left, right - along - share * 0.45);
        const to = Math.min(right, right - along + share * 0.45);
        placed.push({ ...word.box, x: from, y: box.y, w: to - from, h: box.h });
        break;
      }
    }
  }
  return placed;
}

function keepWordBoxesInGemara(wordBoxes) {
  if (wordBoxes.length < 20) return wordBoxes;
  const pitch = pageLinePitch({ wordBoxes }) || 0.012;
  const column = gemaraColumnRows(wordBoxes, pitch, medianOf(wordBoxes.map((box) => box.h)));
  if (!column) return wordBoxes;
  const kept = [];
  const dropped = [];
  for (const box of wordBoxes) {
    const cy = wordBoxCentreY(box);
    const cx = box.x + box.w / 2;
    const nearby = column.filter((row) => Math.abs(row.cy - cy) <= pitch * 2.5);
    const inside = nearby.some((row) => Math.abs(row.cy - cy) <= pitch * 1.6)
      && nearby.some((row) => cx >= row.left - GEMARA_EDGE_TOLERANCE && cx <= row.right + GEMARA_EDGE_TOLERANCE);
    (inside ? kept : dropped).push(box);
  }
  return [...kept, ...placeWordBoxesInGaps(kept, dropped, column, pitch)];
}

function stopVilnaPagePoll() {
  if (state.vilnaPagePollTimer) {
    clearInterval(state.vilnaPagePollTimer);
    state.vilnaPagePollTimer = null;
  }
}

// Word-position highlighting on the Vilna page is a separate, optional
// layer on top of the page image: the image itself (renderVilnaPage) is
// already useful without it, so a failure or delay here should never
// disturb what's already on screen -- it just means no highlight overlay
// yet.
// renderVilnaWordBoxes groups this page's word boxes into clickable PHRASE
// regions using segment (alignment) boundaries -- but on the Daf browser, a
// page is routinely on screen with NO video loaded at all (onDafPickerChanged
// only sets state.browsePageRef and re-renders the page image; it never
// calls loadDaf, so state.segments stays whatever it was before, which is
// usually nothing for this page's own refs). Phrase boundaries only exist
// inside an alignment -- updateVilnaOverlay relies on the exact same
// state.segments for the same reason -- so when this page's own refs aren't
// already covered by whatever's loaded, fetch this page's by-ref alignment
// purely to learn where each phrase begins and ends. fetchServerAlignment is
// the same lightweight, video-free fetch loadDaf itself starts from; a real
// tap still goes through playWordInline -> loadDaf to actually load and
// play anything. Cached per page (vilnaFallbackSegmentsKey) so flipping back
// to an already-seen page doesn't refetch it.
async function ensureVilnaPageSegments(parsed, wordBoxes, stillWanted) {
  const refs = new Set(wordBoxes.map((box) => box.ref));
  const covered = new Set(state.segments.map((s) => s.ref));
  if (![...refs].some((ref) => !covered.has(ref))) return;
  const pageKey = pageMapKey(parsed);
  if (state.vilnaFallbackSegmentsKey === pageKey) return;
  const activeRef = state.browsePageRef || state.segments[state.activeIndex]?.ref || state.dafRef;
  // Tried in the same order loadDaf itself prefers (see its own dual-method
  // fetch) -- OCR-based text alignment first, voice recognition only if this
  // daf was never synced by the OCR engine at all.
  const fetched = activeRef
    ? (await fetchServerAlignment(activeRef)) || (await fetchServerAlignment(activeRef, { voice: true }))
    : null;
  if (!stillWanted()) return;
  state.vilnaFallbackSegmentsKey = pageKey;
  state.vilnaFallbackSegments = fetched?.segments || [];
}

function setVilnaPageMapStatus(parsed, status) {
  state.vilnaPageMapStatus = { ref: `${parsed.tractate} ${parsed.daf}${parsed.amud}`, status };
  // Live follow says so on the page when it is not going to be highlighted.
  window.dispatchEvent(new CustomEvent('dafsync:vilna-page', { detail: { reason: 'status', status } }));
}

async function loadVilnaPageMap(parsed, stillWanted = () => true) {
  stopVilnaPagePoll();
  setVilnaPageMapStatus(parsed, 'loading');
  state.vilnaPageMap = null;
  state.vilnaOverlayKey = '';
  state.vilnaFallbackSegments = [];
  state.vilnaFallbackSegmentsKey = null;
  $('vilnaPageOverlay').innerHTML = '';
  $('vilnaActiveOverlay').innerHTML = '';
  const key = pageMapKey(parsed);
  // Proxied through get-results-file.mjs, not fetched straight from
  // raw.githubusercontent.com -- see that function's own comment. Matters
  // especially here: a rate-limited fetch used to look identical to "never
  // OCR'd" and trigger a redundant re-sync job plus this same poll loop
  // hitting the same rate limit again.
  const resultUrl = `/api/get-results-file?path=${encodeURIComponent(`pages/${key}.json`)}`;

  const tryFetch = async () => {
    try {
      const response = await fetch(resultUrl);
      if (!stillWanted()) return true; // a newer page has since taken over; stop polling, apply nothing
      if (!response.ok) return false;
      const data = await response.json();
      if (!stillWanted()) return true;
      data.wordBoxes = keepWordBoxesInGemara(
        restrictWordBoxesToGemaraBlock(normalizePageWordBoxes(data.wordBoxes), data.textBlock),
      );
      state.vilnaPageMap = data;
      await ensureVilnaPageSegments(parsed, data.wordBoxes, stillWanted);
      if (!stillWanted()) return true;
      renderVilnaWordBoxes();
      updateVilnaOverlay(getCurrentTime());
      renderVilnaSelectTextWordTargets();
      renderVilnaNoteMarkers();
      window.DafHighlights?.renderVilnaOverlay();
      setVilnaPageMapStatus(parsed, 'ready');
      // Live follow draws its own light "just heard" bars over the page.
      window.dispatchEvent(new CustomEvent('dafsync:vilna-page', { detail: { reason: 'map' } }));
      return true;
    } catch {
      return false;
    }
  };

  if (await tryFetch()) return;
  if (!stillWanted()) return;

  try {
    const parsedResponse = await fetch('/api/trigger-page-ocr-job', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tractate: parsed.tractate, daf: parsed.daf, amud: parsed.amud }),
    });
    if (!parsedResponse.ok) {
      if (stillWanted()) setVilnaPageMapStatus(parsed, 'unavailable');
      return;
    }
  } catch {
    if (stillWanted()) setVilnaPageMapStatus(parsed, 'unavailable');
    return;
  }
  if (!stillWanted()) return;
  setVilnaPageMapStatus(parsed, 'preparing');

  const startedAt = Date.now();
  state.vilnaPagePollTimer = setInterval(async () => {
    if (Date.now() - startedAt > 3 * 60 * 1000) {
      stopVilnaPagePoll();
      if (stillWanted()) setVilnaPageMapStatus(parsed, 'unavailable');
      return;
    }
    if (await tryFetch()) stopVilnaPagePoll();
  }, 5000);
}

const VILNA_ZOOM_MIN = 0.5;
const VILNA_ZOOM_MAX = 4;
const VILNA_ZOOM_STEP = 0.2;
// The daf's zoom and where the page sits across the pane (left, centre,
// right), remembered on this device. "Fit page" is kept as a mode, so the
// whole page fits again on a differently sized screen.
const VILNA_VIEW_KEY = 'dafsync.dafView';
const VILNA_ALIGN_FRACTION = { left: 0, center: 0.5, right: 1 };
// Remembered on a computer only. A phone opens every daf fitting its width:
// a pinch there is for the moment, and a remembered one opened every shiur
// zoomed in.
function vilnaViewRemembered() {
  return !window.matchMedia('(pointer: coarse), (hover: none)').matches;
}
function loadVilnaView() {
  if (!vilnaViewRemembered()) {
    try { localStorage.removeItem(VILNA_VIEW_KEY); } catch { /* nothing saved */ }
    return;
  }
  try {
    const saved = JSON.parse(localStorage.getItem(VILNA_VIEW_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    if (saved.align in VILNA_ALIGN_FRACTION) state.vilnaPageAlign = saved.align;
    if (saved.fit === 'page') state.vilnaZoomFit = 'page';
    const zoom = Number(saved.zoom);
    if (Number.isFinite(zoom)) state.vilnaPageZoom = Math.max(VILNA_ZOOM_MIN, Math.min(VILNA_ZOOM_MAX, zoom));
  } catch { /* defaults */ }
}
function saveVilnaView() {
  if (!vilnaViewRemembered()) return;
  try {
    localStorage.setItem(VILNA_VIEW_KEY, JSON.stringify({ zoom: state.vilnaPageZoom, align: state.vilnaPageAlign, fit: state.vilnaZoomFit || null }));
  } catch { /* this visit only */ }
}

// A plain CSS transform on the page's own wrap, not a re-render -- the
// canvas and the per-word click targets inside it scale together as one
// visual unit, so clicking a word to seek keeps working unchanged at any
// zoom level, and .daf-scroll's existing overflow:auto lets the reader pan
// around a zoomed-in page for free.
function applyVilnaPageZoom() {
  const wrap = $('vilnaPageWrap');
  const zoom = state.vilnaPageZoom;
  const fraction = VILNA_ALIGN_FRACTION[state.vilnaPageAlign] ?? 0.5;
  // Narrower than the pane: shift it left, to the centre or right. Wider:
  // the scroll position does that (alignVilnaPageScroll).
  const spare = wrap ? wrap.offsetWidth * (1 - zoom) : 0;
  const shift = zoom < 1 ? Math.round(spare * fraction) : 0;
  if (wrap) wrap.style.transform = `${shift ? `translateX(${shift}px) ` : ''}scale(${zoom})`;
  placeDafPageCredit();
  const label = $('vilnaZoomLabel');
  if (label) label.textContent = `${Math.round(zoom * 100)}%`;
  for (const button of document.querySelectorAll('#vilnaZoomControls [data-daf-align]')) {
    button.setAttribute('aria-pressed', String(button.dataset.dafAlign === state.vilnaPageAlign));
  }
  const fitPage = $('vilnaFitPageButton');
  if (fitPage) fitPage.setAttribute('aria-pressed', String(state.vilnaZoomFit === 'page'));
  // Zooming changes the active words' screen coordinates even while the
  // shiur is paused, outside the normal playback-update path.
  scheduleReadingVideoFollow(false, 180);
}

// Horizontal scroll that puts a page wider than the pane at its left edge,
// centre or right edge.
function alignVilnaPageScroll() {
  const scroller = $('dafScroll');
  if (!scroller) return;
  const spare = scroller.scrollWidth - scroller.clientWidth;
  if (spare <= 0) return;
  scroller.scrollLeft = Math.round(spare * (VILNA_ALIGN_FRACTION[state.vilnaPageAlign] ?? 0.5));
}
// The zoom that shows the whole page, top to bottom, in the pane.
function vilnaFitPageZoom() {
  const wrap = $('vilnaPageWrap');
  const scroller = $('dafScroll');
  if (!wrap || !scroller || !wrap.offsetHeight) return 1;
  const bar = $('vilnaZoomControls');
  const barH = bar && bar.offsetParent ? bar.offsetHeight + 14 : 0;
  const room = scroller.clientHeight - barH - 12;
  return Math.max(VILNA_ZOOM_MIN, Math.min(1, room / wrap.offsetHeight));
}
function setVilnaPageZoom(zoom, { keepFit = false, align = true } = {}) {
  if (!keepFit) state.vilnaZoomFit = null;
  state.vilnaPageZoom = Math.max(VILNA_ZOOM_MIN, Math.min(VILNA_ZOOM_MAX, zoom));
  applyVilnaPageZoom();
  if (align) requestAnimationFrame(alignVilnaPageScroll);
  saveVilnaView();
  // The CSS transform above gives instant visual feedback by stretching the
  // existing bitmap (blurry past its native resolution, same as stretching
  // any image); this re-rasterizes the same cached vector page at a
  // resolution matching the new zoom so it settles crisp a moment later.
  // Debounced so rapid clicks/wheel ticks don't each trigger a full
  // pdf.js render pass.
  clearTimeout(state.vilnaZoomRerenderTimer);
  state.vilnaZoomRerenderTimer = setTimeout(rerenderVilnaPageForZoom, 220);
}

async function rerenderVilnaPageForZoom() {
  const page = state.vilnaPdfPage;
  const canvas = $('vilnaPageCanvas');
  if (!page || !canvas || canvas.hidden) return;
  const key = state.vilnaPageKey;
  const containerWidth = state.vilnaPdfContainerWidth || canvas.clientWidth || 640;
  const baseViewport = page.getViewport({ scale: 1 });
  // Only the zoomed-in case needs a fresh, higher-resolution rasterization --
  // zooming back out is already covered by the baseline render's own
  // QUALITY_OVERSAMPLE headroom, so skip the redundant re-render.
  const qualityMultiplier = Math.max(1, state.vilnaPageZoom);
  const scale = vilnaPageRenderScale(baseViewport.width, containerWidth, qualityMultiplier);
  const viewport = page.getViewport({ scale });
  if (Math.round(viewport.width) === canvas.width) return; // already at this resolution (e.g. capped by MAX_CANVAS_WIDTH_PX)
  // The per-word click targets are positioned in percentages of the wrap's
  // CSS layout box (unchanged here -- only the canvas's internal pixel
  // resolution is), so they stay aligned without needing to be rebuilt.
  await renderVilnaCanvas(page, canvas, viewport);
  // The highlight bars are snapped to ink measured off this canvas (see
  // measureInkBands), so a fresh raster means a fresh measurement. Clear
  // the repaint guard to force one -- and this also recovers the case
  // where the first paint happened before there were any pixels to read.
  state.vilnaOverlayKey = '';
  updateVilnaOverlay(getCurrentTime());
  updateVilnaMarkTarget();
  window.dispatchEvent(new CustomEvent('dafsync:vilna-page', { detail: { reason: 'raster' } }));
}

// A phone drops a large canvas's pixels while the browser is in the
// background, and the daf came back white until a zoom drew it again. Coming
// back, it is drawn again from the page already loaded (no new download).
async function redrawVilnaPageAfterReturn() {
  const page = state.vilnaPdfPage;
  const canvas = $('vilnaPageCanvas');
  if (!page || !canvas || canvas.hidden || !canvas.width) return;
  const containerWidth = state.vilnaPdfContainerWidth || canvas.clientWidth || 640;
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = vilnaPageRenderScale(baseViewport.width, containerWidth, Math.max(1, state.vilnaPageZoom));
  await renderVilnaCanvas(page, canvas, page.getViewport({ scale }));
  state.vilnaOverlayKey = '';
  updateVilnaOverlay(getCurrentTime());
  window.dispatchEvent(new CustomEvent('dafsync:vilna-page', { detail: { reason: 'raster' } }));
}
let vilnaHiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { vilnaHiddenAt = Date.now(); return; }
  if (vilnaHiddenAt && Date.now() - vilnaHiddenAt > 400) redrawVilnaPageAfterReturn().catch(() => {});
});
// Back from another app without the tab ever reporting hidden (some phones),
// or restored from the back/forward cache.
window.addEventListener('pageshow', (event) => { if (event.persisted) redrawVilnaPageAfterReturn().catch(() => {}); });
window.addEventListener('focus', () => {
  if (vilnaHiddenAt && Date.now() - vilnaHiddenAt > 400) return; // the visibilitychange above has it
  const canvas = $('vilnaPageCanvas');
  if (!canvas || canvas.hidden || !canvas.width) return;
  // Only when the pixels really went: one pixel of the page's paper is white
  // with full opacity; a dropped canvas reads as transparent.
  try {
    const [, , , alpha] = canvas.getContext('2d').getImageData(Math.floor(canvas.width / 2), 4, 1, 1).data;
    if (alpha === 0) redrawVilnaPageAfterReturn().catch(() => {});
  } catch { /* unreadable: leave it */ }
});

// Set when Split should survive leaving fullscreen (the fullscreen button,
// or an Esc that a menu already consumed). A bare fullscreenchange — Chrome
// eats Esc to leave fullscreen and never delivers the key — leaves Split too.
let suppressSplitExitOnFullscreenChange = false;

function ensureDafFullscreenExit() {
  let button = $('dafFullscreenExit');
  if (button) return button;
  const header = document.querySelector('#dafCard .daf-header, #dafCard .card-heading, #dafCard > header');
  if (!header) return null;
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'dafFullscreenExit';
  button.className = 'daf-fullscreen-exit';
  button.textContent = 'Exit';
  button.title = 'Exit fullscreen';
  button.setAttribute('aria-label', 'Exit fullscreen');
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleVilnaFullscreen();
  });
  const tools = header.querySelector('.daf-tools, .daf-heading-tools');
  if (tools) tools.append(button);
  else header.append(button);
  return button;
}

function toggleVilnaFullscreen() {
  ensureDafFullscreenExit();
  const card = document.querySelector('.daf-card');
  if (!card) return;
  // In Reading Mode and in Split View, the live player is a SIBLING of the
  // daf card (never a descendant -- see this feature's own opening comment
  // on why neither mode ever reparents either one). Browser fullscreen only
  // paints the chosen element and its descendants, so fullscreen the shared
  // watch surface to keep both the daf and the video visible without moving/
  // reloading the YouTube iframe. Everywhere else the daf card remains the
  // correct, smaller fullscreen target.
  const watchSurface = card.closest('.watch-layout');
  const wantsSharedSurface = state.readingModeEnabled || state.viewerMode === 'split';
  const target = wantsSharedSurface && watchSurface ? watchSurface : card;
  const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
  // The video alone is fullscreen (Split's other fullscreen button): switch
  // straight to the video and the daf, rather than just leaving fullscreen.
  if (fullscreenElement && fullscreenElement !== target && state.viewerMode === 'split' && target.contains(fullscreenElement)) {
    const request = target.requestFullscreen || target.webkitRequestFullscreen;
    if (request) {
      Promise.resolve(request.call(target)).catch(() => {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) Promise.resolve(exit.call(document)).catch(() => {});
      });
      return;
    }
  }
  if (fullscreenElement) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (state.viewerMode === 'split') suppressSplitExitOnFullscreenChange = true;
    if (exit) {
      Promise.resolve(exit.call(document)).catch((error) => {
        suppressSplitExitOnFullscreenChange = false;
        showToast(`Could not exit fullscreen: ${error.message}`, 'error');
      });
    }
    return;
  }
  const request = target.requestFullscreen || target.webkitRequestFullscreen;
  if (!request) return showToast('Fullscreen is not available in this browser.', 'error');
  Promise.resolve(request.call(target)).catch((error) => showToast(`Fullscreen not available: ${error.message}`, 'error'));
}

// Word/segment taps across every daf view (Vilna page, scanned photo, video
// overlay, plain text) share this -- a short buzz confirming the tap
// registered. Android's Chrome/WebView support the Vibration API; iOS Safari
// has never implemented it (a hard platform limitation with no workaround
// from a web page), so this is a silent no-op there rather than something
// that needs feature-specific handling per call site.
function hapticTap() {
  navigator.vibrate?.(15);
  window.noteDafWordTap?.();
}

// Renders one clickable region per PHRASE (segment) rather than per word --
// grouped into per-printed-line rects the same way updateVilnaOverlay
// already groups the CURRENTLY PLAYING phrase (see groupBoxesIntoLineRects),
// so a phrase's hit-region is exactly the shape of its own printed text
// instead of a stack of individually oversized (see the old .vilna-word-box
// CSS transform, now removed) word boxes whose padding routinely bled into
// the line above or below and stole taps meant for a neighboring word -- a
// real report of exactly that. There is deliberately no way left to select
// one word out of the phrase it belongs to: hovering or clicking always
// means the whole phrase, matching how the video was only ever going to
// seek to that phrase's own start regardless of which word inside it got
// tapped (segment-level timing, not word-level, is what every alignment
// actually has reliably -- voice sync in particular only ever populates
// wordTimeline sparsely).
//
// markSegmentAtVilnaWord/seekToVilnaWord/playWordInline all already resolve
// a (ref, wordIndex) pair back to *the segment that pair falls within*, not
// to that literal word -- so passing each phrase's own first word (w0)
// through those same, already-correct functions is enough on its own; none
// of their seek/mark logic needed to change for this.
// state.segments alone (whichever video is actually loaded, if any) is
// preferred; ensureVilnaPageSegments's video-free fallback only fills in
// refs state.segments doesn't already cover (e.g. the Daf browser showing a
// page with nothing loaded yet), so a real loaded video's own segments are
// never shadowed by the fallback's. Shared by renderVilnaWordBoxes (phrase
// click regions) and renderVilnaUnmatchedWords (admin coverage-gap
// diagnostic) -- both need the same "what do we actually know about this
// page's phrases" view.
function effectiveVilnaSegments() {
  const covered = new Set(state.segments.map((s) => s.ref));
  return state.segments.concat(
    (state.vilnaFallbackSegments || []).filter((s) => !covered.has(s.ref))
  );
}

function renderVilnaWordBoxes() {
  const overlay = $('vilnaPageOverlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  if (!state.vilnaPageMap) return;

  const segments = effectiveVilnaSegments();

  // The same physical phrase can appear more than once (a ref's alignment
  // occasionally still carries this -- see markSegmentAtVilnaWord's own
  // comment on repeated occurrences), and rendering it twice would just
  // stack two exactly-overlapping, functionally-identical hit-regions. One
  // entry per distinct span, kept in first-seen (chronological) order.
  const spans = new Map(); // spanKey -> segment index
  segments.forEach((segment, index) => {
    const spanKey = `${segment.ref}:${segment.w0}:${segment.w1}`;
    if (!spans.has(spanKey)) spans.set(spanKey, index);
  });

  const bands = vilnaInkBands(state.vilnaPageMap);
  for (const index of spans.values()) {
    const segment = segments[index];
    const hasRange = segment.w0 !== null && segment.w1 !== null;
    const boxes = state.vilnaPageMap.wordBoxes
      .filter((box) => box.ref === segment.ref
        && (!hasRange || (box.wordIndex >= segment.w0 && box.wordIndex <= segment.w1)))
      .sort((a, b) => a.wordIndex - b.wordIndex);
    if (!boxes.length) continue;

    const els = groupBoxesIntoLineRects(boxes, state.vilnaPageMap, bands).map((rect) => {
      const el = document.createElement('div');
      el.className = 'vilna-phrase-box';
      el.style.left = `${rect.left * 100}%`;
      el.style.top = `${rect.top * 100}%`;
      el.style.width = `${rect.width * 100}%`;
      el.style.height = `${rect.height * 100}%`;
      overlay.appendChild(el);
      return el;
    });
    // A phrase spanning several printed lines is several separate rect
    // elements -- hovering any one of them highlights all of them together
    // (plain CSS :hover can't reach sibling elements on its own), and any
    // of them is an equally valid click target for the same phrase.
    const wordIndex = segment.w0 ?? 0;
    if (segment.estimated) for (const el of els) el.classList.add('estimated');
    const onEnter = () => { for (const el of els) el.classList.add('phrase-hover'); };
    const onLeave = () => { for (const el of els) el.classList.remove('phrase-hover'); };
    const onClick = () => {
      hapticTap();
      // The Interactive Daf page is the book on its own: a tap on a word
      // opens that word's menu (daf-context-menu.js listens on the page
      // itself, so every word answers, not only the phrases drawn here), and
      // the menu is where a shiur is brought up. Live follow keeps its own
      // tap: it says where the reading is.
      if (state.browseMode) {
        if (state.liveFollow?.active) playWordInline(segment.ref, wordIndex);
      } else if (state.vilnaMarkMode) markSegmentAtVilnaWord(segment.ref, wordIndex);
      else if (state.segments.includes(segment)) activatePhrase(state.segments.indexOf(segment));
      else seekToVilnaWord(segment.ref, wordIndex);
    };
    for (const el of els) {
      el.addEventListener('pointerenter', onEnter);
      el.addEventListener('pointerleave', onLeave);
      el.addEventListener('click', onClick);
    }
  }
  updateVilnaMarkTarget();
  scheduleReadingVideoFollow(true, 0);
  renderVilnaUnmatchedWords();
}

// --- Select text: select a continuous word range on the printed page to
// act on via the right-click context menu -- add a note, highlight, copy,
// look up, flag, search (see the notes.js/highlights.js/daf-context-menu.js
// companion files for what each action then does with it) -----------------
//
// Reader-facing, unlike vilnaMarkMode above -- gated by whether a daf is
// loaded at all, not by admin status. A dedicated overlay layered ON TOP OF
// renderVilnaWordBoxes's own phrase-click overlay (later in the DOM, so it
// wins any click while it's the one with pointer-events:auto -- see
// .vilna-page-wrap.select-text-mode in styles.css), rather than touching
// that overlay's own click handling at all: turning select-text mode on
// doesn't change what a word click means anywhere else, it just shadows it
// while active.
//
// One hit-div per individual word (not grouped into phrase/line rects like
// every other overlay here) -- selection needs to know exactly which word
// the pointer is over, which a merged multi-word rect can't answer. Built
// lazily, only once select-text mode is actually turned on for this page
// (see toggleVilnaSelectTextMode), since most readers will never open it.
function renderVilnaSelectTextWordTargets() {
  const overlay = $('vilnaSelectTextWordOverlay');
  if (!overlay || !state.vilnaSelectTextMode || !state.vilnaPageMap) return;
  const key = `${state.vilnaPageMap.tractate} ${state.vilnaPageMap.daf}${state.vilnaPageMap.amud}`;
  if (state.selectTextWordTargetsKey === key) return; // already built for this page
  state.selectTextWordTargetsKey = key;
  overlay.innerHTML = '';
  for (const box of state.vilnaPageMap.wordBoxes) {
    const el = document.createElement('div');
    el.className = 'vilna-select-text-word-target';
    el.style.left = `${box.x * 100}%`;
    el.style.top = `${box.y * 100}%`;
    el.style.width = `${box.w * 100}%`;
    el.style.height = `${box.h * 100}%`;
    el.addEventListener('pointerdown', (event) => {
      // button 0 is the primary button (left click, touch, pen) -- a
      // right-click (button 2) inside an ALREADY-selected word must reach
      // the context menu as a right-click on that whole selection (see
      // vilnaTargetAt in daf-context-menu.js), not restart/reshape the
      // selection out from under it.
      if (event.button !== 0) return;
      event.preventDefault(); // no native text-selection/drag-image on tap
      // Drag/tap-to-extend across the reading order is disabled for now --
      // reported directly: tapping a word further down the page could
      // extend the selection from its old anchor all the way there,
      // highlighting a huge chunk of intervening text. A plain tap now
      // always starts a FRESH single-word selection instead (extendTextSelection
      // itself still knows how to extend -- see selectVilnaPhrase -- this
      // only stops a tap on the page from doing it). A tap on a word that's
      // already inside the CURRENT selection leaves it untouched rather
      // than collapsing it to that one word, so long-pressing INSIDE a
      // selection (to act on the whole thing from the context menu -- e.g.
      // "Add note on this passage") can't shrink the selection out from
      // under itself before the menu even opens.
      const selection = state.textSelection;
      const alreadySelected = selection?.runs?.some((run) => run.ref === box.ref
        && box.wordIndex >= run.start && box.wordIndex <= run.end);
      if (alreadySelected) return;
      state.textSelection = null;
      extendTextSelection(box.ref, box.wordIndex);
    });
    overlay.appendChild(el);
  }
}

// Word boxes for the CURRENT Vilna page, ordered the way a reader actually
// reads the printed page -- top line to bottom line, right to left within
// each line (Hebrew) -- rather than however build-page-cache happened to
// list them. Reuses pageLinePitch's own row-splitting exactly (see its own
// sort key, (a.y - b.y) || (b.x - a.x)) so this agrees with every other
// place on the page that already reasons about line layout, instead of
// inventing a second notion of "reading order." A drag/selection needs this
// to turn "from word A to word B" into a well-defined span regardless of
// which refs A and B belong to -- refs and their own word indices say
// nothing about how one paragraph's words interleave with the next one's on
// the actual printed page.
//
// Cached per pageMap object (a fresh object every page load/re-sync, same
// lifetime linePitchCache already keys off) rather than recomputed on every
// pointerenter during a fast drag across a few hundred words.
const vilnaReadingOrderCache = new WeakMap();
function vilnaReadingOrder(pageMap) {
  if (!pageMap?.wordBoxes?.length) return { boxes: [], indexOf: new Map() };
  const cached = vilnaReadingOrderCache.get(pageMap);
  if (cached) return cached;
  const sorted = [...pageMap.wordBoxes].sort((a, b) => (a.y - b.y) || (b.x - a.x));
  const boxes = splitBoxesIntoRows(sorted).flat();
  const indexOf = new Map(boxes.map((box, i) => [`${box.ref}:${box.wordIndex}`, i]));
  const result = { boxes, indexOf };
  vilnaReadingOrderCache.set(pageMap, result);
  return result;
}

// Collapses a reading-order slice of word boxes into contiguous per-ref
// runs -- a drag that never leaves one ref/segment produces exactly one run
// (the same shape a selection always had before this generalized beyond
// one ref), a drag that crosses into another paragraph produces one run per
// ref it touches, in the order it touched them.
function groupBoxesIntoRuns(orderedBoxes) {
  const runs = [];
  for (const box of orderedBoxes) {
    const last = runs[runs.length - 1];
    if (last && last.ref === box.ref) {
      last.start = Math.min(last.start, box.wordIndex);
      last.end = Math.max(last.end, box.wordIndex);
    } else {
      runs.push({ ref: box.ref, start: box.wordIndex, end: box.wordIndex });
    }
  }
  return runs;
}

// Grows an EXISTING selection from its ORIGINAL anchor word to `ref`/
// `wordIndex`, in READING order. Not wired to any tap/drag gesture on the
// page itself right now (see renderVilnaSelectTextWordTargets -- disabled
// there for being too easy to trigger by accident, reported directly as
// highlighting a huge chunk of the page from one stray tap); still used
// directly by selectVilnaPhrase, which calls it twice (once per end of the
// phrase) to build a real multi-word span deliberately rather than by
// gesture. Nothing here resets the anchor or is limited to one ref; only
// clearTextSelection (the × button, or a selection getting saved) does
// that, or selectVilnaWord/selectVilnaPhrase starting a fresh one.
function extendTextSelection(ref, wordIndex) {
  const { boxes, indexOf } = vilnaReadingOrder(state.vilnaPageMap);
  const index = indexOf.get(`${ref}:${wordIndex}`);
  if (index == null) return; // the box this came from wasn't built from this same page map
  const anchorIndex = state.textSelection ? state.textSelection.anchorIndex : index;
  const lo = Math.min(anchorIndex, index);
  const hi = Math.max(anchorIndex, index);
  state.textSelection = { anchorIndex, runs: groupBoxesIntoRuns(boxes.slice(lo, hi + 1)) };
  updateTextSelectionOverlay();
  // The "now playing" blue rect excludes whatever the selection now covers
  // (see updateVilnaOverlay) so a selected word never shows both highlights
  // layered on top of each other -- that only takes effect on the next
  // redraw, and updateVilnaOverlay's own dedup guard would otherwise leave
  // a stale blue rect showing until the next 100ms playback tick forces one.
  updateVilnaOverlay();
}

function clearTextSelection() {
  state.textSelection = null;
  updateTextSelectionOverlay();
  updateVilnaOverlay();
}

// Renders the gold highlight over the current selection -- one rect PER RUN
// (see groupBoxesIntoRuns), reusing groupBoxesIntoLineRects the exact same
// way updateVilnaOverlay's own "playing right now" highlight does above, so
// a multi-line (or multi-ref) selection reads as clean per-line bars
// instead of the old oversized-per-word boxes this project already moved
// away from once -- see .vilna-phrase-box's own comment. Also shows/hides
// the floating "Add note" action bar. Also used to briefly highlight an
// EXISTING note's range when its margin marker is clicked (see
// renderVilnaNoteMarkers/highlightTextRange below) -- same overlay either
// way, since visually it's the same thing: these words, and here's what to
// do about them.
function updateTextSelectionOverlay() {
  const overlay = $('vilnaSelectTextSelectionOverlay');
  const actionBar = $('vilnaSelectTextActionBar');
  if (!overlay) return;
  overlay.innerHTML = '';
  const selection = state.textSelection;
  if (!selection?.runs?.length || !state.vilnaPageMap) {
    if (actionBar) actionBar.hidden = true;
    return;
  }
  let boxCount = 0;
  const bands = vilnaInkBands(state.vilnaPageMap);
  for (const run of selection.runs) {
    const boxes = state.vilnaPageMap.wordBoxes
      .filter((box) => box.ref === run.ref && box.wordIndex >= run.start && box.wordIndex <= run.end)
      .sort((a, b) => a.wordIndex - b.wordIndex);
    boxCount += boxes.length;
    appendLineRects(overlay, groupBoxesIntoLineRects(boxes, state.vilnaPageMap, bands), 'vilna-select-text-selection-rect');
  }
  if (actionBar) actionBar.hidden = boxCount === 0;
}

// Turns Select-text mode on from a standing start, without flipping it back
// off if it's already on -- unlike toggleVilnaSelectTextMode below, which
// always flips. Shared by that toggle (the toolbar button, which really
// does want on/off) and by the context menu's "Select this word"/"Select
// whole phrase" (selectVilnaWord/selectVilnaPhrase below), which only ever
// want select-text mode ON, whatever it was before a right-click/long-press.
function enterVilnaSelectTextMode() {
  if (state.vilnaSelectTextMode) return;
  state.vilnaSelectTextMode = true;
  $('vilnaSelectTextModeButton')?.classList.add('active');
  $('vilnaSelectTextModeButton')?.setAttribute('aria-pressed', 'true');
  $('vilnaPageWrap')?.classList.add('select-text-mode');
  switchDafView('page');
  renderVilnaSelectTextWordTargets();
}

// Reader-facing toggle (see vilnaMarkModeButton's own admin-only equivalent
// above) -- same "hasn't been synced yet" guard, since a printed page with
// no wordBoxes at all has nothing to select.
function toggleVilnaSelectTextMode() {
  if (!state.vilnaSelectTextMode && !state.vilnaPageMap) {
    showToast("This daf's Vilna page hasn't been synced yet -- open the Vilna page tab first.", 'error');
    return;
  }
  if (state.vilnaSelectTextMode) {
    state.vilnaSelectTextMode = false;
    $('vilnaSelectTextModeButton')?.classList.remove('active');
    $('vilnaSelectTextModeButton')?.setAttribute('aria-pressed', 'false');
    $('vilnaPageWrap')?.classList.remove('select-text-mode');
    clearTextSelection();
  } else {
    enterVilnaSelectTextMode();
  }
}

// "Select this word" (daf-context-menu.js) -- replaces whatever selection
// there was with exactly the one word right-clicked/long-pressed, then puts
// the daf in Select-text mode so the reader can drag to extend it from
// there. state.textSelection is cleared first so extendTextSelection takes
// this word as a fresh anchor instead of growing the OLD selection to reach
// it (its own documented behavior when a selection already exists).
function selectVilnaWord(ref, wordIndex) {
  if (!state.vilnaPageMap) return;
  enterVilnaSelectTextMode();
  state.textSelection = null;
  extendTextSelection(ref, wordIndex);
}

// "Select whole phrase" (daf-context-menu.js) -- selects every word in the
// synchronized segment covering (ref, wordIndex), the same phrase the blue
// "now playing" highlight would draw for it. Falls back to the whole ref's
// words when that segment has no word-level w0/w1 yet -- the identical
// fallback updateVilnaOverlay already uses for an unaligned segment, so
// "whole phrase" always means the same span the blue highlight would show
// if this were the one currently playing. Falls back further, to just the
// single word, when there is no synchronized segment covering this ref at
// all -- there is no "synchronized phrase" to select there.
function selectVilnaPhrase(ref, wordIndex) {
  if (!state.vilnaPageMap) return;
  const segments = (state.segments || []).filter((segment) => segment.ref === ref);
  const segment = segments.find((candidate) => candidate.w0 == null || candidate.w1 == null
    || (wordIndex >= candidate.w0 && wordIndex <= candidate.w1)) || null;
  if (!segment) { selectVilnaWord(ref, wordIndex); return; }
  const hasRange = segment.w0 != null && segment.w1 != null;
  const boxes = state.vilnaPageMap.wordBoxes.filter((box) => box.ref === ref
    && (!hasRange || (box.wordIndex >= segment.w0 && box.wordIndex <= segment.w1)));
  if (!boxes.length) { selectVilnaWord(ref, wordIndex); return; }
  const start = Math.min(...boxes.map((box) => box.wordIndex));
  const end = Math.max(...boxes.map((box) => box.wordIndex));
  enterVilnaSelectTextMode();
  state.textSelection = null;
  extendTextSelection(ref, start);
  extendTextSelection(ref, end);
}

// Small margin markers for word-range notes on the current daf -- navy for
// the reader's own private notes, gold for live/public ones, restrained
// (small, low-opacity) outside notes mode so the page stays calm for
// reading and only becomes a discussion surface when actually opened -- see
// .vilna-note-marker's own comment in styles.css. Sourced from notes.js's
// own notesByRef (populated by loadNotesForCurrentDaf/refreshNoteList) --
// this function only knows how to turn "notes for ref X" into page
// positions, not how to fetch them, so notes.js calls it (from
// applyNoteBadges) whenever notesByRef changes.
function renderVilnaNoteMarkers() {
  const overlay = $('vilnaNoteMarkersOverlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  if (!state.vilnaPageMap || typeof notesByRef === 'undefined') return;
  const bands = vilnaInkBands(state.vilnaPageMap);
  for (const [ref, notes] of notesByRef) {
    // Only notes with a real word-range anchor get a marker -- a whole-
    // segment note (the original 🗒 compose flow, start/end both null) has
    // no single word position to pin a dot to, and already has its own
    // segment-level 🗒 badge in the text view.
    const anchored = notes.filter((note) => note.start_word !== null && note.end_word !== null);
    if (!anchored.length) continue;
    // Grouped by the exact (start,end) range rather than one marker per
    // note -- several notes on the identical words collapse into one
    // marker with a count, the same idea as .vilna-phrase-box's own
    // one-region-per-distinct-span de-duplication above.
    const byRange = new Map();
    for (const note of anchored) {
      const key = `${note.start_word}:${note.end_word}`;
      if (!byRange.has(key)) byRange.set(key, []);
      byRange.get(key).push(note);
    }
    for (const rangeNotes of byRange.values()) {
      const [start, end] = [rangeNotes[0].start_word, rangeNotes[0].end_word];
      const boxes = state.vilnaPageMap.wordBoxes
        .filter((box) => box.ref === ref && box.wordIndex >= start && box.wordIndex <= end)
        .sort((a, b) => a.wordIndex - b.wordIndex);
      if (!boxes.length) continue;
      const first = groupBoxesIntoLineRects(boxes, state.vilnaPageMap, bands)[0];
      if (!first) continue;
      const hasPrivate = rangeNotes.some((note) => note.is_private);
      const hasLive = rangeNotes.some((note) => !note.is_private);
      const marker = document.createElement('button');
      marker.type = 'button';
      // Private takes the color when a marker covers a mix of both -- the
      // reader's own note is the more actionable of the two to notice at a
      // glance ("I already wrote something here"); the note list opened
      // underneath shows both kinds regardless of which one won the dot.
      marker.className = `vilna-note-marker ${hasPrivate ? 'vilna-note-marker-private' : 'vilna-note-marker-live'}`;
      marker.style.left = `${(first.left + first.width) * 100}%`;
      marker.style.top = `${first.top * 100}%`;
      if (rangeNotes.length > 1) {
        const count = document.createElement('span');
        count.className = 'vilna-note-marker-count';
        count.textContent = String(rangeNotes.length);
        marker.appendChild(count);
      }
      const kind = hasPrivate && hasLive ? 'private and live' : hasPrivate ? 'private' : 'live';
      marker.setAttribute('aria-label', `${rangeNotes.length} ${kind} note${rangeNotes.length === 1 ? '' : 's'} on this passage`);
      marker.addEventListener('click', () => {
        hapticTap();
        // A multi-run note's marker sits at (and is grouped/keyed by) its
        // FIRST run's position only -- see byRange above -- but the flash
        // itself should still show every word the note actually covers, so
        // this reaches for the note's own word_ranges when it has one
        // rather than just the [ref, start, end] this marker was grouped
        // under.
        const runs = rangeNotes[0].word_ranges?.length ? rangeNotes[0].word_ranges : [{ ref, start, end }];
        highlightTextRange(runs);
        window.DafNotes?.open(ref, rangeNotes[0].selected_text || '');
      });
      overlay.appendChild(marker);
    }
  }
}

// Briefly highlights a specific set of runs -- reuses Select text's own
// selection overlay/state rather than a second rendering path, since
// visually it's the same thing regardless of how the range was chosen.
// anchorIndex is meaningless here (this flash is never itself extended by
// drag/tap -- opening select-text mode afterward starts a fresh selection).
function highlightTextRange(runs) {
  if (!runs?.length) return;
  state.textSelection = { anchorIndex: -1, runs };
  updateTextSelectionOverlay();
}

// Admin diagnostic (state.showUnmatchedWords, toggled by
// #vilnaUnmatchedToggleButton): flags every printed word this page's
// alignment data gives no evidence for, so an admin reviewing a sync can
// spot real coverage gaps -- a paragraph that was never matched at all, or
// a few words at the edge of an otherwise-synced phrase that slipped
// through -- without having to read timestamps by hand.
//
// A ref is only judged if at least one of its segments actually carries a
// word-level w0/w1 boundary; most alignments only ever have segment-level
// timing (w0/w1 null on every segment for that ref), and flagging every
// word in THAT case would paint most of a normal daf red, burying the
// real gaps this exists to surface. A ref with no segments at all is a
// gap in full: every one of its words gets flagged.
function renderVilnaUnmatchedWords() {
  const overlay = $('vilnaUnmatchedOverlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  if (!state.showUnmatchedWords || !state.vilnaPageMap) return;

  const segments = effectiveVilnaSegments();
  const segmentsByRef = new Map();
  for (const segment of segments) {
    if (!segmentsByRef.has(segment.ref)) segmentsByRef.set(segment.ref, []);
    segmentsByRef.get(segment.ref).push(segment);
  }

  for (const box of state.vilnaPageMap.wordBoxes) {
    const refSegments = segmentsByRef.get(box.ref) || [];
    const ranged = refSegments.filter((s) => s.w0 !== null && s.w1 !== null);
    // A ref with segments but none of them ranged has only phrase-level
    // timing -- nothing here to compare a specific word against, so it's
    // left alone rather than flagged (see the function's own comment).
    if (refSegments.length && !ranged.length) continue;
    const matched = ranged.some((s) => box.wordIndex >= s.w0 && box.wordIndex <= s.w1);
    if (matched) continue;
    const el = document.createElement('div');
    el.className = 'vilna-unmatched-box';
    el.style.left = `${box.x * 100}%`;
    el.style.top = `${box.y * 100}%`;
    el.style.width = `${box.w * 100}%`;
    el.style.height = `${box.h * 100}%`;
    overlay.appendChild(el);
  }
}

// loadAlignmentData() (shared with the player/studio) deliberately shows
// the alignment job's own internal title there ("Caption OCR alignment --
// Chullin 100b, Chullin 101a, Chullin 101b") -- useful for an admin
// reviewing a sync job, meaningless to a reader just watching. The video's
// own real title (state.videoSource.label -- the actual channel upload
// title, once loadDaf's restoreVideoSource has resolved) belongs here
// instead; falls back to the plain daf ref if a video ever has no real
// label of its own. 'YouTube'/'Direct link' are loadYouTubeVideo/
// loadDirectVideoUrl's own generic placeholder labels for a source with no
// real title of its own -- not worth showing over the plain daf ref either.
// Shared by every "load/reveal the inline player" entry point (the Daf
// browser's playWordInline, the scan feature's tapScannedWord/showScanResult).
function applyRealVideoTitle(ref) {
  const genericLabels = ['YouTube', 'Direct link'];
  const realLabel = state.videoSource?.label && !genericLabels.includes(state.videoSource.label) ? state.videoSource.label : null;
  showShiurTitle(realLabel, displayRef(realDafRef(ref)));
}

// The Daf browser's own in-page equivalent of tapScannedWord below --
// same "load the tapped word's daf if it isn't already on screen" shape,
// but plays into browse/index.html's own .player-card, which now sits
// side by side with the daf (same layout as every other page that embeds
// this player) rather than leaving the page. Loading a different ref here
// never disturbs which page image is shown: renderVilnaPage (via
// currentVilnaPageKey) always prefers state.browsePageRef over anything
// video/segment-derived, and loadDaf() never touches the view-switch itself.
async function playWordInline(ref, wordIndex) {
  // Live follow: a tap says where the reading is; it plays nothing.
  if (state.liveFollow?.active) return window.dafLiveFollow?.tapWord(ref, wordIndex);
  // Only meaningful once the layout collapses to a single column (see the
  // 1120px breakpoint in browse/index.html) -- side by side on a wider
  // screen the video is already in view, and this is a harmless no-op.
  if (!state.browseMode) playerCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  // ref here is a word box's own per-paragraph ref (e.g. "Berakhot 2a:3" --
  // see page_ocr_align.py/caption_ocr_align.py's shared load_canonical()),
  // but state.dafRef is always the plain daf-level ref (loadDaf() strips
  // the paragraph suffix via canonicalDafRef() before storing it) -- comparing
  // them directly was always unequal, so every single tap re-triggered a
  // full reload (re-cueing the video from scratch, interrupting whatever
  // was already playing) even for a second word on the same, already-loaded
  // page. realDafRef(ref) normalizes to the same plain form state.dafRef
  // actually holds, so a repeat tap on the same daf now correctly skips
  // straight to seeking the already-stable, already-playing video instead
  // of re-racing the YouTube cue-then-seek gap on every tap.
  if (state.dafRef !== realDafRef(ref)) {
    try {
      await loadDaf(ref);
    } catch (error) {
      console.error(error);
      showToast(`Could not load ${ref}: ${error.message}`, 'error');
      return;
    }
  }
  // After seekToVilnaWord below, not before -- a forward redirect (see its
  // own comment) can swap state.videoSource out for the next daf's
  // recording, and this daf's own generic label would otherwise linger on
  // screen for a video that isn't playing that title's daf anymore.
  await seekToVilnaWord(ref, wordIndex);
  applyRealVideoTitle(ref);
  if (isPaused()) await togglePlay();
}

// Shared by seekToVilnaWord's own lookup and its forward-redirect check
// against state.forwardAlignment below -- word-level timing (wordTimeline)
// preferred, falling back to segment-level. Most alignments only ever
// carry segment-level timing, not word-level -- wordTimeline stays empty
// for those. Without the fallback, clicking a word on the Vilna page
// (either the standalone page view or the video overlay) silently did
// nothing whenever that was the case, while the plain text view kept
// working fine since .daf-segment's click (see seekToSegment) never
// depended on word-level data in the first place. A ref can now span
// several phrase-chunk segments (see caption_ocr_align.py's
// _split_word_ranges), so prefer the one whose own w0/w1 actually covers
// this word before falling back to just the first segment with a
// matching ref. Returns null, not undefined, when nothing matches, so a
// caller can tell "no match" apart from a genuine 0.
function coveringSegmentIndexes(segments, ref, wordIndex) {
  const norm = normalizeDafParagraphRef(ref);
  const ranged = [];
  const sameRef = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (normalizeDafParagraphRef(segment.ref) !== norm) continue;
    sameRef.push(i);
    if (segment.w0 != null && segment.w1 != null && wordIndex >= segment.w0 && wordIndex <= segment.w1) ranged.push(i);
  }
  return ranged.length ? ranged : sameRef;
}

function pickNearestIndex(segments, indexes, nearTime) {
  if (!indexes.length) return -1;
  if (nearTime == null || !Number.isFinite(nearTime)) return indexes[0];
  let best = indexes[0];
  let bestDist = Math.abs(segments[best].start - nearTime);
  for (const index of indexes) {
    const dist = Math.abs(segments[index].start - nearTime);
    if (dist < bestDist) { best = index; bestDist = dist; }
  }
  return best;
}

// The phrase's own start, not the first wordTimeline/OCR hit that happens
// to contain the word (those hits often belong to an earlier occurrence,
// sometimes minutes earlier). `nearTime`, when passed, picks the closest
// repeated occurrence instead of the earliest one. Returns null when
// nothing matches so a caller can tell "no match" apart from a genuine 0.
function findWordTime(wordTimeline, segments, ref, wordIndex, nearTime = null) {
  const indexes = coveringSegmentIndexes(segments, ref, wordIndex);
  if (indexes.length) return segments[pickNearestIndex(segments, indexes, nearTime)].start;
  const norm = normalizeDafParagraphRef(ref);
  const hits = [];
  for (const entry of wordTimeline || []) {
    if (normalizeDafParagraphRef(entry.ref) === norm && wordIndex >= entry.w0 && wordIndex <= entry.w1) hits.push(entry);
  }
  if (!hits.length) return null;
  if (nearTime == null || !Number.isFinite(nearTime)) return hits[0].start;
  let best = hits[0];
  for (const hit of hits) if (Math.abs(hit.start - nearTime) < Math.abs(best.start - nearTime)) best = hit;
  return best.start;
}

function nearestSamePhrase(index) {
  const segment = state.segments[index];
  if (!segment) return index;
  const key = `${normalizeDafParagraphRef(segment.ref)}:${segment.w0}:${segment.w1}`;
  const indexes = [];
  state.segments.forEach((candidate, i) => {
    if (`${normalizeDafParagraphRef(candidate.ref)}:${candidate.w0}:${candidate.w1}` === key) indexes.push(i);
  });
  return pickNearestIndex(state.segments, indexes, readPlayerTime());
}

function pinReleaseTime(index) {
  const segment = state.segments[index];
  if (!segment) return 0;
  for (let i = index + 1; i < state.segments.length; i++) {
    if (state.segments[i].start > segment.start + 0.05) return state.segments[i].start;
  }
  const end = Number(segment.end);
  return Number.isFinite(end) ? Math.max(segment.start + 0.2, end) : segment.start + 0.2;
}

function flashSeekPending() {
  const card = $('dafCard');
  if (!card) return;
  card.classList.add('seek-pending');
  window.clearTimeout(state.seekPendingTimer);
  state.seekPendingTimer = window.setTimeout(() => card.classList.remove('seek-pending'), 700);
}

// Seek to this phrase's own start (a fraction early) and pin the highlight
// on it directly, so a shared start time or the lead-in offset can't light
// the neighboring phrase instead.
// The placeholder timing (each line given an equal share of the recording) is
// a starting point for an admin syncing by hand in the studio. Anywhere else it
// was played as if it were a sync: R' Bornstein's unsynced Bechoros shiurim
// lit a new line every few minutes and seeked on every tap, none of it related
// to what he was saying.
function unsyncedDafShown() {
  return !location.pathname.includes('/studio');
}

function sayNotSynced() {
  showToast("This shiur isn't synced with the daf yet, so words can't be tapped to jump to them.");
}

function activatePhrase(index) {
  if (state.livePlainDaf) {
    // A live shiur whose words are being highlighted: back to where this
    // paragraph was read. With no reader there is nowhere to go.
    if (state.liveCaptions) window.dafLiveCaptions?.tap(state.segments[index]?.ref, null);
    return;
  }
  if (state.unsyncedDaf) { sayNotSynced(); return; }
  const resolved = nearestSamePhrase(index);
  const segment = state.segments[resolved];
  if (!segment) return;
  // A line after the last one synced was tapped. Its placeholder time is a
  // second or so past the last line read, so a tap from later in the shiur
  // (R' Bornstein's Eruchin 4, anywhere in the last 23 minutes) jumped the
  // recording back there and put the highlight on a line that is never read.
  if (isUnplacedTail(resolved)) {
    showToast('This line is not synced in this shiur');
    return;
  }
  const target = Math.max(0, Number(segment.start) - PHRASE_SEEK_LEAD);
  state.phrasePin = { index: resolved, until: pinReleaseTime(resolved), seekTarget: target };
  state.lastManualScrollAt = 0;
  flashSeekPending();
  seek(target, true);
}

async function seekToVilnaWord(ref, wordIndex) {
  if (state.liveFollow?.active) return window.dafLiveFollow?.tapWord(ref, wordIndex);
  if (state.livePlainDaf) {
    if (state.liveCaptions) window.dafLiveCaptions?.tap(ref, wordIndex);
    return;
  }
  if (state.unsyncedDaf) { sayNotSynced(); return; }
  // state.forwardAlignment.ref is the NEXT daf (the recording to load), while
  // `ref` here is a paragraph ("Bekhorot 30b.4"). Comparing them never
  // matched, so the lead-in redirect never ran. Match on coverage instead:
  // the forward timeline only holds words that next recording actually reviews.
  const forward = state.forwardAlignment;
  if (forward && findWordTime(forward.wordTimeline, forward.segments, ref, wordIndex) !== null) {
    try {
      await loadDaf(forward.ref, { silent: true });
    } catch (error) {
      console.error(error);
      // Falls through to this daf's own timing below rather than giving
      // up entirely -- a failed forward-load still leaves a usable seek.
    }
  }
  const near = readPlayerTime();
  const indexes = coveringSegmentIndexes(state.segments, ref, wordIndex);
  const index = pickNearestIndex(state.segments, indexes, near);
  if (index >= 0) {
    activatePhrase(index);
    return;
  }
  const time = findWordTime(state.wordTimeline, state.segments, ref, wordIndex, near);
  if (time === null) {
    showToast('No timing for this word');
    return;
  }
  state.lastManualScrollAt = 0;
  state.phrasePin = null;
  flashSeekPending();
  seek(Math.max(0, time - PHRASE_SEEK_LEAD), true);
}

// --- Camera-scan feature (see scan-daf-page.mjs) ---------------------------
// Point the camera at a physical printed page, recognize which daf it is
// from just its header, then tap any word on the photo to jump the video
// there -- reuses seekToVilnaWord() above, since a scanned word's
// (ref, wordIndex) means the same thing regardless of which view found it.

// Was 1600, then 2400 -- raised again after a real reader mixed up קח and קה
// (ח vs ה, a one-stroke difference) using the live scanner's "Choose a
// photo" flow. This cap applies to the WHOLE photo, before any cropping --
// and it's applied well before the header itself ever enters the picture:
// a header is only a small fraction (roughly 5-8%) of a full page photo's
// own height, so whatever detail survives this cap is what the header crop
// has to work with, and most phone cameras shoot well above even this
// raised value (3000-4000px+ on the long edge), so this was actively
// discarding real, already-captured detail before OCR ever ran. The
// server's own upscale (see VISION_UPSCALE_FACTOR in
// shared/vision-header-ocr.mjs) enlarges pixels, it doesn't invent detail
// that was already thrown away client-side -- raising the cap here is what
// actually gives OCR more real pixels to distinguish two similarly-shaped
// letters like ח and ה.
// Still comfortable relative to both consumers: scan-daf-page.mjs's own
// 8MB cap (the legacy flow), and scan-daf-header.mjs's 1.5MB cap on the
// live-scanner flow -- which only ever uploads the CROPPED header strip,
// not the whole photo, so its size scales with the crop, not this constant,
// directly.
const SCAN_MAX_DIMENSION = 3200;
// SCAN_HEADER_BAND_FRACTION_DEFAULT/MIN/MAX live at the very top of this
// file (state.scanHeaderBandFraction needs the default before `state` is
// even defined) -- state.scanHeaderBandFraction, not a plain constant, is
// the actual live value everything below reads: it drives both the
// guided-capture cutout's visual header-band guide (see the debug slider
// and applyScanHeaderBandHeight below) and, sent as headerBandFraction on
// every confirmScan() request, the server's own crop (see
// scan-daf-page.mjs's resolveHeaderBandFraction). It starts at
// SCAN_HEADER_BAND_FRACTION_DEFAULT and only moves if the ?debugScan=1
// slider does -- ordinary users never change it, so in practice it's the
// same single fixed value it always was.
// Corners default to a generous inward inset, not the photo's own edges --
// most photos have some background/table visible around the book, so
// starting the drag handles a little inside a typical framing needs less
// adjustment than starting at the raw edges would. Only actually used now
// when automatic detection (below) can't find anything at all to seed from.
const SCAN_DEFAULT_INSET = 0.06;
const DEFAULT_SCAN_CORNERS = [
  [SCAN_DEFAULT_INSET, SCAN_DEFAULT_INSET],
  [1 - SCAN_DEFAULT_INSET, SCAN_DEFAULT_INSET],
  [1 - SCAN_DEFAULT_INSET, 1 - SCAN_DEFAULT_INSET],
  [SCAN_DEFAULT_INSET, 1 - SCAN_DEFAULT_INSET],
];

// --- Automatic page-corner detection --------------------------------------
// The reader shouldn't have to drag four corners into place for every scan
// -- most of the time the page's edges can be found automatically the
// instant the photo is taken, the same way real "scanner" apps work: find
// the page's quadrilateral in the frame, then feed those corners into the
// exact same homography-projection path the manual step already produces
// (scanCorners, confirmScan). The manual screen survives only as a fallback
// for a photo detection can't read confidently (see autoDetectAndProceed
// and CORNER_CONFIDENCE_THRESHOLD below) -- silently mis-projecting every
// word position on a bad guess would be worse than one extra tap.
//
// The actual OpenCV.js pipeline (loading the library, running the edge/
// contour detection) lives in scan-detect-worker.js, run in a Web Worker
// rather than here on the main thread -- a real end-to-end trial against an
// earlier main-thread version found the library's own runtime bring-up can
// monopolize its thread for a long time before settling, in at least some
// browser environments. Off the main thread that only delays this one
// background task (still bounded by AUTO_DETECT_TIMEOUT_MS below); on the
// main thread it would have frozen the whole page's UI while it happened,
// which a JS-level timeout can't rescue (a stuck synchronous block can't be
// interrupted by a pending setTimeout). This function's job is just getting
// the photo's pixels to the worker and its answer back.
//
// NOT YET VALIDATED AGAINST REAL PHONE PHOTOS: this sandbox's headless
// browser has no outbound network access at all (confirmed directly -- even
// a bare `fetch()` to the CDN the worker loads from fails here), so neither
// the OpenCV.js load nor the detection pipeline's actual accuracy on a real
// photographed page could be exercised end to end during development. The
// geometry/confidence math below (orderQuadPoints, scoreQuadConfidence) is
// tested directly; the CV pipeline itself follows the standard,
// well-established technique real scanner apps use, but its real-world hit
// rate on an actual phone photo is unverified -- same caveat
// scan-daf-page.mjs already documents for the header-OCR step it feeds into.

let scanDetectWorker = null;
let scanDetectRequestId = 0;
const scanDetectPendingRequests = new Map();

// Bumped once per autoDetectAndProceed() call -- lets a detection promise
// that resolves LATE (after its own timeout already fired, see
// applyLateDetectionIfStillUseful below) recognize it's answering a photo
// the reader has since moved on from (retook the photo, or a second scan
// entirely) and skip applying its stale result.
let scanAttemptToken = 0;

function ensureScanDetectWorker() {
  if (scanDetectWorker) return scanDetectWorker;
  scanDetectWorker = new Worker('/scan-detect-worker.js');
  scanDetectWorker.onmessage = (event) => {
    const { id, quad, error, phase, cvAlreadyWarm, cvLoadMs } = event.data;
    const pending = scanDetectPendingRequests.get(id);
    if (!pending) return; // already timed out / no longer wanted
    // A progress update (see scan-detect-worker.js's own phase posts), not
    // the final answer -- record it and keep waiting. This is what lets a
    // timeout later report WHERE the budget actually went (library never
    // finished loading vs. loaded fine but the scan itself was slow)
    // instead of just "timed out" with no further signal.
    if (phase) {
      pending.phase = phase;
      pending.cvAlreadyWarm = cvAlreadyWarm;
      pending.cvLoadMs = cvLoadMs;
      return;
    }
    scanDetectPendingRequests.delete(id);
    if (error) pending.reject(new Error(error));
    else pending.resolve(quad);
  };
  scanDetectWorker.onerror = (event) => {
    // A worker-level failure (e.g. the worker script itself 404s) can't be
    // attributed to one in-flight request -- fail all of them, and drop the
    // worker so the next scan attempt spins up a fresh one rather than
    // reusing one that's already in a bad state.
    for (const pending of scanDetectPendingRequests.values()) {
      pending.reject(new Error(event.message || 'Page-detection worker failed.'));
    }
    scanDetectPendingRequests.clear();
    scanDetectWorker = null;
  };
  return scanDetectWorker;
}

// Corner/edge detection doesn't need OCR-quality resolution -- unlike the
// header crop (which reads small printed characters), finding a page-shaped
// quad only needs enough pixels to see its edges. A real trial still hit
// the auto-detect timeout even after prewarming the library and widening
// the budget to 20s, which the phase diagnostics below should clarify, but
// this shrinks the OTHER lever regardless of which one it turns out to be:
// scan-detect-worker.js now runs Canny/contour detection up to 3 times per
// attempt (see cannyThresholdStrategies), and that compute cost scales with
// pixel count -- detecting on a much smaller copy of the photo cuts it
// substantially, for free, whether or not the library's own load time is
// also a factor.
const DETECT_MAX_DIMENSION = 900;

// Decodes the photo into raw RGBA pixels (the worker has no DOM/canvas/Image
// element of its own to decode with) and hands them to the detection
// worker, transferring the pixel buffer rather than copying it. Returns the
// detected quad in ORIGINAL image-pixel space (unordered), or null if
// nothing plausible was found -- detection itself runs on a downscaled copy
// (see DETECT_MAX_DIMENSION above), so points are rescaled back up before
// returning, transparent to every caller.
let lastScanDetectRequestId = null;
async function detectPageCornersInWorker(photoDataUrl, width, height) {
  const img = await loadImageElement(photoDataUrl);
  const scale = Math.min(1, DETECT_MAX_DIMENSION / Math.max(width, height));
  const detectWidth = Math.round(width * scale);
  const detectHeight = Math.round(height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = detectWidth;
  canvas.height = detectHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, detectWidth, detectHeight);
  const { data } = ctx.getImageData(0, 0, detectWidth, detectHeight);

  const worker = ensureScanDetectWorker();
  const id = ++scanDetectRequestId;
  lastScanDetectRequestId = id;
  const quad = await new Promise((resolve, reject) => {
    scanDetectPendingRequests.set(id, { resolve, reject, phase: 'queued' });
    worker.postMessage({ id, width: detectWidth, height: detectHeight, buffer: data.buffer }, [data.buffer]);
  });
  return quad ? quad.map(([x, y]) => [x / scale, y / scale]) : null;
}

// Reads back whatever progress the LAST detection request reported before a
// timeout fires (see ensureScanDetectWorker's phase handling) -- lets the
// timeout message tell the difference between "the library never finished
// loading" (a network/WASM-compile bottleneck, where prewarming/budget
// tuning are the only levers) and "it loaded fine but scanning this photo
// itself was slow" (a compute bottleneck, where DETECT_MAX_DIMENSION/the
// number of Canny strategies tried are the levers instead) -- real signal
// for the next report instead of another blind guess between those two.
function describeDetectionTimeout() {
  const pending = scanDetectPendingRequests.get(lastScanDetectRequestId);
  if (!pending || pending.phase === 'queued') {
    return 'Timed out detecting the page automatically (the detector never finished loading).';
  }
  if (pending.phase === 'cv-ready') {
    const loadNote = pending.cvAlreadyWarm ? 'was already warmed up' : `took ${pending.cvLoadMs}ms to load`;
    return `Timed out detecting the page automatically (the detector ${loadNote} but scanning this photo took too long).`;
  }
  return 'Timed out detecting the page automatically.';
}

// Orders 4 arbitrary quad points into [top-left, top-right, bottom-right,
// bottom-left] -- the standard sum/diff trick (top-left has the smallest
// x+y, bottom-right the largest; top-right has the smallest y-x,
// bottom-left the largest). Matches the order scanCorners has always used
// (see the state comment above), so a detected quad slots in exactly where
// a manually-dragged one would.
function orderQuadPoints(points) {
  const bySum = [...points].sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]));
  const byDiff = [...points].sort((a, b) => (a[1] - a[0]) - (b[1] - b[0]));
  return [bySum[0], byDiff[0], bySum[3], byDiff[3]]; // top-left, top-right, bottom-right, bottom-left
}

// A physical Vilna Shas page's own height/width proportion (not the photo's)
// -- used below to sanity-check a detected quad actually looks like a book
// page rather than some other rectangular thing in frame.
const PAGE_ASPECT_RATIO = 1.42;
// Was 0.55 -- a real trial still needed the manual fallback after widening
// scan-detect-worker.js's edge detection (see there), and without real
// telemetry from that trial there's no way to tell whether the failure was
// "no quad found at all" (which a looser edge threshold addresses) or "a
// quad was found but scored under the old threshold" (which only this
// helps). Nudged down as a second, independent hedge against the latter,
// still comfortably above the 0.15 "looks like a mis-detection" scores
// above -- a real page's quad in a normal photo should still clear this
// easily; this only changes the margin for a borderline, hard-to-classify
// case like the one reported.
const CORNER_CONFIDENCE_THRESHOLD = 0.45;

// Scores how likely a detected (and already-ordered) quadrilateral really is
// the photographed page, so a bad or uncertain detection can fall back to
// manual adjustment instead of silently mis-projecting every word position.
// Not a real probability -- just a monotonic 0-1 heuristic combining three
// signals: how rectangular it is (opposite sides roughly equal length), how
// closely its apparent proportions match a real page's, and how much of the
// frame it fills.
function scoreQuadConfidence(orderedPoints, imageWidth, imageHeight) {
  if (!orderedPoints || orderedPoints.length !== 4 || !imageWidth || !imageHeight) {
    return { score: 0, reason: 'no-quad-found' };
  }
  const [tl, tr, br, bl] = orderedPoints;

  const area = 0.5 * Math.abs(
    (tl[0] * tr[1] - tr[0] * tl[1]) + (tr[0] * br[1] - br[0] * tr[1]) +
    (br[0] * bl[1] - bl[0] * br[1]) + (bl[0] * tl[1] - tl[0] * bl[1])
  );
  const areaRatio = area / (imageWidth * imageHeight);
  if (areaRatio < 0.15) return { score: Math.max(0, 0.1 * (areaRatio / 0.15)), reason: 'too-small' };

  // A quad matching the photo's own four corners almost exactly means no
  // distinct edge was actually found (the same fallback scan-daf-page.mjs
  // uses server-side when no corners are supplied at all) --
  // indistinguishable from "detection didn't really happen."
  const edgeEps = 0.01;
  const bounds = [[0, 0], [imageWidth, 0], [imageWidth, imageHeight], [0, imageHeight]];
  const looksLikeFullFrame = orderedPoints.every(([x, y], i) => {
    const [bx, by] = bounds[i];
    return Math.abs(x - bx) < imageWidth * edgeEps && Math.abs(y - by) < imageHeight * edgeEps;
  });
  if (looksLikeFullFrame) return { score: 0.15, reason: 'matches-full-frame' };

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const topW = dist(tl, tr), bottomW = dist(bl, br);
  const leftH = dist(tl, bl), rightH = dist(tr, br);
  const widthRatio = Math.min(topW, bottomW) / (Math.max(topW, bottomW) || 1);
  const heightRatio = Math.min(leftH, rightH) / (Math.max(leftH, rightH) || 1);
  const shapeScore = (widthRatio + heightRatio) / 2; // 1 = perfectly parallel opposite sides

  const avgW = (topW + bottomW) / 2, avgH = (leftH + rightH) / 2;
  const apparentRatio = avgH / (avgW || 1);
  const ratioDeviation = Math.abs(apparentRatio - PAGE_ASPECT_RATIO) / PAGE_ASPECT_RATIO;
  const aspectScore = Math.max(0, 1 - ratioDeviation / 0.6); // tolerates up to ~60% deviation (perspective foreshortening)

  const areaScore = Math.min(1, (areaRatio - 0.15) / 0.35); // ramps 0->1 from 15%->50% frame coverage

  const score = Math.max(0, Math.min(1, 0.4 * shapeScore + 0.3 * aspectScore + 0.3 * areaScore));
  return { score, reason: score >= CORNER_CONFIDENCE_THRESHOLD ? 'ok' : 'low-confidence' };
}

// Moving detection into a worker (above) stops a stuck library load from
// freezing the page, but the *promise* waiting on that worker's answer can
// still hang just as long -- a real trial found this library's own runtime
// bring-up can simply never settle in some environments. Generous, but
// bounded: a stuck (or merely slow-on-a-weak-device) detection always
// degrades gracefully to the manual step instead of leaving the reader on
// "Finding the page…" forever.
// Was 8000 -- a real trial reported auto-detect still always falling back
// to manual alignment even after two rounds of Canny/confidence tuning
// (see scan-detect-worker.js and CORNER_CONFIDENCE_THRESHOLD above), which
// pointed at a different, previously-untested bottleneck: opencv.js is a
// multi-megabyte WASM download+compile, and 8 seconds may simply not be
// enough time for BOTH that cold load AND the actual detection on a real
// mobile connection -- in which case every threshold tweak was irrelevant,
// since detection never got far enough to run at all (see prewarmScanDetection
// below, which now also starts that download well before it's needed).
// Widened generously since a real, successful detection itself only takes a
// fraction of a second once the library's loaded; the budget mostly needs to
// cover a slow network's worst case, not the compute.
//
// A second real trial (with the phase diagnostics this comment used to only
// hope for) confirmed the library-load branch specifically: the detector
// never even reached 'cv-ready' inside this budget. Investigated directly
// (not guessed) whether that's a self-hosting/compression problem -- it
// isn't: jsdelivr already serves this file brotli-compressed (~2.9MB, not
// the ~10MB raw size), so there's no obvious network win left to chase by
// vendoring it. What's actually unverifiable from here is whether a slow
// device/connection would have finished at 25s, 40s, or never -- picking a
// bigger number would be the same blind tuning that already failed twice.
// So the budget here stays put, and detectPageCornersInWorker's own promise
// is deliberately NOT abandoned when this timeout fires -- see
// autoDetectAndProceed's use of applyLateDetectionIfStillUseful below, which
// keeps listening after the reader's already moved to the manual screen and
// applies the result if it lands late, instead of the already-spent
// download+compute going to waste on every slow-load case.
const AUTO_DETECT_TIMEOUT_MS = 20000;

// Fired as soon as the reader opens the Scan view (switchDafView('scan')),
// well before they've actually taken or picked a photo -- gives the
// multi-megabyte opencv.js WASM download+compile (see the worker's own
// ensureCv()) a head start during the natural dwell time of framing a shot,
// instead of that cold-load cost eating into AUTO_DETECT_TIMEOUT_MS's
// budget at the moment detection is actually needed. Harmless to call
// repeatedly -- the worker's own ensureCv() is idempotent (caches its
// promise/result), and this only ever fires the request once per page load.
let scanDetectWarmupStarted = false;
function prewarmScanDetection() {
  if (scanDetectWarmupStarted) return;
  scanDetectWarmupStarted = true;
  try {
    ensureScanDetectWorker().postMessage({ warmup: true });
  } catch (error) {
    console.error('Could not prewarm the page-detection worker:', error);
  }
}

// message may be a plain string or a function -- the function form is
// evaluated only if/when the timeout actually fires, so it can report
// whatever's true AT THAT MOMENT (see describeDetectionTimeout) rather than
// a message fixed before the race even started.
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(typeof message === 'function' ? message() : message)), ms)),
  ]);
}

// Tries automatic detection first; only falls back to the manual
// drag-corners screen when detection fails outright, times out, or isn't
// confident enough to trust unattended. On success, skips straight past the
// align screen into confirmScan -- the whole point of this feature -- so a
// normal scan really is just "snap the photo."
async function autoDetectAndProceed() {
  showScanStatus('Finding the page…', 'busy');
  state.scanCornersManuallyEdited = false;
  const attemptToken = ++scanAttemptToken;
  let orderedFractionCorners = null;
  let confidence = 0;
  let failureDetail = null; // set only on a caught error -- see buildAutoDetectHint
  const detectionPromise = detectPageCornersInWorker(state.scanPhotoDataUrl, state.scanImageWidth, state.scanImageHeight);
  try {
    const quad = await withTimeout(detectionPromise, AUTO_DETECT_TIMEOUT_MS, describeDetectionTimeout);
    if (quad) {
      const ordered = orderQuadPoints(quad);
      confidence = scoreQuadConfidence(ordered, state.scanImageWidth, state.scanImageHeight).score;
      orderedFractionCorners = ordered.map(([x, y]) => [x / state.scanImageWidth, y / state.scanImageHeight]);
    }
  } catch (error) {
    // Best-effort enhancement -- any failure (library didn't load, timed
    // out, no network, WASM unsupported, nothing found) just falls back to
    // the manual step below rather than blocking the scan entirely. A
    // timeout specifically (as opposed to a hard error like a 404) means the
    // underlying detectionPromise is still running, not dead -- worth
    // keeping an ear out for in case it finishes late (see below) rather
    // than just discarding it along with the race.
    console.error('Automatic page detection failed:', error);
    failureDetail = error.message;
    applyLateDetectionIfStillUseful(detectionPromise, attemptToken);
  }

  if (orderedFractionCorners && confidence >= CORNER_CONFIDENCE_THRESHOLD) {
    state.scanCorners = orderedFractionCorners;
    await confirmScan();
    return;
  }

  state.scanCorners = orderedFractionCorners || DEFAULT_SCAN_CORNERS;
  $('scanAlignHint').textContent = buildAutoDetectHint(orderedFractionCorners, confidence, failureDetail);
  $('scanStatus').hidden = true;
  $('scanAlign').hidden = false;
  renderScanCorners();
}

// A timed-out detection isn't a dead one -- Promise.race in withTimeout just
// stops WAITING on detectionPromise, it doesn't cancel the worker's own
// opencv.js load+scan, which keeps running regardless. Most of the time
// that's wasted effort once the reader's already looking at (or has already
// finished) the manual screen, but it's still real work already paid for in
// download bytes and battery -- if it lands while they're still there and
// haven't started dragging a corner themselves, showing it beats throwing it
// away and asking them to redo by hand what the detector was about to hand
// them anyway.
function applyLateDetectionIfStillUseful(detectionPromise, attemptToken) {
  detectionPromise.then((quad) => {
    if (!quad) return; // detector finished but found nothing -- nothing to offer
    if (attemptToken !== scanAttemptToken) return; // a newer photo/attempt has since started
    if (state.scanCornersManuallyEdited) return; // don't clobber a correction they've already made
    if ($('scanAlign').hidden) return; // they've moved on (confirmed, or left the scan flow) already
    const ordered = orderQuadPoints(quad);
    const confidence = scoreQuadConfidence(ordered, state.scanImageWidth, state.scanImageHeight).score;
    state.scanCorners = ordered.map(([x, y]) => [x / state.scanImageWidth, y / state.scanImageHeight]);
    $('scanAlignHint').textContent = confidence >= CORNER_CONFIDENCE_THRESHOLD
      ? `Found the page after all (${Math.round(confidence * 100)}% confidence) — drag any corner that's off, then confirm.`
      : "Found a possible match after all, though we're not fully confident — check the corners, then confirm.";
    renderScanCorners();
  }).catch(() => {}); // the original failure is already reflected in the hint shown at the timeout
}

// Surfaces WHY auto-detect fell back to manual alignment, not just THAT it
// did -- without this, every fallback looked identical from the outside
// (silently swallowed into a console.error only the developer console could
// see), so a report of "still needed manual alignment" carried no way to
// tell a genuine detection miss apart from, say, the library timing out
// before it ever got to look at the photo. The exact wording here is what a
// reader would see and could quote back, turning the next report into real
// data instead of another guess.
function buildAutoDetectHint(orderedFractionCorners, confidence, failureDetail) {
  if (orderedFractionCorners) {
    return `We took a guess at the page's edges (${Math.round(confidence * 100)}% confidence) — drag any corner that's off, then confirm.`;
  }
  if (failureDetail) {
    return `Couldn't find the page automatically (${failureDetail}) — drag the four corners to match its real edges, then confirm.`;
  }
  return "Couldn't find the page automatically (no page-shaped edges found) — drag the four corners to match its real edges, then confirm.";
}

function resetScanUi() {
  stopScanCamera();
  $('scanIntro').hidden = false;
  $('scanAlign').hidden = true;
  $('scanResult').hidden = true;
  $('scanStatus').hidden = true;
  $('scanComparisonResult').hidden = true;
  $('scanCameraInput').value = '';
  $('scanLibraryInput').value = '';
  state.scanPhotoDataUrl = null;
  state.scanWidePhotoDataUrl = null;
  state.scanCorners = null;
  state.scanCornersManuallyEdited = false;
  state.scanWordBoxes = null;
  state.scanPageMap = null;
  state.scanOverlayKey = '';
  state.scanSelectedRef = null;
  state.scanWordBoxesA = null;
  state.scanWordBoxesB = null;
  state.scanTractate = null;
  state.scanDaf = null;
  state.scanAmud = 'a';
  const picker = $('scanVideoPicker');
  if (picker) picker.hidden = true;
  const amudToggle = $('scanAmudToggle');
  if (amudToggle) amudToggle.hidden = true;
  resetScanResultZoom();
}

function showScanStatus(message, kind) {
  const el = $('scanStatus');
  el.textContent = message;
  el.className = `scan-status${kind ? ` ${kind}` : ''}`;
  el.hidden = false;
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode that image.'));
    img.src = src;
  });
}

function downscaleImageFile(file, maxDimension) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.onload = async () => {
      try {
        const img = await loadImageElement(reader.result);
        const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
        const width = Math.round(img.naturalWidth * scale);
        const height = Math.round(img.naturalHeight * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.85), width, height });
      } catch (error) {
        reject(error);
      }
    };
    reader.readAsDataURL(file);
  });
}

async function handleScanFileSelected(file) {
  if (!file) return;
  try {
    const downscaled = await downscaleImageFile(file, SCAN_MAX_DIMENSION);
    state.scanPhotoDataUrl = downscaled.dataUrl;
    state.scanImageWidth = downscaled.width;
    state.scanImageHeight = downscaled.height;
    $('scanPhoto').src = state.scanPhotoDataUrl;
    $('scanIntro').hidden = true;
    $('scanResult').hidden = true;
    await autoDetectAndProceed();
  } catch (error) {
    console.error(error);
    showScanStatus(`Could not load that photo: ${error.message}`, 'error');
  }
}

// --- Guided-capture camera view -------------------------------------------
// The idea behind this whole block: instead of taking a photo blind (via the
// plain scanCameraInput file picker below, which hands off to the OS's own
// camera app) and THEN figuring out the page's corners after the fact (either
// by OpenCV guesswork or by dragging four handles), show a live camera feed
// with a page-shaped cutout the reader fits the physical page into BEFORE
// tapping the shutter. captureScanPhotoFromCamera() then crops the captured
// photo to exactly that cutout region, so the crop IS the alignment step --
// the resulting corners are just the full frame of the (already-cropped)
// photo, no detection needed.
//
// "Choose from library" lives inside this same view now (a button next to
// the shutter) rather than as its own separate entry point, and gets the
// identical cutout-crop treatment: picking a photo swaps the view from
// "live" mode into "photo" mode (scanCameraPhotoWrap) -- the chosen photo,
// pinch/drag-positioned behind the same cutout, cropped by a checkmark
// button instead of the shutter. Since the reader can't physically move a
// photo that's already been taken the way they can move a printed page in
// front of a live camera, positioning it themselves is the closest
// equivalent -- see computeCropSourceRect below.
let scanCameraStream = null;

// Nothing here can be exercised against a real camera in this sandbox (no
// camera hardware, and getUserMedia is unavailable in a headless browser
// with no device) -- verified instead with a synthetic MediaStream-shaped
// stub and, separately, the pure coordinate math in
// computeCaptureSourceRect below against hand-computed expected crops.
async function openScanCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $('scanCameraInput').click(); // no live-camera support -- fall back to the plain file picker
    return;
  }
  try {
    scanCameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1920 } },
      audio: false,
    });
  } catch (error) {
    console.error('Could not open the camera:', error);
    $('scanCameraInput').click(); // denied/unavailable -- same fallback
    return;
  }
  const video = $('scanCameraVideo');
  video.srcObject = scanCameraStream;
  $('scanCameraView').hidden = false;
}

// Stops the live stream without closing the whole camera view -- used when
// switching into "photo" mode (see showScanCameraPhotoCrop), where the live
// feed isn't needed anymore but the view itself stays open.
function stopScanCameraStream() {
  scanCameraStream?.getTracks().forEach((track) => track.stop());
  scanCameraStream = null;
  const video = $('scanCameraVideo');
  if (video) video.srcObject = null;
}

function stopScanCamera() {
  stopScanCameraStream();
  // The Daf Scan camera view only exists on player/index.html -- switchDafView
  // calls this unconditionally on every page that shares app.js (browse,
  // watch, studio have no Daf Scan tab at all), so this whole guided-capture
  // teardown needs to no-op cleanly rather than assume the markup is there.
  const view = $('scanCameraView');
  if (!view) return;
  view.hidden = true;
  hideScanCameraPhotoCrop(); // leave it reset to "live" mode for next time
}

// Maps the on-screen cutout rectangle back into the video's own native pixel
// space, so the captured frame can be cropped to exactly what the reader saw
// framed. videoEl is styled with object-fit: cover (see styles.css), which
// scales the video uniformly to fully cover its CSS box and crops whichever
// axis overflows -- this is that same transform's inverse. A pure function
// of its two arguments' rects/dimensions (no globals), so it's fully
// unit-testable by mocking getBoundingClientRect() and videoWidth/videoHeight
// without a real camera.
function computeCaptureSourceRect(videoEl, cutoutEl) {
  const videoRect = videoEl.getBoundingClientRect();
  const cutoutRect = cutoutEl.getBoundingClientRect();
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (!vw || !vh || !videoRect.width || !videoRect.height) return null;

  const coverScale = Math.max(videoRect.width / vw, videoRect.height / vh);
  const displayedVideoWidth = vw * coverScale;
  const displayedVideoHeight = vh * coverScale;
  const croppedX = (displayedVideoWidth - videoRect.width) / 2;
  const croppedY = (displayedVideoHeight - videoRect.height) / 2;

  const relLeft = (cutoutRect.left - videoRect.left) + croppedX;
  const relTop = (cutoutRect.top - videoRect.top) + croppedY;

  const sx = relLeft / coverScale;
  const sy = relTop / coverScale;
  const sWidth = cutoutRect.width / coverScale;
  const sHeight = cutoutRect.height / coverScale;

  // The cutout is designed to always sit inside the video's covered area --
  // clamp defensively against any rounding/layout edge case rather than
  // trusting that geometrically.
  const clampedX = Math.max(0, Math.min(sx, vw));
  const clampedY = Math.max(0, Math.min(sy, vh));
  return {
    sx: clampedX,
    sy: clampedY,
    sWidth: Math.max(1, Math.min(sWidth, vw - clampedX)),
    sHeight: Math.max(1, Math.min(sHeight, vh - clampedY)),
  };
}

// The reader already aligned the page to the cutout's edges before tapping
// the shutter (or, for a library photo, before tapping the checkmark) -- the
// crop below IS that alignment, so the corners are simply the resulting
// photo's own full frame, no OpenCV detection involved either way.
const FULL_FRAME_SCAN_CORNERS = [[0, 0], [1, 0], [1, 1], [0, 1]];

function captureScanPhotoFromCamera() {
  const video = $('scanCameraVideo');
  const source = computeCaptureSourceRect(video, $('scanCameraCutout'));
  if (!source) throw new Error('The camera is not ready yet.');
  const scale = Math.min(1, SCAN_MAX_DIMENSION / Math.max(source.sWidth, source.sHeight));
  const width = Math.round(source.sWidth * scale);
  const height = Math.round(source.sHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(video, source.sx, source.sy, source.sWidth, source.sHeight, 0, 0, width, height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.85), width, height };
}

// Captures the FULL video frame, not just the cutout region -- taken at the
// exact same shutter press as captureScanPhotoFromCamera's own tight crop,
// this is what state.scanWidePhotoDataUrl stashes for a later "Reposition
// photo" recovery (see its own comment). The tight crop alone has no slack
// to correct a bad framing from; this does.
function captureScanWidePhotoFromCamera() {
  const video = $('scanCameraVideo');
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, SCAN_MAX_DIMENSION / Math.max(vw, vh));
  const width = Math.round(vw * scale);
  const height = Math.round(vh * scale);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(video, 0, 0, vw, vh, 0, 0, width, height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.85), width, height };
}

async function proceedWithScanCorners(dataUrl, width, height) {
  state.scanPhotoDataUrl = dataUrl;
  state.scanImageWidth = width;
  state.scanImageHeight = height;
  state.scanCorners = FULL_FRAME_SCAN_CORNERS.map((point) => [...point]); // fresh copy -- confirmScan's own fallback screen lets the reader drag these
  state.scanCornersManuallyEdited = false;
  $('scanPhoto').src = dataUrl;
  $('scanIntro').hidden = true;
  $('scanResult').hidden = true;
  await confirmScan();
}

async function handleScanCameraCapture() {
  try {
    const { dataUrl, width, height } = captureScanPhotoFromCamera();
    // Best-effort -- a wide capture failing (video not ready in the exact
    // same frame, an odd browser quirk) should never block the real scan,
    // it only means "Reposition photo" won't have anything to offer later.
    state.scanWidePhotoDataUrl = captureScanWidePhotoFromCamera()?.dataUrl || null;
    stopScanCamera();
    await proceedWithScanCorners(dataUrl, width, height);
  } catch (error) {
    console.error(error);
    showScanStatus(`Could not capture that photo: ${error.message}`, 'error');
  }
}

// --- Library photo: same cutout, pinch/drag instead of physically framing --
// A separate, small pinch/pan/zoom controller from the scan-result photo's
// (wireScanResultZoom et al) rather than sharing one -- same underlying math,
// but kept independent so a change here can't regress that already-shipped
// screen, and vice versa.
// Was a flat 1 -- a real report caught the actual bug this caused directly:
// the img is laid out at width:100% of its wrap (see .scan-camera-photo),
// so "zoom 1" means "as wide as the screen," which for a portrait daf photo
// is routinely TALLER than the cutout. With no way to zoom below that, the
// reader could shrink the photo no further than the screenshot they sent
// showed -- page cut off top and bottom, no amount of pinching-out helped,
// because 1 was already the floor. computeMinCropZoom() replaces that fixed
// floor with whatever zoom actually fits the WHOLE photo inside the cutout
// on both axes (same idea as CSS object-fit: contain) -- recomputed fresh
// per photo in showScanCameraPhotoCrop, since it depends on that photo's own
// dimensions, not a constant that could ever be right for every photo.
let scanCropZoomMin = 1;
const SCAN_CROP_ZOOM_MAX = 4;
let scanCropZoom = 1, scanCropPanX = 0, scanCropPanY = 0;
const scanCropPointers = new Map();
let scanCropDragStart = null; // { x, y, panX, panY }
let scanCropPinchStart = null; // { dist, midX, midY, zoom, panX, panY }

function computeMinCropZoom() {
  const img = $('scanCameraPhotoZoom');
  const wrap = $('scanCameraPhotoWrap');
  const cutout = $('scanCameraCutout');
  if (!img?.naturalWidth || !img.naturalHeight) return 1;
  const wrapRect = wrap.getBoundingClientRect();
  const cutoutRect = cutout.getBoundingClientRect();
  if (!wrapRect.width || !cutoutRect.width || !cutoutRect.height) return 1;
  const displayedWidth = wrapRect.width; // the img is styled width:100% of the wrap at zoom 1
  const displayedHeight = displayedWidth * (img.naturalHeight / img.naturalWidth);
  // Whichever axis needs to shrink MORE to fit is the one that actually
  // constrains "does the whole photo fit" -- using the smaller of the two
  // guarantees BOTH axes end up at or under the cutout's size, not just one.
  return Math.min(cutoutRect.width / displayedWidth, cutoutRect.height / displayedHeight);
}

function applyScanCropTransform() {
  const layer = $('scanCameraPhotoZoom');
  if (layer) layer.style.transform = `translate(${scanCropPanX}px, ${scanCropPanY}px) scale(${scanCropZoom})`;
}

// Starts at scanCropZoomMin (the whole photo visible, fit inside the
// cutout) rather than always centered/zoomed-to-1 -- a reader who took a
// well-framed photo shouldn't have to manually zoom out on every single
// scan just to see the page they already have in frame.
function resetScanCropTransform() {
  scanCropZoomMin = computeMinCropZoom();
  scanCropZoom = scanCropZoomMin;
  scanCropPanX = 0;
  scanCropPanY = 0;
  applyScanCropTransform();
}

function scanCropPointerMidpoint() {
  const [a, b] = [...scanCropPointers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function scanCropPointerDistance() {
  const [a, b] = [...scanCropPointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clampScanCropPanAtMinZoom() {
  if (scanCropZoom > scanCropZoomMin) return;
  scanCropPanX = 0;
  scanCropPanY = 0;
}

function handleScanCropPointerDown(event) {
  $('scanCameraPhotoWrap').setPointerCapture(event.pointerId);
  scanCropPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (scanCropPointers.size === 1) {
    scanCropDragStart = { x: event.clientX, y: event.clientY, panX: scanCropPanX, panY: scanCropPanY };
    scanCropPinchStart = null;
  } else if (scanCropPointers.size === 2) {
    const mid = scanCropPointerMidpoint();
    scanCropPinchStart = {
      dist: scanCropPointerDistance(),
      midX: mid.x,
      midY: mid.y,
      zoom: scanCropZoom,
      panX: scanCropPanX,
      panY: scanCropPanY,
    };
  }
  $('scanCameraPhotoZoom')?.classList.add('dragging');
}

function handleScanCropPointerMove(event) {
  if (!scanCropPointers.has(event.pointerId)) return;
  scanCropPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (scanCropPointers.size >= 2 && scanCropPinchStart) {
    const dist = scanCropPointerDistance();
    const ratio = dist / (scanCropPinchStart.dist || dist || 1);
    scanCropZoom = Math.max(scanCropZoomMin, Math.min(SCAN_CROP_ZOOM_MAX, scanCropPinchStart.zoom * ratio));
    const mid = scanCropPointerMidpoint();
    scanCropPanX = scanCropPinchStart.panX + (mid.x - scanCropPinchStart.midX);
    scanCropPanY = scanCropPinchStart.panY + (mid.y - scanCropPinchStart.midY);
    clampScanCropPanAtMinZoom();
    applyScanCropTransform();
  } else if (scanCropDragStart) {
    const pt = scanCropPointers.get(event.pointerId);
    scanCropPanX = scanCropDragStart.panX + (pt.x - scanCropDragStart.x);
    scanCropPanY = scanCropDragStart.panY + (pt.y - scanCropDragStart.y);
    applyScanCropTransform();
  }
}

function handleScanCropPointerUp(event) {
  scanCropPointers.delete(event.pointerId);
  if (scanCropPointers.size < 2) scanCropPinchStart = null;
  if (scanCropPointers.size === 1) {
    const [remaining] = scanCropPointers.values();
    scanCropDragStart = { x: remaining.x, y: remaining.y, panX: scanCropPanX, panY: scanCropPanY };
  } else if (scanCropPointers.size === 0) {
    scanCropDragStart = null;
    $('scanCameraPhotoZoom')?.classList.remove('dragging');
  }
}

async function showScanCameraPhotoCrop(dataUrl) {
  // Stashed here, not just at the two call sites (library pick, and
  // handleScanRepositionButton's own re-entry) -- this is the one function
  // both paths always go through before a crop gets submitted, so it is the
  // single place a "Reposition photo" recovery can always find a wide photo
  // to come back to, regardless of how the reader got here.
  state.scanWidePhotoDataUrl = dataUrl;
  stopScanCameraStream(); // no need to keep the live feed running while cropping a chosen photo
  $('scanCameraVideo').hidden = true;
  $('scanCameraPhotoWrap').hidden = false;
  $('scanCameraShutterButton').hidden = true;
  $('scanCameraConfirmCropButton').hidden = false;
  $('scanCameraLibraryButton').hidden = true;
  $('scanCameraHint').textContent = "Pinch or drag the photo to fit the page inside the frame, then tap the checkmark.";
  $('scanCameraTips').hidden = true; // framing tips (hold flat, avoid shadows) don't apply to an already-taken photo
  $('scanCameraView').hidden = false; // must happen before decode() below -- computeMinCropZoom needs real layout, which a hidden view doesn't have

  const img = $('scanCameraPhotoZoom');
  img.src = dataUrl;
  try {
    await img.decode();
  } catch (error) {
    console.error('Could not decode the chosen photo:', error);
  }
  // Only now does the img have real naturalWidth/Height to fit against --
  // resetScanCropTransform's computeMinCropZoom falls back to zoom 1 if
  // decode() failed above, same as it always did before this existed.
  resetScanCropTransform();
}

function hideScanCameraPhotoCrop() {
  $('scanCameraVideo').hidden = false;
  $('scanCameraPhotoWrap').hidden = true;
  $('scanCameraShutterButton').hidden = false;
  $('scanCameraConfirmCropButton').hidden = true;
  $('scanCameraLibraryButton').hidden = false;
  $('scanCameraHint').textContent = 'Fit the page inside the frame, then tap to capture.';
  $('scanCameraTips').hidden = false;
}

async function handleLibraryPhotoSelected(file) {
  if (!file) return;
  try {
    const downscaled = await downscaleImageFile(file, SCAN_MAX_DIMENSION);
    await showScanCameraPhotoCrop(downscaled.dataUrl);
  } catch (error) {
    console.error(error);
    showScanStatus(`Could not load that photo: ${error.message}`, 'error');
  }
}

// Same object-fit:cover-inverse idea as computeCaptureSourceRect, but for a
// photo positioned by a CSS translate/scale transform (see
// applyScanCropTransform) instead of the camera's fixed object-fit: cover --
// the img is laid out at width:100% of its wrap (height:auto, so
// displayedWidth == wrap's width) before that transform is applied on top,
// with transform-origin: 0 0, so a screen point maps back to the image's own
// natural pixel space by first undoing the pan/scale, then undoing the
// width:100% display scale. Pure function of its arguments (only reads
// getBoundingClientRect()/naturalWidth/naturalHeight), so it's testable with
// plain stand-in objects and explicit pan/zoom values, no real image needed.
function computeCropSourceRect(imgEl, wrapEl, cutoutEl, panX, panY, zoom) {
  const wrapRect = wrapEl.getBoundingClientRect();
  const cutoutRect = cutoutEl.getBoundingClientRect();
  const nw = imgEl.naturalWidth, nh = imgEl.naturalHeight;
  if (!nw || !nh || !wrapRect.width) return null;

  const displayedWidth = wrapRect.width; // the img is styled width:100% of the wrap
  const nativeScale = nw / displayedWidth; // == nh / (displayedWidth * nh/nw)

  const cutoutLeftInWrap = cutoutRect.left - wrapRect.left;
  const cutoutTopInWrap = cutoutRect.top - wrapRect.top;

  const localLeft = (cutoutLeftInWrap - panX) / zoom;
  const localTop = (cutoutTopInWrap - panY) / zoom;
  const localWidth = cutoutRect.width / zoom;
  const localHeight = cutoutRect.height / zoom;

  const sx = localLeft * nativeScale;
  const sy = localTop * nativeScale;
  const sWidth = localWidth * nativeScale;
  const sHeight = localHeight * nativeScale;

  // Unlike the live camera (object-fit: cover geometrically guarantees the
  // cutout is always fully covered), a reader can zoom/pan a library photo
  // so the cutout only partly overlaps it -- clamp to the photo's own
  // bounds rather than trusting that geometrically.
  const clampedX = Math.max(0, Math.min(sx, nw));
  const clampedY = Math.max(0, Math.min(sy, nh));
  return {
    sx: clampedX,
    sy: clampedY,
    sWidth: Math.max(1, Math.min(sWidth, nw - clampedX)),
    sHeight: Math.max(1, Math.min(sHeight, nh - clampedY)),
  };
}

async function handleScanCameraConfirmCrop() {
  try {
    const img = $('scanCameraPhotoZoom');
    const source = computeCropSourceRect(img, $('scanCameraPhotoWrap'), $('scanCameraCutout'), scanCropPanX, scanCropPanY, scanCropZoom);
    if (!source) throw new Error('The photo is not ready yet.');
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(source.sWidth);
    canvas.height = Math.round(source.sHeight);
    canvas.getContext('2d').drawImage(img, source.sx, source.sy, source.sWidth, source.sHeight, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    stopScanCamera();
    await proceedWithScanCorners(dataUrl, canvas.width, canvas.height);
  } catch (error) {
    console.error(error);
    showScanStatus(`Could not crop that photo: ${error.message}`, 'error');
  }
}

// "Reposition photo" on the failed-scan recovery screen (see confirmScan's
// catch block) -- reopens the SAME pinch/pan crop UI a library-picked photo
// already gets, on the widest photo this attempt has (see
// state.scanWidePhotoDataUrl), so a reader whose framing missed the header
// can fix it and rescan without a full retake. No-ops if nothing was
// stashed (shouldn't happen in practice -- both capture paths always stash
// one -- but this screen can in principle be reached from state a future
// change forgot to set it for).
async function handleScanRepositionButton() {
  if (!state.scanWidePhotoDataUrl) return;
  $('scanAlign').hidden = true;
  $('scanComparisonResult').hidden = true;
  await showScanCameraPhotoCrop(state.scanWidePhotoDataUrl);
}

function renderScanCorners() {
  if (!state.scanCorners) return;
  document.querySelectorAll('.scan-corner-handle').forEach((handle) => {
    const [x, y] = state.scanCorners[Number(handle.dataset.corner)];
    handle.style.left = `${x * 100}%`;
    handle.style.top = `${y * 100}%`;
  });
  const points = state.scanCorners.map(([x, y]) => `${x * 100},${y * 100}`).join(' ');
  $('scanCornerLines').innerHTML = `<polygon points="${points}"></polygon>`;
}

function handleScanCornerPointerDown(event) {
  state.scanDraggingCorner = Number(event.currentTarget.dataset.corner);
  state.scanCornersManuallyEdited = true;
  event.currentTarget.setPointerCapture(event.pointerId);
}

function handleScanCornerPointerMove(event) {
  if (state.scanDraggingCorner === null) return;
  const rect = $('scanAlignWrap').getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
  state.scanCorners[state.scanDraggingCorner] = [x, y];
  renderScanCorners();
}

function handleScanCornerPointerUp() {
  state.scanDraggingCorner = null;
}

// engineOverride: set when the reader is resolving a comparison
// disagreement by picking one engine's match explicitly (see
// showScanComparison's buttons) -- bypasses #scanEngineToggle for just this
// one request, re-running the plain single-engine path rather than "both"
// again.
async function confirmScan(engineOverride = null) {
  if (!state.scanPhotoDataUrl || !state.scanCorners) return;
  $('scanComparisonResult').hidden = true;
  showScanStatus('Reading the page header…', 'busy');
  $('scanConfirmButton').disabled = true;
  try {
    const imageBase64 = state.scanPhotoDataUrl.split(',')[1];
    const corners = state.scanCorners.map(([x, y]) => [x * state.scanImageWidth, y * state.scanImageHeight]);
    const response = await fetch('/api/scan-daf-page', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64,
        imageWidth: state.scanImageWidth,
        imageHeight: state.scanImageHeight,
        corners,
        // Reuses the same generic active-option lookup the Regular/Chazarah
        // and English/Hebrew toggles already use (see activeShiurVariant) --
        // #scanEngineToggle is just another .shiur-variant-option group,
        // keyed by data-variant="tesseract"/"google-vision"/"both" instead
        // of a shiur variant. See scan-daf-page.mjs's own engine-selection
        // comment for what each option actually does server-side.
        engine: engineOverride || activeShiurVariant('scanEngineToggle'),
        // See state.scanHeaderBandFraction's own comment -- keeps the
        // server's real crop in lockstep with whatever height the capture
        // UI's on-screen header guide actually showed the reader.
        headerBandFraction: state.scanHeaderBandFraction,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not scan this page.');
    // engine: 'both' with no agreement (or one/both engines failing to
    // match at all) comes back with a comparison but no wordBoxes -- there's
    // no single daf to actually show a result for yet, so this shows the
    // comparison and lets the reader pick one instead of calling
    // showScanResult on data that doesn't exist.
    if (result.comparison && !result.wordBoxes) {
      showScanComparison(result.comparison);
      return;
    }
    await showScanResult(result);
  } catch (error) {
    console.error(error);
    showScanStatus(error.message, 'error');
    // A failed scan needs a concrete next step -- reveal the corner
    // adjustment screen (already seeded with whatever corners were used,
    // auto-detected or not) rather than a dead end. This matters most for
    // the auto-detect path above, which normally skips this screen entirely
    // and would otherwise leave the reader stranded on just an error message
    // with no visible way to retry.
    $('scanAlignHint').textContent = "That didn't work — check the corners match the page's real edges, then try again.";
    $('scanAlign').hidden = false;
    renderScanCorners();
  } finally {
    $('scanConfirmButton').disabled = false;
  }
}

// engine: 'both' with the two engines disagreeing (or one/both unable to
// identify any daf) -- shows what each one found and lets the reader pick
// which to trust, re-scanning with that one engine forced (the normal
// single-engine confirmScan path, which always returns real wordBoxes on a
// match).
function showScanComparison(comparison) {
  const describe = (label, info) => (info.error ? `${label}: ${info.error}` : `${label} matched ${info.ref} (score ${info.matchScore}).`);
  $('scanComparisonText').textContent = `${describe('Tesseract', comparison.tesseract)} ${describe('Google Vision', comparison.googleVision)}`;
  const tesseractButton = $('scanUseTesseractButton');
  const visionButton = $('scanUseVisionButton');
  tesseractButton.hidden = Boolean(comparison.tesseract.error);
  visionButton.hidden = Boolean(comparison.googleVision.error);
  if (!comparison.tesseract.error) tesseractButton.textContent = `Use Tesseract's match (${comparison.tesseract.ref})`;
  if (!comparison.googleVision.error) visionButton.textContent = `Use Google Vision's match (${comparison.googleVision.ref})`;
  $('scanStatus').hidden = true;
  $('scanAlign').hidden = false;
  $('scanComparisonResult').hidden = false;
}

async function showScanResult(result) {
  // Which amud to start on now comes from the header's own layout (see
  // resolveAmud in shared/daf-header-vocabulary.mjs -- daf number left of
  // the tractate/perek name means amud א, right of it means amud ב),
  // falling back to 'a' when the server couldn't tell or amud-ב's page data
  // isn't published yet. wordBoxes/wordBoxesB themselves are still always
  // amud א's and amud ב's own boxes specifically (wordBoxesB stays absent
  // when that side has no data at all), stashed here so switchScanAmud can
  // flip between them with no extra round trip -- result.amud only decides
  // which of the two to show FIRST.
  state.scanTractate = result.tractate;
  state.scanDaf = result.daf;
  state.scanAmud = result.amud || 'a';
  state.scanWordBoxesA = result.wordBoxes;
  state.scanWordBoxesB = result.wordBoxesB || null;

  $('scanResultPhoto').src = state.scanPhotoDataUrl;
  $('scanAlign').hidden = true;
  $('scanResult').hidden = false;
  $('scanStatus').hidden = true;
  resetScanResultZoom();
  updateScanAmudToggle();

  // engine: 'both' only ever reaches here when the two engines agreed (see
  // confirmScan) -- worth saying so, since that's a stronger confirmation
  // than either engine alone gives. Only meaningful for the initial match --
  // switchScanAmud doesn't re-run OCR, so it passes no suffix.
  const hintSuffix = result.comparison
    ? ` Both engines agreed (Tesseract ${result.comparison.tesseract.matchScore}, Google Vision ${result.comparison.googleVision.matchScore}).`
    : '';
  const initialWordBoxes = state.scanAmud === 'b' ? state.scanWordBoxesB : state.scanWordBoxesA;
  await renderScanMatch(result.ref, initialWordBoxes, hintSuffix);

  await refreshScanVideoPicker(result.tractate, result.daf);
}

// Shared by showScanResult (the initial match) and switchScanAmud (flipping
// between an already-matched daf's amud א/ב) -- loads the given ref's video
// if it isn't already loaded, and rebuilds the tap-to-seek word overlay from
// the given wordBoxes.
async function renderScanMatch(ref, wordBoxes, hintSuffix = '') {
  $('scanResultHint').textContent = `Recognized ${ref} — tap a phrase to jump the video there. Pinch or scroll to zoom in.${hintSuffix}`;

  // A page was just identified -- this is the first point the video player
  // has anything useful to show, so reveal it now (see the ?view=scan
  // handler's scan-pending class) and load the matched daf's video right
  // away, instead of waiting for the reader's first word tap.
  document.body.classList.remove('scan-pending');
  state.scanSelectedRef = ref;
  if (state.dafRef !== ref) {
    try {
      await loadDaf(ref);
      applyRealVideoTitle(ref);
    } catch (error) {
      console.error(error);
      showToast(`Could not load ${ref}: ${error.message}`, 'error');
    }
  }

  const overlay = $('scanWordOverlay');
  overlay.innerHTML = '';
  const activeOverlay = $('scanActiveOverlay');
  if (activeOverlay) activeOverlay.innerHTML = '';
  // scanWordBoxes/scanPageMap drive updateScanOverlay's live "highlight the
  // word being spoken right now" pass, the same way vilnaPageMap.wordBoxes
  // drives updateVilnaOverlay for the Vilna page view. #scanWordOverlay's
  // own elements below stay pure click targets, never touched by the
  // highlight -- see the state block's own comment for why.
  const normalizedWordBoxes = normalizePageWordBoxes(wordBoxes);
  state.scanWordBoxes = normalizedWordBoxes;
  state.scanPageMap = { wordBoxes: normalizedWordBoxes };
  state.scanOverlayKey = '';

  // One clickable region per PHRASE (segment), not per word -- the exact
  // same renderVilnaWordBoxes/groupBoxesIntoLineRects pass the Vilna page
  // uses for .vilna-phrase-box, and for the same reason: reported directly
  // as "the daf scan should have the same box per phrase as all the other
  // daf views." A word-sized box here was ALSO the old .vilna-word-box
  // mistake this app already found and fixed once -- deliberately oversized
  // for easier tapping, which routinely bled into the line above or below
  // and stole taps meant for a neighboring word. A phrase's own line-shaped
  // hit-region has no such padding to overlap with.
  //
  // By this point state.dafRef === ref is guaranteed (the loadDaf call
  // above either found it already loaded or just loaded it), so
  // state.segments is whichever alignment actually covers this scanned
  // page -- no video-free fallback is needed the way the Daf browser's
  // effectiveVilnaSegments() needs one, since a scan always has a daf (and
  // therefore a segments array, even if empty) behind it by now. A word
  // with no segment covering it at all is simply not a click target here,
  // same as on the Vilna page -- there is nothing to seek it to.
  //
  // inkBands is null: a scanned photo has no rendered canvas of its own to
  // measure real ink bands from (these boxes come from server-side OCR on
  // the photo), so this uses groupBoxesIntoLineRects's estimated-height
  // fallback, the same one updateVideoOverlay already relies on when the
  // Vilna canvas isn't visible.
  const spans = new Map(); // spanKey -> segment, deduped like renderVilnaWordBoxes
  state.segments.forEach((segment) => {
    const spanKey = `${segment.ref}:${segment.w0}:${segment.w1}`;
    if (!spans.has(spanKey)) spans.set(spanKey, segment);
  });
  for (const segment of spans.values()) {
    const hasRange = segment.w0 !== null && segment.w1 !== null;
    const boxes = normalizedWordBoxes
      .filter((box) => box.ref === segment.ref
        && (!hasRange || (box.wordIndex >= segment.w0 && box.wordIndex <= segment.w1)))
      .sort((a, b) => a.wordIndex - b.wordIndex);
    if (!boxes.length) continue;

    const els = groupBoxesIntoLineRects(boxes, state.scanPageMap, null).map((rect) => {
      const el = document.createElement('div');
      el.className = 'scan-phrase-box';
      el.style.left = `${rect.left * 100}%`;
      el.style.top = `${rect.top * 100}%`;
      el.style.width = `${rect.width * 100}%`;
      el.style.height = `${rect.height * 100}%`;
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      overlay.appendChild(el);
      return el;
    });
    // A phrase spanning several printed lines is several rect elements --
    // hovering any one of them highlights all of them together, and any of
    // them is an equally valid click target for the same phrase.
    const wordIndex = segment.w0 ?? 0;
    const onEnter = () => { for (const el of els) el.classList.add('phrase-hover'); };
    const onLeave = () => { for (const el of els) el.classList.remove('phrase-hover'); };
    const onClick = () => {
      hapticTap();
      tapScannedWord(segment.ref, wordIndex);
    };
    for (const el of els) {
      el.addEventListener('pointerenter', onEnter);
      el.addEventListener('pointerleave', onLeave);
      el.addEventListener('click', onClick);
    }
  }
  updateScanOverlay(getCurrentTime());
}

// Flips between amud א/ב of the currently-matched daf on the scan-result
// screen -- see scan-daf-page.mjs's own KNOWN v1 LIMITATION comment for why
// a photographed header alone can't tell which amud is open, and why the
// server sends word positions for both when it can (stashed as
// state.scanWordBoxesA/scanWordBoxesB in showScanResult).
async function switchScanAmud(side) {
  if (side === state.scanAmud) return;
  const wordBoxes = side === 'b' ? state.scanWordBoxesB : state.scanWordBoxesA;
  if (!wordBoxes) return;
  state.scanAmud = side;
  document.querySelectorAll('#scanAmudToggle .amud-option').forEach((button) => {
    button.classList.toggle('active', button.dataset.side === side);
  });
  await renderScanMatch(`${state.scanTractate} ${state.scanDaf}${side}`, wordBoxes);
  await refreshScanVideoPicker(state.scanTractate, state.scanDaf);
}

// Shows/hides #scanAmudToggle based on whether the server actually found
// amud-ב page data for this daf (state.scanWordBoxesB) -- not every daf has
// a published amud-ב yet (a tractate's last daf has none at all), and
// there's nothing useful to toggle to without it.
function updateScanAmudToggle() {
  const toggle = $('scanAmudToggle');
  if (!toggle) return;
  toggle.hidden = !state.scanWordBoxesB;
  toggle.querySelectorAll('.amud-option').forEach((button) => {
    button.classList.toggle('active', button.dataset.side === state.scanAmud);
  });
}

// Which amud is currently selected on the scan-result screen -- switchScanAmud
// keeps state.scanAmud in sync as the reader flips the toggle.
function scanDafAmudKey(daf) {
  return `${daf}${state.scanAmud}`;
}

// Shows/hides and populates the "which video" picker on the scan-result
// screen once a daf's actually been identified -- mirrors the Daf browser's
// own refreshDafPickerVariantLanguage (see there), reusing the exact same
// activeShiurVariant/setActiveShiurVariant/activeLanguage/setActiveLanguage
// helpers and list-synced-dapim.mjs data, just against a reader-facing
// picker instead of the admin-only setup-strip one (which is hidden for a
// normal reader -- see body.player-page:not(.is-admin) .setup-strip in
// player/index.html).
async function refreshScanVideoPicker(tractate, daf) {
  const picker = $('scanVideoPicker');
  if (!picker) return;
  const syncedDapim = await ensureSyncedDapimLoaded();
  const combos = syncedDapim[tractate]?.[scanDafAmudKey(daf)] || [];
  // Nothing to choose between -- only one (or zero, though a successful
  // match implies at least one) combo synced for this daf, so the picker
  // would just offer a single always-disabled option. Not worth showing.
  if (combos.length < 2) {
    picker.hidden = true;
    return;
  }
  picker.hidden = false;

  document.querySelectorAll('#scanShiurToggle .shiur-variant-option').forEach((button) => {
    button.disabled = !combos.some((c) => c.startsWith(button.dataset.variant === 'chazarah' ? 'chazarah' : 'regular'));
  });
  document.querySelectorAll('#scanLanguageToggle .language-option').forEach((button) => {
    button.disabled = !combos.some((c) => c.endsWith(button.dataset.language === 'he' ? 'He' : 'En'));
  });
  if (!combos.includes(comboKeyFor(activeShiurVariant('scanShiurToggle'), activeLanguage('scanLanguageToggle')))) {
    const fallback = combos[0];
    setActiveShiurVariant('scanShiurToggle', fallback.startsWith('chazarah') ? 'chazarah' : 'regular');
    setActiveLanguage('scanLanguageToggle', fallback.endsWith('He') ? 'he' : 'en');
  }
}

// Loads whichever combo the scan-result video picker's toggles now select --
// wired to both toggles' buttons (see the DOM listeners near switchDafView).
async function switchScanVideo() {
  const parsed = parseDafRef(state.scanSelectedRef);
  if (!parsed) return;
  const variantSuffix = activeShiurVariant('scanShiurToggle') === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (activeLanguage('scanLanguageToggle') === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(parsed.maggid);
  const ref = `${parsed.tractate} ${parsed.daf}${parsed.amud}${variantSuffix}${languageSuffix}`;
  if (ref === state.scanSelectedRef) return;
  state.scanSelectedRef = ref;
  try {
    await loadDaf(ref);
    applyRealVideoTitle(ref);
  } catch (error) {
    console.error(error);
    showToast(`Could not load ${ref}: ${error.message}`, 'error');
  }
}

// Live "highlight the word being spoken right now" on the scanned photo --
// the scan feature's equivalent of updateVilnaOverlay (see there for the
// full rationale, including why this is keyed on the whole segment/phrase
// rather than just wordTimeline, and why the dedup key exists). Reads from
// scanWordBoxes/scanPageMap (populated in renderScanMatch) instead of
// vilnaPageMap.wordBoxes, since a scanned photo isn't necessarily showing
// the same daf as state.vilnaPageMap would resolve to (Vilna-page and Scan
// are independent view-switch tabs on the same daf).
//
// Draws merged per-line bars into #scanActiveOverlay via
// groupBoxesIntoLineRects/appendLineRects -- the same pass
// updateVilnaOverlay uses -- rather than toggling an 'active' class per
// word box the way this used to. That per-word toggle was the last place
// still drawing the old oversized, solid-yellow per-word highlight
// (.scan-word-box.active) the rest of the daf/video views moved off of when
// updateVilnaOverlay/updateVideoOverlay were rebuilt around merged line
// rects: reported directly as "still boxy and yellow" against the current
// blue bar the other two views share. inkBands is always null here -- a
// scanned photo has no rendered canvas of its own to measure real ink bands
// from (these boxes come from server-side OCR on the photo, not from pdf.js
// rasterizing a page DafSync owns) -- groupBoxesIntoLineRects degrades to
// its estimated-height fallback in that case, the same fallback
// updateVideoOverlay already relies on when the Vilna canvas isn't visible.
function updateScanOverlay(time) {
  const overlay = $('scanActiveOverlay');
  if (!overlay) return;
  if (!state.scanWordBoxes || !state.scanWordBoxes.length) {
    if (state.scanOverlayKey) {
      overlay.innerHTML = '';
      state.scanOverlayKey = '';
    }
    return;
  }
  const activeSegment = state.segments[state.activeIndex];
  const dedupKey = activeSegment ? `${activeSegment.ref}:${activeSegment.w0}:${activeSegment.w1}` : '';
  if (dedupKey === state.scanOverlayKey) return;
  state.scanOverlayKey = dedupKey;

  overlay.innerHTML = '';
  if (!activeSegment) return;
  const hasRange = activeSegment.w0 !== null && activeSegment.w1 !== null;
  const boxes = state.scanWordBoxes
    .filter((box) => box.ref === activeSegment.ref
      && (!hasRange || (box.wordIndex >= activeSegment.w0 && box.wordIndex <= activeSegment.w1)))
    .sort((a, b) => a.wordIndex - b.wordIndex);
  appendLineRects(overlay, groupBoxesIntoLineRects(boxes, state.scanPageMap, null), 'scan-active-rect');
}

// Pinch-to-zoom on the synced result photo. A CSS transform on
// #scanResultZoom (the img + its word-tap overlay, moved together as one
// unit) inside #scanResultWrap, which stays the fixed-size, overflow:hidden
// viewport -- same "pointer map + pinch/drag baseline" shape as the video
// overlay's handleOverlayPointerDown/Move/Up (see there), simplified since a
// plain CSS translate/scale needs no canvas-pixel/page-fraction conversion.
const SCAN_RESULT_ZOOM_MIN = 1;
const SCAN_RESULT_ZOOM_MAX = 4;
const scanResultPointers = new Map();
let scanResultDragMoved = false;
let scanResultDragStart = null; // { x, y, panX, panY }
let scanResultPinchStart = null; // { dist, midX, midY, zoom, panX, panY }

function applyScanResultZoom() {
  const layer = $('scanResultZoom');
  if (layer) layer.style.transform = `translate(${state.scanResultPanX}px, ${state.scanResultPanY}px) scale(${state.scanResultZoom})`;
}

function resetScanResultZoom() {
  state.scanResultZoom = 1;
  state.scanResultPanX = 0;
  state.scanResultPanY = 0;
  applyScanResultZoom();
}

function scanResultPointerMidpoint() {
  const [a, b] = [...scanResultPointers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function scanResultPointerDistance() {
  const [a, b] = [...scanResultPointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function handleScanResultPointerDown(event) {
  $('scanResultWrap').setPointerCapture(event.pointerId);
  scanResultPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (scanResultPointers.size === 1) {
    scanResultDragMoved = false;
    scanResultDragStart = { x: event.clientX, y: event.clientY, panX: state.scanResultPanX, panY: state.scanResultPanY };
    scanResultPinchStart = null;
  } else if (scanResultPointers.size === 2) {
    scanResultDragMoved = true; // a pinch is never a click, on either finger
    const mid = scanResultPointerMidpoint();
    scanResultPinchStart = {
      dist: scanResultPointerDistance(),
      midX: mid.x,
      midY: mid.y,
      zoom: state.scanResultZoom,
      panX: state.scanResultPanX,
      panY: state.scanResultPanY,
    };
  }
  $('scanResultZoom').classList.add('dragging');
}

function handleScanResultPointerMove(event) {
  if (!scanResultPointers.has(event.pointerId)) return;
  scanResultPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (scanResultPointers.size >= 2 && scanResultPinchStart) {
    const dist = scanResultPointerDistance();
    const ratio = dist / (scanResultPinchStart.dist || dist || 1);
    state.scanResultZoom = Math.max(SCAN_RESULT_ZOOM_MIN, Math.min(SCAN_RESULT_ZOOM_MAX, scanResultPinchStart.zoom * ratio));
    const mid = scanResultPointerMidpoint();
    state.scanResultPanX = scanResultPinchStart.panX + (mid.x - scanResultPinchStart.midX);
    state.scanResultPanY = scanResultPinchStart.panY + (mid.y - scanResultPinchStart.midY);
    clampScanResultPanAtMinZoom();
    applyScanResultZoom();
  } else if (scanResultDragStart && state.scanResultZoom > SCAN_RESULT_ZOOM_MIN) {
    const pt = scanResultPointers.get(event.pointerId);
    const dx = pt.x - scanResultDragStart.x;
    const dy = pt.y - scanResultDragStart.y;
    if (Math.hypot(dx, dy) > 6) scanResultDragMoved = true;
    state.scanResultPanX = scanResultDragStart.panX + dx;
    state.scanResultPanY = scanResultDragStart.panY + dy;
    applyScanResultZoom();
  }
}

// Snaps pan back to centered once fully zoomed back out, so pinching back
// to 1x always returns to the original, un-panned view instead of leaving
// the photo stuck off to one side.
function clampScanResultPanAtMinZoom() {
  if (state.scanResultZoom > SCAN_RESULT_ZOOM_MIN) return;
  state.scanResultPanX = 0;
  state.scanResultPanY = 0;
}

function handleScanResultPointerUp(event) {
  scanResultPointers.delete(event.pointerId);
  if (scanResultPointers.size < 2) scanResultPinchStart = null;
  if (scanResultPointers.size === 1) {
    // Re-baseline from the remaining finger's current position so the pan
    // doesn't jump when the second finger lifts mid-pinch.
    const [remaining] = scanResultPointers.values();
    scanResultDragStart = { x: remaining.x, y: remaining.y, panX: state.scanResultPanX, panY: state.scanResultPanY };
  } else if (scanResultPointers.size === 0) {
    scanResultDragStart = null;
    $('scanResultZoom').classList.remove('dragging');
  }
}

function handleScanResultWheel(event) {
  if (!event.ctrlKey) return; // trackpad pinch on desktop; leave normal page scroll alone
  event.preventDefault();
  const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
  state.scanResultZoom = Math.max(SCAN_RESULT_ZOOM_MIN, Math.min(SCAN_RESULT_ZOOM_MAX, state.scanResultZoom * factor));
  clampScanResultPanAtMinZoom();
  applyScanResultZoom();
}

// A pinch/drag that ends on a word box shouldn't also register as a tap on
// it -- capture-phase so this runs before the word box's own bubbling click
// listener (see showScanResult).
function suppressScanResultClickAfterDrag(event) {
  if (scanResultDragMoved) {
    event.stopPropagation();
    scanResultDragMoved = false;
  }
}

// A scanned word can belong to a different daf than whatever's currently
// loaded (the reader might scan a page before ever loading its video) --
// seekToVilnaWord only knows about the *currently loaded* daf's segments/
// wordTimeline, so load the scanned daf first if it isn't already on screen.
// Reads state.scanSelectedRef (set in showScanResult, updated by the
// video-variant picker's switchScanVideo) rather than taking a ref
// parameter -- it's already a plain daf-level ref ("Chullin 101a", or that
// plus a "(Chazarah Daf)"/"(Hebrew)" suffix once the reader's picked a
// non-default combo), the same shape state.dafRef holds, so (unlike
// playWordInline's per-paragraph wordRef) no realDafRef() normalizing is
// needed to compare them -- and reading it fresh from state here, instead
// of a value captured in each word box's own click-handler closure at
// showScanResult time, means every word tap respects whichever combo is
// CURRENTLY selected, not just whatever was selected when the photo was
// first scanned.
async function tapScannedWord(wordRef, wordIndex) {
  const scannedRef = state.scanSelectedRef;
  if (state.dafRef !== scannedRef) {
    try {
      await loadDaf(scannedRef);
    } catch (error) {
      console.error(error);
      showToast(`Could not load ${scannedRef}: ${error.message}`, 'error');
      return;
    }
  }
  // After seekToVilnaWord below, not before -- see playWordInline's own
  // comment on why (a forward redirect can swap the video mid-tap).
  await seekToVilnaWord(wordRef, wordIndex);
  applyRealVideoTitle(scannedRef);
  if (isPaused()) await togglePlay();
}

// The Vilna-page equivalent of the marking-bar's "Mark here & advance" (or
// the phrase-list editor's "Use current time") -- lets an admin correct
// alignment by clicking the actual word on the real page as the speaker
// says it, instead of stepping through a text list in order. Same
// ref/wordIndex-to-segment resolution as seekToVilnaWord (prefer the
// segment whose own w0/w1 covers this word, since one ref can span several
// phrase chunks; fall back to the first segment with a matching ref), and
// reuses setSegmentStart so this banks/autosaves exactly like every other
// correction path already does.
function markSegmentAtVilnaWord(ref, wordIndex) {
  const time = getCurrentTime();
  // A paragraph the rebbe revisits or repeats later in the shiur can
  // produce several segments sharing one ref with the same (or overlapping)
  // w0/w1 word range but wildly different start times -- confirmed in real
  // synced data: one ref in Chullin 100a has 26 such segments spanning a
  // 200+ second range. Two earlier approaches both got this wrong: a blind
  // first-array-match (state.segments is sorted by start time) always
  // resolved to whichever occurrence happens to sort earliest; preferring
  // state.editingIndex's own segment instead was worse -- any click on a
  // word whose ref happened to recur elsewhere could hijack whatever
  // segment editingIndex currently pointed at (even the daf's very first
  // phrase), overwriting its start with the current, unrelated playback
  // time and corrupting the whole chronological ordering from that point
  // on. Among every segment that actually matches this ref (and, when
  // known, this word's range), the one whose own start time sits closest to
  // right now is overwhelmingly likely to be the real occurrence -- an
  // admin marks phrases while listening along in real time, so playback
  // position is the one signal that's actually about *this* moment, not
  // wherever an unrelated index happens to be pointing.
  const exact = state.segments
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.ref === ref && s.w0 !== null && wordIndex >= s.w0 && wordIndex <= s.w1);
  const anyRef = exact.length ? exact : state.segments.map((s, i) => ({ s, i })).filter(({ s }) => s.ref === ref);
  if (!anyRef.length) return;
  anyRef.sort((a, b) => Math.abs(a.s.start - time) - Math.abs(b.s.start - time));
  const resolvedIndex = anyRef[0].i;
  setSegmentStart(resolvedIndex, time);
  state.editingIndex = Math.min(resolvedIndex + 1, state.segments.length - 1);
  updateMarkTargetUi();
  showToast(`Marked phrase ${resolvedIndex + 1} at ${formatTime(time)}.`);
}

// Groups already ref-filtered, wordIndex-sorted word boxes into one
// merged rectangle per printed LINE they cover, instead of one rectangle
// per word -- shared by the mark-target outline and the "currently
// playing" highlight below, both of which need a single clean bar per
// line rather than many overlapping (deliberately oversized, for easier
// tapping -- see .vilna-word-box's own transform) individual word boxes.
// A jump in y bigger than roughly half a line's own height means a line
// break, not just normal word-to-word spacing on the same line. How TALL
// each bar ends up is a separate question the word boxes can't answer --
// see INK_PITCH_RATIO below.
function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function splitBoxesIntoRows(boxes) {
  const rows = [];
  let current = [];
  let prevBox = null;
  for (const box of boxes) {
    if (prevBox && Math.abs(box.y - prevBox.y) > prevBox.h * 0.6) {
      rows.push(current);
      current = [];
    }
    current.push(box);
    prevBox = box;
  }
  if (current.length) rows.push(current);
  return rows;
}

// Vision's word boxes are NOT a usable measure of how tall the printed
// letters actually are. Measured directly against the rendered page
// (counting dark pixels per scanline) across two independent dapim, the
// real ink band is a rock-steady 14px of a 2068px-tall page on every
// line, while the boxes reporting it range from 19 to 32px -- 1.6x to
// 2.3x too tall, and lopsided, carrying noticeably more slack above the
// letters than below. Sizing a highlight from box.h therefore always
// overshoots into the blank space between lines (measured at 4-11px
// above the letters and 0-7px below), which is precisely what a bar
// drawn that way looks like: a fat block rather than a highlight.
//
// The page's own line pitch is the stable typographic quantity to use
// instead -- measured at exactly 25px on both sampled dapim, since the
// Vilna template sets the whole daf's body text at a single fixed size.
// Deriving the bar height from the pitch reproduces the real ink band to
// within a fraction of a pixel, uniformly on every line.
const INK_PITCH_RATIO = 0.5601;
// Vision's boxes sit slightly high over the letters, so a box's centre is
// not the ink's centre; this is the measured median correction, in
// page-height fractions.
const INK_CENTER_BIAS = 0.00078;
// Fallback for a page with too few rows to measure a pitch from: the
// measured median ink-to-box height ratio. Less exact than the pitch,
// since the individual box heights are noisy, but never wildly wrong.
const INK_BOX_RATIO = 0.53;

// Median distance between the tops of consecutive printed lines across
// the WHOLE page -- a per-page constant, so it's computed once and cached
// (in a WeakMap, to avoid mutating the fetched page map) rather than
// recomputed on every highlight repaint.
const linePitchCache = new WeakMap();
function pageLinePitch(pageMap) {
  if (!pageMap) return 0;
  const cached = linePitchCache.get(pageMap);
  if (cached !== undefined) return cached;
  const rows = splitBoxesIntoRows(
    [...(pageMap.wordBoxes || [])].sort((a, b) => (a.y - b.y) || (b.x - a.x)),
  ).filter((row) => row.length >= 3);
  const tops = rows.map((row) => Math.min(...row.map((b) => b.y))).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 0; i + 1 < tops.length; i += 1) {
    const gap = tops[i + 1] - tops[i];
    // Discards both a line accidentally split in two (too small a gap)
    // and a line the OCR missed entirely, which would otherwise read as
    // one double-height gap. Taking the median of what's left is what
    // makes this robust to either.
    if (gap > 0.004 && gap < 0.03) gaps.push(gap);
  }
  const pitch = gaps.length >= 3 ? medianOf(gaps) : 0;
  linePitchCache.set(pageMap, pitch);
  return pitch;
}

// Everything above derives the bar from the word boxes, which puts it
// within a couple of pixels of the letters but no closer -- measured
// against the real ink, the box-derived centre is off by a median of
// under 1px but strays up to 5px on individual lines, which is plainly
// visible as a bar riding high or low on its line.
//
// The daf itself is rendered by pdf.js onto a canvas we own, so the
// letters can simply be measured rather than predicted: scanning the
// Gemara column for rows of dark pixels gives each printed line's exact
// top and bottom. Snapping to that is exact by construction, and it needs
// no per-page constants at all. It is one pass over the column per raster,
// cached below, not per repaint.
function measureInkBands(canvas, wordBoxes) {
  const sortedVals = (vals) => [...vals].sort((a, b) => a - b);
  const at = (arr, p) => arr[Math.max(0, Math.min(arr.length - 1, Math.floor(arr.length * p)))];
  // Percentiles rather than min/max: a few marginal reference marks sit
  // well outside the Gemara column, and including them would widen the
  // scan across the commentary columns, whose lines are set to a
  // different rhythm entirely.
  const x0 = Math.max(0, Math.floor(at(sortedVals(wordBoxes.map((b) => b.x)), 0.05) * canvas.width));
  const x1 = Math.min(canvas.width, Math.ceil(at(sortedVals(wordBoxes.map((b) => b.x + b.w)), 0.95) * canvas.width));
  const y0 = Math.max(0, Math.floor(at(sortedVals(wordBoxes.map((b) => b.y)), 0.02) * canvas.height));
  const y1 = Math.min(canvas.height, Math.ceil(at(sortedVals(wordBoxes.map((b) => b.y + b.h)), 0.98) * canvas.height));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width < 8 || height < 8) return null;

  // Squeeze the column down to a narrow strip first, at full height. Only
  // the vertical resolution carries meaning here -- each row becomes a
  // single "how much ink is on this line" number either way -- so the
  // horizontal axis can be collapsed by the scaling blit rather than by
  // reading every pixel. getImageData is what costs: pulling the column
  // at full width measured 400ms on the largest raster this app allows
  // (MAX_CANVAS_WIDTH_PX), against ~50ms for blit-plus-strip-read. Still
  // not free, but it happens once per raster, not once per repaint.
  // Verified to give the same 57 lines on the same daf rasterised at 75,
  // 150 and 300 dpi, agreeing on every line edge to within a pixel, so
  // the squeeze costs nothing in precision.
  const SCAN_COLUMNS = 160;
  let data;
  let strip;
  try {
    strip = document.createElement('canvas');
    strip.width = Math.min(SCAN_COLUMNS, width);
    strip.height = height;
    const stripContext = strip.getContext('2d', { willReadFrequently: true });
    stripContext.drawImage(canvas, x0, y0, width, height, 0, 0, strip.width, strip.height);
    data = stripContext.getImageData(0, 0, strip.width, strip.height).data;
  } catch (error) {
    return null; // e.g. a tainted canvas -- the box-derived estimate still stands
  }

  // Total darkness per row rather than a count of dark pixels: after the
  // horizontal squeeze each sample is an average of the pixels behind it,
  // so a row of text reads as many middling-grey samples rather than a
  // few black ones.
  const inkPerRow = new Float64Array(height);
  const stripWidth = strip.width;
  for (let row = 0; row < height; row += 1) {
    let ink = 0;
    for (let i = row * stripWidth * 4, col = 0; col < stripWidth; col += 1, i += 4) {
      ink += 255 - (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
    }
    inkPerRow[row] = ink;
  }
  let peak = 0;
  for (const ink of inkPerRow) if (ink > peak) peak = ink;
  if (!peak) return null; // nothing rendered yet

  const threshold = peak * 0.15;
  const minBandPx = Math.max(3, Math.round(canvas.height * 0.002));
  const rawBands = [];
  let start = -1;
  for (let row = 0; row <= height; row += 1) {
    const inked = row < height && inkPerRow[row] >= threshold;
    if (inked && start < 0) start = row;
    else if (!inked && start >= 0) {
      if (row - start >= minBandPx) rawBands.push({ start, end: row });
      start = -1;
    }
  }
  if (!rawBands.length) return null;

  // `threshold` is one fraction of the single darkest row on the WHOLE
  // page -- fine for a typical, densely-set line, but a line with
  // noticeably less ink overall (a short line at a paragraph's end, or
  // simply fewer/thinner letters at that row) can have every one of its
  // OWN rows fall well under it, so only its darkest row or two ever
  // clears the bar. That clips the measured band down from the letters'
  // real height, reported directly as some highlighted lines still
  // rendering very thin. Every band is re-measured against its own LOCAL
  // peak (the darkest row within roughly one line's height around it)
  // instead of the page's -- a no-op for a normally-dense line (its local
  // peak already IS the page's, or close enough that the same rows still
  // clear the bar), but it recovers the rest of a light line's real ink
  // instead of clipping it to whatever the darkest line elsewhere happens
  // to allow.
  // Rounded: an even count of raw bands makes medianOf average its two
  // middle values into a non-integer, and a fractional row silently reads
  // as undefined from a typed array (never negative, so a bare `>=
  // threshold` comparison against it is always false, and the local-peak
  // scan below would find nothing without ever throwing) -- which zeroed
  // localPeak/localThreshold outright and let the walk below treat every
  // row in the window as inked, expanding the band into blank whitespace
  // instead of recovering real ink. Caught directly by this fix's own
  // test once the sampled dapim happened to produce an even band count.
  const typicalRows = Math.round(medianOf(rawBands.map((band) => band.end - band.start)));
  const bands = rawBands.map((band) => {
    const windowStart = Math.max(0, band.start - typicalRows);
    const windowEnd = Math.min(height, band.end + typicalRows);
    let localPeak = 0;
    for (let row = windowStart; row < windowEnd; row += 1) {
      if (inkPerRow[row] > localPeak) localPeak = inkPerRow[row];
    }
    const localThreshold = localPeak * 0.15;
    let refinedStart = band.start;
    while (refinedStart > windowStart && inkPerRow[refinedStart - 1] >= localThreshold) refinedStart -= 1;
    let refinedEnd = band.end;
    while (refinedEnd < windowEnd && inkPerRow[refinedEnd] >= localThreshold) refinedEnd += 1;
    return { start: refinedStart, end: refinedEnd };
  });

  return bands.map((band) => ({
    top: (y0 + band.start) / canvas.height,
    bottom: (y0 + band.end) / canvas.height,
  }));
}

// Keyed by page and raster size, so a zoom or a page turn re-measures on
// its own. A null result is never cached: the overlay can be painted
// before pdf.js has finished the first raster, and that must not lock in
// the fallback for the rest of the page's life.
let inkBandCache = { key: '', bands: null };
function vilnaInkBands(pageMap) {
  const canvas = $('vilnaPageCanvas');
  if (!canvas || canvas.hidden || !canvas.width || !pageMap?.wordBoxes?.length) return null;
  const key = `${pageMap.tractate} ${pageMap.daf}${pageMap.amud}:${canvas.width}x${canvas.height}`;
  if (inkBandCache.key === key) return inkBandCache.bands;
  const bands = measureInkBands(canvas, pageMap.wordBoxes);
  if (bands) inkBandCache = { key, bands };
  return bands;
}

function matchInkBand(bands, centre, pitch) {
  if (!bands?.length) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const band of bands) {
    const distance = Math.abs((band.top + band.bottom) / 2 - centre);
    if (distance < bestDistance) { bestDistance = distance; best = band; }
  }
  // Only accept a band that lines up with where the words say they are.
  // A miss of more than half a line means the map and the raster disagree
  // about this page, and the estimate is the safer of the two answers.
  return bestDistance <= (pitch || 0.012) * 0.5 ? best : null;
}

function groupBoxesIntoLineRects(boxes, pageMap, inkBands) {
  if (!boxes.length) return [];
  const rows = splitBoxesIntoRows(boxes);
  const pitch = pageLinePitch(pageMap);
  // Horizontal padding only, to give the rounded end caps a little room
  // so they don't clip the first and last letter. There is deliberately
  // no vertical padding: the whole point is that the bar starts and ends
  // where the letters do.
  const PAD_X = 0.004;

  return rows.map((row) => {
    const left = Math.min(...row.map((b) => b.x)) - PAD_X;
    const right = Math.max(...row.map((b) => b.x + b.w)) + PAD_X;
    const centre = medianOf(row.map((b) => b.y + b.h / 2)) + INK_CENTER_BIAS;
    const band = matchInkBand(inkBands, centre, pitch);
    if (band) {
      return { left, top: band.top, width: right - left, height: band.bottom - band.top };
    }
    const height = pitch
      ? pitch * INK_PITCH_RATIO
      : medianOf(row.map((b) => b.h)) * INK_BOX_RATIO;
    return { left, top: centre - height / 2, width: right - left, height };
  });
}

function appendLineRects(overlay, rects, className) {
  for (const rect of rects) {
    const el = document.createElement('div');
    el.className = className;
    el.style.left = `${rect.left * 100}%`;
    el.style.top = `${rect.top * 100}%`;
    el.style.width = `${rect.width * 100}%`;
    el.style.height = `${rect.height * 100}%`;
    overlay.appendChild(el);
  }
}

// Highlights exactly the word range the caption box itself is highlighting
// right now (state.segments[activeIndex].w0/w1) -- not a whole sentence,
// even when that segment is one of several consecutive slices a longer
// paragraph got split into (see caption_ocr_align.py's _split_word_ranges)
// for finer mid-phrase timing. Segment start/end timing is equally solid
// for both the OCR and voice sync engines, unlike wordTimeline, which
// voice sync only ever populates sparsely (whole matched phrases, not
// every word). Draws one merged rectangle per printed line into a
// dedicated overlay (see groupBoxesIntoLineRects) rather than toggling an
// 'active' class on each individual (deliberately oversized, for easier
// tapping) word box, which used to render a multi-word phrase as a jagged
// block of overlapping rectangles instead of one clean bar.
// The printed words to highlight for the active segment, in reading order:
// the ones in its own w0..w1 range. In live follow (live-follow.js) a phrase
// being read can run on from one paragraph into the next, which a single
// segment's range cannot say -- there, exactly the words being read.
function activeSegmentWordBoxes(segment) {
  const live = state.liveFollow?.active ? window.dafLiveFollow?.activeWordBoxes() : null;
  if (live) return live;
  // Live captions: the same, for a stream on the air (live-captions.js).
  const spans = state.liveCaptions?.spans;
  if (spans?.length > 1) {
    const order = (box) => spans.findIndex((span) => span.ref === box.ref && box.wordIndex >= span.w0 && box.wordIndex <= span.w1);
    return state.vilnaPageMap.wordBoxes
      .filter((box) => order(box) >= 0)
      .sort((a, b) => order(a) - order(b) || a.wordIndex - b.wordIndex);
  }
  const hasRange = segment.w0 !== null && segment.w1 !== null;
  return state.vilnaPageMap.wordBoxes
    .filter((box) => box.ref === segment.ref
      && (!hasRange || (box.wordIndex >= segment.w0 && box.wordIndex <= segment.w1)))
    .sort((a, b) => a.wordIndex - b.wordIndex);
}

function updateVilnaOverlay() {
  const overlay = $('vilnaActiveOverlay');
  if (!overlay) return;
  if (!state.vilnaPageMap || $('vilnaPlaceholder').hidden) {
    if (state.vilnaOverlayKey) {
      overlay.innerHTML = '';
      state.vilnaOverlayKey = '';
    }
    return;
  }
  const activeSegment = state.segments[state.activeIndex];

  // A word currently covered by the Select-text selection shows the gold
  // selection highlight instead (updateTextSelectionOverlay) -- reported
  // directly as "Select whole phrase" needing to replace the phrase's blue
  // sync highlight with the yellow selection highlight for as long as it's
  // selected, rather than the two stacking into a muddled blend.
  const selection = state.textSelection;
  const isSelected = (ref, wordIndex) => selection?.runs?.some((run) => run.ref === ref
    && wordIndex >= run.start && wordIndex <= run.end) || false;

  // The YouTube poll re-runs this every 100ms; without this check the
  // overlay was being rebuilt on every single tick even when the
  // highlighted phrase hadn't changed, restarting the CSS entrance
  // animation from opacity:0 before it ever finished fading in -- a
  // constant flicker that also read as much dimmer than the steady color
  // it's supposed to settle into. Keyed on the segment's own ref/w0/w1
  // rather than raw activeIndex, so two different indices that happen to
  // cover the identical word range don't count as a change worth
  // re-rendering for. Also keyed on the selection's own full run signature
  // (not just whether it touches this ref at all) -- a drag that grows an
  // EXISTING selection across the same ref, word by word, has to force a
  // fresh redraw at every step so the box filter below keeps excluding
  // exactly the newly-covered words; a coarser "still overlapping" signal
  // would keep matching the previous key and leave the blue rect stuck
  // showing the words the selection had already grown past.
  const selectionSignature = selection?.runs?.map((run) => `${run.ref}:${run.start}-${run.end}`).join(',') || '';
  const pageDaf = loadedVilnaDafKey();
  const dedupKey = activeSegment
    ? `${pageDaf}:${activeSegment.ref}:${activeSegment.w0}:${activeSegment.w1}:${activeSegment.estimated ? 1 : 0}:${selectionSignature}`
    : '';
  if (dedupKey === state.vilnaOverlayKey) return;
  state.vilnaOverlayKey = dedupKey;

  overlay.innerHTML = '';
  if (!activeSegment) return;
  // A lead-in review (Bekhorot 31a spends its first minutes on 30b) must
  // not paint a moving bar on a different daf's page map. The page image
  // follows the segment; this only refuses a highlight whose boxes belong
  // to another amud than the map currently loaded.
  const segmentDaf = segmentDafKey(activeSegment.ref);
  if (pageDaf && segmentDaf && pageDaf !== segmentDaf) return;
  const boxes = activeSegmentWordBoxes(activeSegment)
    .filter((box) => !isSelected(box.ref, box.wordIndex));
  const rectClass = activeSegment.estimated ? 'vilna-active-rect estimated' : 'vilna-active-rect';
  appendLineRects(overlay, groupBoxesIntoLineRects(boxes, state.vilnaPageMap, vilnaInkBands(state.vilnaPageMap)), rectClass);
}

// While vilnaMarkMode is on, outlines the word(s) belonging to the phrase
// that's about to be marked (state.editingIndex) -- a distinct highlight
// from updateVilnaOverlay's "currently playing" one above, the same
// distinction the phrase-list editor draws between .active and
// .mark-target-row. Called whenever editingIndex changes (updateMarkTargetUi)
// or mark mode itself is toggled, not on every playback tick, so it doesn't
// need updateVilnaOverlay's dedup-key guard.
function updateVilnaMarkTarget() {
  const overlay = $('vilnaMarkTargetOverlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  // No target box at all is a clearer state than a wrong one when the
  // segment being corrected has no known word-level boundaries yet (w0/w1
  // null -- the normal starting state before any mark-mode correction has
  // been made for it, not a rare edge case) -- the phrase itself is still
  // visible via mark-target-segment/mark-target-row in the text panel and
  // editor table.
  const target = state.vilnaMarkMode ? state.segments[state.editingIndex] : null;
  const hasRange = target && target.w0 !== null && target.w1 !== null;
  if (!target || !hasRange) return;
  const boxes = (state.vilnaPageMap?.wordBoxes || [])
    .filter((box) => box.ref === target.ref && box.wordIndex >= target.w0 && box.wordIndex <= target.w1)
    .sort((a, b) => a.wordIndex - b.wordIndex);
  appendLineRects(overlay, groupBoxesIntoLineRects(boxes, state.vilnaPageMap, vilnaInkBands(state.vilnaPageMap)), 'vilna-mark-target-rect');
}

// Column-boundary fractions of the rendered (CropBox-consistent) page canvas,
// measured directly against real rendered pages -- see the "strip"/"full"
// crops below. Right-to-left the page is: Ein Mishpat (outer margin) | Rashi
// or its substitute | Gemara | Tosafot or its substitute | Mesorat HaShas and
// stacked marginalia (outer margin, sharing the Tosafot-side column width).
const GEMARA_X0_FRAC = 0.15;
const GEMARA_X1_FRAC = 0.855;
// Wider than the pure-Gemara band so "full page" mode also keeps Rashi and
// Tosafot in frame, while still cropping out the two outer margin columns.
const COMMENTARY_X0_FRAC = 0.05;
const COMMENTARY_X1_FRAC = 0.855;
// When nothing in wordTimeline covers the current instant, the rabbi isn't
// reading Gemara text that has a page position -- "dim" idle mode fades the
// overlay down to this floor instead of hiding it outright.
const IDLE_OPACITY_FLOOR = 0.1;
// videoOverlayZoom multiplies into the mode's base crop width -- 1 is the
// mode's default framing, >1 shows less of the page (more magnified), <1
// shows more. Clamped so the crop never needs to exceed the source image.
// Narrowest crop of a phone's band of current lines, as a fraction of the
// page's width (see updateVideoOverlay).
const PHONE_OVERLAY_MIN_SPAN = 0.34;
function phoneVideoOverlay() {
  return window.matchMedia('(max-width: 760px), (pointer: coarse)').matches;
}
const OVERLAY_ZOOM_MIN = 0.6;
const OVERLAY_ZOOM_MAX = 3.5;
// The main page canvas (vilnaPageCanvas) is sized for the reading column it
// sits in -- fine on its own, but the overlay then crops a narrower band out
// of it and blows that crop up further (up to OVERLAY_ZOOM_MAX), so the same
// bitmap that looks crisp in the reader turns visibly soft once magnified
// this way. renderVilnaOverlaySource below rasterizes a second, dedicated
// copy of the same PDF page at a resolution chosen for that magnification,
// so the overlay is downsampling a denser source instead of upsampling a
// fixed one. Capped higher than the main page's MAX_CANVAS_WIDTH_PX since
// it's optional/background work, not something every daf-card render pays
// for.
const OVERLAY_SOURCE_MAX_WIDTH_PX = 3600;

function overlaySourceRenderScale(baseViewportWidth, wrapWidthPx) {
  const dpr = window.devicePixelRatio || 1;
  const bandFrac = COMMENTARY_X1_FRAC - COMMENTARY_X0_FRAC; // the widest crop band either mode uses
  const neededWidthPx = (wrapWidthPx * dpr * OVERLAY_ZOOM_MAX) / bandFrac;
  const scale = neededWidthPx / baseViewportWidth;
  const maxScale = OVERLAY_SOURCE_MAX_WIDTH_PX / baseViewportWidth;
  return Math.min(scale, maxScale);
}

// Kicks off (at most one at a time) a background re-rasterization of the
// current Vilna page sized for the video overlay's own display size, then
// swaps it in for later draws once ready. Never awaited by updateVideoOverlay
// itself -- that runs on every playback tick and a pdf.js render pass is far
// too slow to do inline there, so each tick just draws with whatever source
// is already cached (the plain page canvas until this resolves, the sharper
// one after) rather than blocking on it.
function maybeRefreshVilnaOverlaySource(wrap) {
  const page = state.vilnaPdfPage;
  if (!page || !state.vilnaPageKey) return;
  // Rounded to the nearest 20px so ordinary layout jitter (e.g. a scrollbar
  // appearing) doesn't constantly invalidate and re-render this.
  const wrapWidth = Math.round((wrap.clientWidth || 0) / 20) * 20;
  if (!wrapWidth) return;
  const key = `${state.vilnaPageKey}|${wrapWidth}`;
  if (state.vilnaOverlaySourceKey === key || state.vilnaOverlaySourceRenderingKey === key) return;
  state.vilnaOverlaySourceRenderingKey = key;
  renderVilnaOverlaySource(page, key, wrapWidth).finally(() => {
    if (state.vilnaOverlaySourceRenderingKey === key) state.vilnaOverlaySourceRenderingKey = null;
  });
}

async function renderVilnaOverlaySource(page, key, wrapWidth) {
  try {
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = overlaySourceRenderScale(baseViewport.width, wrapWidth);
    const viewport = page.getViewport({ scale });
    const canvas = state.vilnaOverlaySourceCanvas || document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    state.vilnaOverlaySourceCanvas = canvas;
    state.vilnaOverlaySourceKey = key;
    // Repaint immediately with the now-sharper source rather than waiting for
    // the next playback tick to happen to fire.
    if (state.videoOverlayEnabled) updateVideoOverlay(getCurrentTime());
  } catch {
    // Quality-only background enhancement -- leave the existing fallback
    // (the shared page canvas) in place rather than surfacing an error.
  }
}

// Draws a cropped/zoomed slice of a Vilna page rasterization as a
// semi-transparent layer over the video itself, panning to keep the
// currently-spoken line in view. Prefers the dedicated, higher-resolution
// source above once it's ready (see renderVilnaOverlaySource); falls back to
// the shared page canvas (the same bitmap the regular reader shows) until
// then, or if the daf has since moved on and that source is now stale.
function updateVideoOverlay(time) {
  const wrap = $('videoVilnaOverlay');
  if (!wrap) return;
  if (!state.videoOverlayEnabled || !state.vilnaPageMap) {
    wrap.hidden = true;
    return;
  }
  const mainCanvas = $('vilnaPageCanvas');
  if (!mainCanvas || mainCanvas.hidden || !mainCanvas.width) {
    wrap.hidden = true;
    return;
  }

  const activeSegment = state.segments[state.activeIndex];
  const activeBoxes = activeSegment ? activeSegmentWordBoxes(activeSegment) : [];
  const isIdle = activeBoxes.length === 0;
  if (isIdle && state.videoOverlayIdleMode === 'hide') {
    wrap.hidden = true;
    return;
  }

  wrap.hidden = false;
  wrap.classList.toggle('mode-strip', state.videoOverlayMode === 'strip');
  const effectiveOpacity = isIdle
    ? Math.min(state.videoOverlayOpacity, IDLE_OPACITY_FLOOR)
    : state.videoOverlayOpacity;
  const fadeBackgroundOnly = state.videoOverlayOpacityTarget === 'background';
  // In background-only mode the fade is baked into the pixel alpha below, so
  // the wrapping element itself always stays fully opaque.
  wrap.style.opacity = fadeBackgroundOnly ? '1' : String(effectiveOpacity);

  const canvas = $('videoVilnaCanvas');
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = wrap.clientWidth || 1;
  const cssHeight = wrap.clientHeight || 1;
  const wantW = Math.round(cssWidth * dpr);
  const wantH = Math.round(cssHeight * dpr);
  if (canvas.width !== wantW || canvas.height !== wantH) {
    canvas.width = wantW;
    canvas.height = wantH;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  maybeRefreshVilnaOverlaySource(wrap);
  const overlaySourceReady = state.vilnaOverlaySourceCanvas
    && state.vilnaOverlaySourceKey.startsWith(`${state.vilnaPageKey}|`);
  const source = overlaySourceReady ? state.vilnaOverlaySourceCanvas : mainCanvas;

  const activeY = activeBoxes.length
    ? activeBoxes.reduce((sum, b) => sum + b.y + b.h / 2, 0) / activeBoxes.length
    : 0.15;

  const pageW = source.width;
  const pageH = source.height;
  let x0 = state.videoOverlayMode === 'strip' ? GEMARA_X0_FRAC : COMMENTARY_X0_FRAC;
  let x1 = state.videoOverlayMode === 'strip' ? GEMARA_X1_FRAC : COMMENTARY_X1_FRAC;
  // A phone's band of current lines crops to the words being read (about a
  // third of the page wide, around the phrase), so they are large enough to
  // read rather than the whole width of the page in tiny type.
  if (state.videoOverlayMode === 'strip' && activeBoxes.length && phoneVideoOverlay()) {
    const left = Math.min(...activeBoxes.map((b) => b.x));
    const right = Math.max(...activeBoxes.map((b) => b.x + b.w));
    const span = Math.min(1, Math.max(right - left + 0.04, PHONE_OVERLAY_MIN_SPAN));
    x0 = Math.max(0, Math.min(1 - span, (left + right) / 2 - span / 2));
    x1 = x0 + span;
  }
  const zoom = Math.max(OVERLAY_ZOOM_MIN, Math.min(OVERLAY_ZOOM_MAX, state.videoOverlayZoom || 1));
  // Pan is a user-chosen nudge on top of the mode's default centering (X) or
  // the auto-follow-the-active-word centering (Y) -- it isn't clamped itself,
  // only the resulting crop rectangle is, so it stays meaningful across zoom
  // levels and doesn't need resetting when the active line moves.
  const sw = Math.min(pageW, ((x1 - x0) / zoom) * pageW);
  const centerX = ((x0 + x1) / 2 + state.videoOverlayPanX) * pageW;
  const sx = Math.max(0, Math.min(Math.max(0, pageW - sw), centerX - sw / 2));

  const scale = canvas.width / sw;
  const visibleSourceH = canvas.height / scale;
  const centerY = (activeY + state.videoOverlayPanY) * pageH;
  const sourceY = Math.max(0, Math.min(Math.max(0, pageH - visibleSourceH), centerY - visibleSourceH / 2));
  ctx.drawImage(source, sx, sourceY, sw, visibleSourceH, 0, 0, canvas.width, canvas.height);
  // Saved so a click on the canvas can be translated back into page-fraction
  // coordinates and matched against a word box (see the click handler below).
  state.videoOverlayTransform = { sx, sourceY, scale, pageW, pageH };

  if (fadeBackgroundOnly) applyBackgroundOnlyFade(ctx, canvas, effectiveOpacity);

  // Same merged-per-line-bar, blue (#8ecdf5) highlight the main daf page's
  // .vilna-active-rect uses (see updateVilnaOverlay/groupBoxesIntoLineRects),
  // not this canvas's own older per-word-box style: reported directly, this
  // in-video overlay was still drawing one oversized, padded (padX=15%/
  // padY=35% of the box) rect per WORD, in the old solid yellow -- exactly
  // the "jagged block of overlapping rectangles instead of one clean bar"
  // the main page's own overlay was already rebuilt to fix (see that
  // function's comment). vilnaInkBands reads $('vilnaPageCanvas')'s own
  // raster for precise per-line height and returns null if that canvas
  // isn't currently visible (e.g. a mobile reader using only the video
  // overlay, with the side-by-side Vilna page scrolled out of view) --
  // groupBoxesIntoLineRects already degrades gracefully to an estimated
  // height in that case, same as it does for the main page.
  ctx.save();
  ctx.fillStyle = '#8ecdf5';
  ctx.globalCompositeOperation = 'multiply';
  const lineRects = groupBoxesIntoLineRects(activeBoxes, state.vilnaPageMap, vilnaInkBands(state.vilnaPageMap));
  for (const rect of lineRects) {
    const rx = (rect.left * pageW - sx) * scale;
    const ry = (rect.top * pageH - sourceY) * scale;
    const rw = rect.width * pageW * scale;
    const rh = rect.height * pageH * scale;
    ctx.beginPath();
    ctx.roundRect(rx, ry, rw, rh, Math.min(rw, rh) / 2);
    ctx.fill();
  }
  ctx.restore();
}

// Fades only the light page background toward transparent while keeping dark
// text at full opacity, by converting each pixel's luminance into an alpha:
// white (luminance 1) gets `opacity`, black (luminance 0) stays fully opaque.
function applyBackgroundOnlyFade(ctx, canvas, opacity) {
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const luminance = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
    data[i + 3] = Math.round((opacity + (1 - opacity) * (1 - luminance)) * 255);
  }
  ctx.putImageData(imageData, 0, 0);
}

// The video overlay draws with plain canvas 2D calls (drawImage/fillRect),
// not one DOM element per word like the side-by-side Vilna page view -- the
// crop/zoom/pan changes every tick, so a click is translated back into
// page-fraction coordinates using the transform saved by the last draw,
// then matched against a word box the same way seekToVilnaWord does.
function handleVideoOverlayClick(event) {
  // A drag (pan) or pinch (zoom) still fires a native click on pointerup;
  // swallow it so repositioning the overlay doesn't also seek the video.
  if (overlayDragMoved) {
    overlayDragMoved = false;
    return;
  }
  const t = state.videoOverlayTransform;
  if (!t || !state.vilnaPageMap) return;
  const canvas = $('videoVilnaCanvas');
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const canvasX = (event.clientX - rect.left) * (canvas.width / rect.width);
  const canvasY = (event.clientY - rect.top) * (canvas.height / rect.height);
  const pageX = canvasX / t.scale + t.sx;
  const pageY = canvasY / t.scale + t.sourceY;
  const xFrac = pageX / t.pageW;
  const yFrac = pageY / t.pageH;
  const box = state.vilnaPageMap.wordBoxes.find(
    (b) => xFrac >= b.x && xFrac <= b.x + b.w && yFrac >= b.y && yFrac <= b.y + b.h
  );
  if (box) {
    hapticTap();
    seekToVilnaWord(box.ref, box.wordIndex);
  }
}

// Drag-to-pan and pinch-to-zoom on the video overlay, so a user can choose
// how much of the page is magnified and which part of it sits over which
// part of the video, independent of the mode's default framing. Tracked with
// Pointer Events (not separate mouse/touch listeners) so one finger drags and
// two fingers pinch through the same pointer map -- a second pointerId
// arriving mid-drag just promotes it to a pinch.
const overlayPointers = new Map();
let overlayDragMoved = false;
let overlayDragStart = null; // { x, y, panX, panY }
let overlayPinchStart = null; // { dist, midX, midY, zoom, panX, panY }

function overlayPointToCanvasPx(clientX, clientY) {
  const canvas = $('videoVilnaCanvas');
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    x: (clientX - rect.left) * (canvas.width / rect.width),
    y: (clientY - rect.top) * (canvas.height / rect.height)
  };
}

function pointerMidpoint() {
  const pts = [...overlayPointers.values()];
  return { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
}

function pointerDistance() {
  const pts = [...overlayPointers.values()];
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

function syncOverlayZoomSlider() {
  const value = String(Math.round(state.videoOverlayZoom * 100));
  for (const id of ['overlayZoomSlider', 'overlayZoomSliderInVideo']) {
    const slider = $(id);
    if (slider) slider.value = value;
  }
}

function handleOverlayPointerDown(event) {
  const canvas = $('videoVilnaCanvas');
  canvas.setPointerCapture(event.pointerId);
  const pt = overlayPointToCanvasPx(event.clientX, event.clientY);
  if (!pt) return;
  overlayPointers.set(event.pointerId, pt);
  if (overlayPointers.size === 1) {
    overlayDragMoved = false;
    overlayDragStart = { x: pt.x, y: pt.y, panX: state.videoOverlayPanX, panY: state.videoOverlayPanY };
    overlayPinchStart = null;
  } else if (overlayPointers.size === 2) {
    overlayDragMoved = true; // a pinch is never a click, on either finger
    const mid = pointerMidpoint();
    overlayPinchStart = {
      dist: pointerDistance(),
      midX: mid.x,
      midY: mid.y,
      zoom: state.videoOverlayZoom,
      panX: state.videoOverlayPanX,
      panY: state.videoOverlayPanY
    };
  }
}

function handleOverlayPointerMove(event) {
  if (!overlayPointers.has(event.pointerId)) return;
  const pt = overlayPointToCanvasPx(event.clientX, event.clientY);
  if (!pt) return;
  overlayPointers.set(event.pointerId, pt);
  const t = state.videoOverlayTransform;
  if (!t) return;

  if (overlayPointers.size >= 2 && overlayPinchStart) {
    const dist = pointerDistance();
    const ratio = dist / (overlayPinchStart.dist || dist || 1);
    state.videoOverlayZoom = Math.max(OVERLAY_ZOOM_MIN, Math.min(OVERLAY_ZOOM_MAX, overlayPinchStart.zoom * ratio));
    const mid = pointerMidpoint();
    state.videoOverlayPanX = overlayPinchStart.panX - (mid.x - overlayPinchStart.midX) / t.scale / t.pageW;
    state.videoOverlayPanY = overlayPinchStart.panY - (mid.y - overlayPinchStart.midY) / t.scale / t.pageH;
    syncOverlayZoomSlider();
    updateVideoOverlay(getCurrentTime());
  } else if (overlayDragStart) {
    const dx = pt.x - overlayDragStart.x;
    const dy = pt.y - overlayDragStart.y;
    if (Math.hypot(dx, dy) > 6) overlayDragMoved = true;
    state.videoOverlayPanX = overlayDragStart.panX - dx / t.scale / t.pageW;
    state.videoOverlayPanY = overlayDragStart.panY - dy / t.scale / t.pageH;
    updateVideoOverlay(getCurrentTime());
  }
}

function handleOverlayPointerUp(event) {
  overlayPointers.delete(event.pointerId);
  if (overlayPointers.size < 2) overlayPinchStart = null;
  if (overlayPointers.size === 1) {
    // One finger remains after a pinch or after the primary drag pointer
    // lifted -- re-baseline so the remaining finger doesn't jump the pan.
    const [[, pt]] = overlayPointers;
    overlayDragStart = { x: pt.x, y: pt.y, panX: state.videoOverlayPanX, panY: state.videoOverlayPanY };
  } else if (overlayPointers.size === 0) {
    overlayDragStart = null;
  }
}

function handleOverlayWheel(event) {
  event.preventDefault();
  const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
  state.videoOverlayZoom = Math.max(OVERLAY_ZOOM_MIN, Math.min(OVERLAY_ZOOM_MAX, state.videoOverlayZoom * factor));
  syncOverlayZoomSlider();
  updateVideoOverlay(getCurrentTime());
}

// --- Reading Mode: video on the printed daf -------------------------------
// This is deliberately the inverse of the canvas-based "daf on video"
// overlay above. The existing #videoFrame permanently lives inside this
// wrapper; Reading Mode only changes the wrapper's layout. Never detaching or
// reparenting the YouTube iframe is what keeps playback, buffering, captions,
// quality selection, and the synchronization clock completely continuous.
const READING_VIDEO_PREFS_KEY = 'dafsync-reading-video-v1';
const READING_VIDEO_MIN_WIDTH = 190;
const READING_VIDEO_MAX_WIDTH = 560;
let readingVideoDrag = null;
let readingVideoResize = null;
const readingVideoPinchPointers = new Map();
let readingVideoPinch = null;
let readingVideoTap = null;
let readingVideoNativeGesture = null;
let readingVideoGestureSaveTimer = null;
let readingFollowTimer = null;
let readingFollowScrollUntil = 0;
let readingPageLayoutTimer = null;
let readingModeTipTimer = null;

function clampReadingValue(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function loadReadingVideoPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(READING_VIDEO_PREFS_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    if (Number.isFinite(saved.width)) state.readingVideoWidth = saved.width;
    if (Number.isFinite(saved.x)) state.readingVideoX = clampReadingValue(saved.x, 0, 1);
    if (Number.isFinite(saved.y)) state.readingVideoY = clampReadingValue(saved.y, 0, 1);
    if (typeof saved.follow === 'boolean') state.readingVideoFollow = saved.follow;
  } catch {
    // A malformed preference should never keep the player from opening.
  }
}

function saveReadingVideoPreferences() {
  try {
    localStorage.setItem(READING_VIDEO_PREFS_KEY, JSON.stringify({
      width: state.readingVideoWidth,
      x: state.readingVideoX,
      y: state.readingVideoY,
      follow: state.readingVideoFollow,
    }));
  } catch {
    // Private browsing/storage denial is harmless; the live controls work.
  }
}

// Drag/resize clamping used to keep the mini-player within #dafScroll's own
// visible viewport -- a real report asked for it to be movable across the
// WHOLE reading surface instead, not boxed into just the scrollable text
// column. Clamped to the containing .watch-layout's own rect now (the full
// reading-mode surface: in reading mode .daf-card alone drives its height,
// close to the full viewport height, and its width spans up to 1320px --
// still not literally the whole browser window, since it's absolutely
// positioned within .watch-layout rather than viewport-fixed, but a real
// expansion from the old scroll-column-only box). scrollRect/containerRect
// are still returned and still computed off #dafScroll/the container
// exactly as before -- positionReadingVideoBelowActiveWords's own "stay
// near the highlighted words" placement reads scrollRect directly and
// still needs the real scrollable text area, not this widened clamp.
function readingVideoBounds() {
  const float = $('readingVideoFloat');
  const scroll = $('dafScroll');
  const container = float?.offsetParent || document.querySelector('.watch-layout');
  if (!float || !scroll || !container) return null;
  const containerRect = container.getBoundingClientRect();
  const scrollRect = scroll.getBoundingClientRect();
  if (!scrollRect.width || !scrollRect.height) return null;
  const inset = 10;
  return {
    left: inset,
    top: inset,
    right: containerRect.width - inset,
    bottom: containerRect.height - inset,
    width: Math.max(0, containerRect.width - inset * 2),
    height: Math.max(0, containerRect.height - inset * 2),
    containerRect,
    scrollRect,
  };
}

function readingVideoPosition() {
  const float = $('readingVideoFloat');
  const container = float?.offsetParent || document.querySelector('.watch-layout');
  if (!float || !container) return { left: 0, top: 0 };
  const floatRect = float.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return { left: floatRect.left - containerRect.left, top: floatRect.top - containerRect.top };
}

function placeReadingVideo(left, top) {
  const float = $('readingVideoFloat');
  const bounds = readingVideoBounds();
  if (!float || !bounds) return;
  const width = float.offsetWidth;
  const height = float.offsetHeight;
  const maxLeft = Math.max(bounds.left, bounds.right - width);
  const maxTop = Math.max(bounds.top, bounds.bottom - height);
  float.style.left = `${clampReadingValue(left, bounds.left, maxLeft)}px`;
  float.style.top = `${clampReadingValue(top, bounds.top, maxTop)}px`;
}

function captureReadingVideoPosition() {
  const float = $('readingVideoFloat');
  const bounds = readingVideoBounds();
  if (!float || !bounds) return;
  const { left, top } = readingVideoPosition();
  const rangeX = Math.max(1, bounds.width - float.offsetWidth);
  const rangeY = Math.max(1, bounds.height - float.offsetHeight);
  state.readingVideoX = clampReadingValue((left - bounds.left) / rangeX, 0, 1);
  state.readingVideoY = clampReadingValue((top - bounds.top) / rangeY, 0, 1);
  saveReadingVideoPreferences();
}

function maxReadingVideoWidth() {
  const bounds = readingVideoBounds();
  if (!bounds) return READING_VIDEO_MAX_WIDTH;
  const maxByHeight = Math.max(0, bounds.height * (16 / 9));
  return Math.max(1, Math.min(READING_VIDEO_MAX_WIDTH, bounds.width, maxByHeight));
}

function setReadingVideoWidth(width, { persist = true, reposition = true } = {}) {
  const float = $('readingVideoFloat');
  if (!float) return null;
  const maxWidth = maxReadingVideoWidth();
  const minWidth = Math.min(READING_VIDEO_MIN_WIDTH, maxWidth);
  const nextWidth = Math.round(clampReadingValue(Number(width) || minWidth, minWidth, maxWidth));
  state.readingVideoWidth = nextWidth;
  float.style.width = `${nextWidth}px`;
  if (reposition) {
    requestAnimationFrame(() => {
      const pos = readingVideoPosition();
      placeReadingVideo(pos.left, pos.top);
      if (state.readingVideoFollow && !readingVideoDrag && !readingVideoResize && !readingVideoPinch && !readingVideoNativeGesture) scheduleReadingVideoFollow(true, 0);
    });
  }
  if (persist) saveReadingVideoPreferences();
  return nextWidth;
}

function restoreReadingVideoPlacement() {
  const float = $('readingVideoFloat');
  const bounds = readingVideoBounds();
  if (!float || !bounds) return;
  const defaultWidth = window.innerWidth <= 760 ? 260 : 360;
  setReadingVideoWidth(state.readingVideoWidth || defaultWidth, { persist: false });
  requestAnimationFrame(() => {
    const latestBounds = readingVideoBounds();
    if (!latestBounds) return;
    const rangeX = Math.max(0, latestBounds.width - float.offsetWidth);
    const rangeY = Math.max(0, latestBounds.height - float.offsetHeight);
    const x = state.readingVideoX == null ? 0.04 : state.readingVideoX;
    const y = state.readingVideoY == null ? 0.82 : state.readingVideoY;
    placeReadingVideo(latestBounds.left + rangeX * x, latestBounds.top + rangeY * y);
    if (state.readingVideoFollow) scheduleReadingVideoFollow(true, 0);
  });
}

function updateReadingVideoFollowUi() {
  const button = $('readingVideoFollowButton');
  const label = $('readingVideoFollowLabel');
  if (button) {
    button.classList.toggle('active', state.readingVideoFollow);
    button.setAttribute('aria-pressed', String(state.readingVideoFollow));
    button.title = state.readingVideoFollow
      ? 'Following the highlighted words — click to keep the video in place'
      : 'Keep the video near the highlighted words';
  }
  if (label) label.textContent = state.readingVideoFollow ? 'Following' : 'Follow daf';
}

function setReadingVideoFollow(enabled, { announce = false, persist = true } = {}) {
  state.readingVideoFollow = Boolean(enabled);
  updateReadingVideoFollowUi();
  if (!state.readingVideoFollow) clearTimeout(readingFollowTimer);
  else if (state.readingModeEnabled) scheduleReadingVideoFollow(true, 0);
  if (persist) saveReadingVideoPreferences();
  if (announce) {
    showToast(state.readingVideoFollow
      ? 'The mini-player will follow the highlighted words.'
      : 'Follow paused. The mini-player will stay where you put it.');
  }
}

// updateVilnaOverlay (called just before this on every playback tick, via
// updateActiveWords) already renders exactly the currently-active phrase's
// own line-rects into #vilnaActiveOverlay -- reading them straight from
// there is simpler and more precise than the word-box lookup this used to
// do (a per-word element map that no longer exists; renderVilnaWordBoxes
// builds per-PHRASE regions now, see its own comment), and can never drift
// out of sync with what updateVilnaOverlay just drew.
function activeVilnaWordElements() {
  const overlay = $('vilnaActiveOverlay');
  return overlay ? Array.from(overlay.children) : [];
}

function unionRects(rects) {
  if (!rects.length) return null;
  return {
    left: Math.min(...rects.map((rect) => rect.left)),
    top: Math.min(...rects.map((rect) => rect.top)),
    right: Math.max(...rects.map((rect) => rect.right)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
}

// Page OCR occasionally assigns one or two words from a paragraph to a
// distant marginal note. Using the full min/max rectangle for follow mode
// would then make a normal highlighted phrase appear hundreds of pixels tall
// and send the player toward that outlier. Anchor to the representative
// lower-middle line cluster instead: low enough to sit beneath a multi-line
// phrase, while still following where most of its highlighted words actually
// are.
function activeVilnaReadingAnchor() {
  const rects = activeVilnaWordElements()
    .map((el) => el.getBoundingClientRect())
    .filter((rect) => rect.width && rect.height);
  if (!rects.length) return null;
  const byCenter = [...rects].sort((a, b) => (a.top + a.bottom) - (b.top + b.bottom));
  const anchorIndex = Math.floor((byCenter.length - 1) * 0.65);
  const anchorCenter = (byCenter[anchorIndex].top + byCenter[anchorIndex].bottom) / 2;
  const heights = rects.map((rect) => rect.height).sort((a, b) => a - b);
  const medianHeight = heights[Math.floor(heights.length / 2)] || 8;
  const tolerance = Math.max(18, medianHeight * 2.5);
  const cluster = rects.filter((rect) => Math.abs((rect.top + rect.bottom) / 2 - anchorCenter) <= tolerance);
  return unionRects(cluster.length ? cluster : rects);
}

function positionReadingVideoBelowActiveWords(force = false) {
  if (!state.readingModeEnabled || !state.readingVideoFollow || readingVideoDrag || readingVideoResize || readingVideoPinch || readingVideoNativeGesture) return;
  const float = $('readingVideoFloat');
  const bounds = readingVideoBounds();
  const anchor = activeVilnaReadingAnchor();
  if (!float || !bounds || !anchor) return;

  const floatRect = float.getBoundingClientRect();
  const gap = 12;
  const currentGap = floatRect.top - anchor.bottom;
  const comfortablyFollowing = currentGap >= gap - 2
    && currentGap <= 68
    && floatRect.bottom <= bounds.scrollRect.bottom - 8
    && anchor.top >= bounds.scrollRect.top + 8;
  if (comfortablyFollowing && !force) return;

  // A calm follow: only scroll once the highlighted words and the video no
  // longer fit together. Put the words in the upper fifth, leaving a stable
  // reading area plus enough room for the mini-player immediately beneath.
  const needsScroll = anchor.top < bounds.scrollRect.top + 18
    || anchor.bottom > bounds.scrollRect.bottom - 18
    || anchor.bottom + gap + floatRect.height > bounds.scrollRect.bottom - 8;
  if (needsScroll && Date.now() >= readingFollowScrollUntil) {
    const targetAnchorTop = bounds.scrollRect.top + Math.min(120, Math.max(34, bounds.scrollRect.height * 0.18));
    const delta = anchor.top - targetAnchorTop;
    if (Math.abs(delta) > 2) {
      readingFollowScrollUntil = Date.now() + (force ? 80 : 340);
      $('dafScroll').scrollBy({ top: delta, behavior: force ? 'auto' : 'smooth' });
      clearTimeout(readingFollowTimer);
      readingFollowTimer = setTimeout(() => positionReadingVideoBelowActiveWords(true), force ? 30 : 360);
      return;
    }
  }

  const freshBounds = readingVideoBounds();
  const freshAnchor = activeVilnaReadingAnchor();
  if (!freshBounds || !freshAnchor) return;
  const current = readingVideoPosition();
  let targetScreenTop = freshAnchor.bottom + gap;
  if (targetScreenTop + float.offsetHeight > freshBounds.scrollRect.bottom - 8) {
    targetScreenTop = freshAnchor.top - float.offsetHeight - gap;
  }
  placeReadingVideo(current.left, targetScreenTop - freshBounds.containerRect.top);
}

function scheduleReadingVideoFollow(force = false, delay = 70) {
  if (!state.readingModeEnabled || !state.readingVideoFollow) return;
  if (!force) {
    const cooldownRemaining = AUTO_SCROLL_RESUME_MS - (Date.now() - state.lastManualScrollAt);
    if (cooldownRemaining > 0) {
      clearTimeout(readingFollowTimer);
      readingFollowTimer = setTimeout(() => scheduleReadingVideoFollow(false, 0), cooldownRemaining + 30);
      return;
    }
    if (Date.now() < readingFollowScrollUntil) return;
  }
  clearTimeout(readingFollowTimer);
  readingFollowTimer = setTimeout(() => positionReadingVideoBelowActiveWords(force), delay);
}

// Expanding the daf from a narrow side column to Reading Mode's full-width
// surface changes the ideal PDF raster size. Reuse the already-loaded vector
// PDF page, update its CSS footprint immediately, and let the existing crisp
// zoom renderer repaint it at the new resolution in the background.
function scheduleVilnaPageLayoutRefresh(delay = 80) {
  clearTimeout(readingPageLayoutTimer);
  readingPageLayoutTimer = setTimeout(() => {
    const wrap = $('vilnaPageWrap');
    const canvas = $('vilnaPageCanvas');
    if (!wrap || !canvas || canvas.hidden) {
      renderVilnaPage();
      return;
    }
    const width = Math.round(wrap.clientWidth || 0);
    if (!width) return;
    state.vilnaPdfContainerWidth = width;
    canvas.style.width = `${width}px`;
    canvas.style.removeProperty('height');
    rerenderVilnaPageForZoom().finally(() => {
      applyVilnaPageZoom();
      if (state.readingModeEnabled) scheduleReadingVideoFollow(true, 0);
    });
  }, delay);
}

function applyVideoOverlayEnabled(enabled) {
  state.videoOverlayEnabled = Boolean(enabled);
  for (const id of ['overlayToggle', 'overlayToggleInVideo']) {
    const toggle = $(id);
    if (toggle) toggle.checked = state.videoOverlayEnabled;
  }
  $('videoFrame')?.classList.toggle('overlay-on', state.videoOverlayEnabled);
  if ($('overlaySettings')) $('overlaySettings').open = state.videoOverlayEnabled;
  updateVideoOverlay(getCurrentTime());
}

function updateReadingModeUi() {
  const button = $('readingModeButton');
  const label = $('readingModeButtonLabel');
  const fullscreenButton = $('vilnaFullscreenButton');
  if (button) {
    button.classList.toggle('active', state.readingModeEnabled);
    button.setAttribute('aria-pressed', String(state.readingModeEnabled));
    button.title = state.readingModeEnabled ? 'Return to split view' : 'Place the shiur video over the printed daf';
  }
  if (label) label.textContent = state.readingModeEnabled ? 'Exit mode' : 'Video on daf';
  if (fullscreenButton) {
    const title = state.readingModeEnabled ? 'Fullscreen daf and video' : 'Fullscreen daf';
    fullscreenButton.title = title;
    fullscreenButton.setAttribute('aria-label', title);
  }
}

function showReadingModeTip() {
  const tip = $('readingModeTip');
  if (!tip) return;
  clearTimeout(readingModeTipTimer);
  tip.classList.add('show');
  readingModeTipTimer = setTimeout(() => tip.classList.remove('show'), 5200);
}

function setReadingMode(enabled) {
  const float = $('readingVideoFloat');
  if (!float) return;
  const nextEnabled = Boolean(enabled);
  if (nextEnabled === state.readingModeEnabled) return;

  if (nextEnabled) {
    // Reading Mode is a Vilna-page experience even when reached after the
    // dedicated camera route or an admin-only view change.
    if ($('vilnaPlaceholder')?.hidden) switchDafView('page');
    state.readingModePreviousOverlayEnabled = state.videoOverlayEnabled;
    applyVideoOverlayEnabled(false); // the inverse modes are mutually exclusive
    state.readingModeEnabled = true;
    document.body.classList.add('reading-mode-active');
    updateReadingModeUi();
    updateReadingVideoFollowUi();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      restoreReadingVideoPlacement();
      scheduleVilnaPageLayoutRefresh(0);
      showReadingModeTip();
    }));
    return;
  }

  state.readingModeEnabled = false;
  clearTimeout(readingFollowTimer);
  clearTimeout(readingModeTipTimer);
  $('readingModeTip')?.classList.remove('show');
  float.classList.remove('is-dragging', 'is-resizing');
  readingVideoPinchPointers.clear();
  readingVideoPinch = null;
  readingVideoTap = null;
  readingVideoNativeGesture = null;
  clearTimeout(readingVideoGestureSaveTimer);
  document.body.classList.remove('reading-mode-active');
  applyVideoOverlayEnabled(state.readingModePreviousOverlayEnabled);
  updateReadingModeUi();
  scheduleVilnaPageLayoutRefresh(0);
}

(function initReadingMode() {
  const toggle = $('readingModeButton');
  const follow = $('readingVideoFollowButton');
  const float = $('readingVideoFloat');
  const resizeHandle = $('readingVideoResizeHandle');
  const pinchSurface = $('readingVideoPinchSurface');
  if (!toggle || !float || !resizeHandle || !pinchSurface) return;

  loadReadingVideoPreferences();
  updateReadingVideoFollowUi();

  toggle.addEventListener('click', () => setViewerMode(state.readingModeEnabled ? 'split' : 'video-on-daf', { persist: true }));
  follow?.addEventListener('click', () => setReadingVideoFollow(!state.readingVideoFollow, { announce: true }));

  // The YouTube iframe is cross-origin, so touch events inside it cannot
  // bubble into this page. A transparent surface therefore covers the video
  // picture (never the custom controls beneath it). One pointer drags, two
  // pointers resize, and a quick tap retains play/pause behavior. It is
  // always enabled instead of relying on an unreliable coarse-pointer media
  // query, which some touch-capable browsers report incorrectly.
  //
  // This surface is a SIBLING of #videoFrame, not a descendant of it (see
  // the markup) -- so #videoFrame's own mousemove/mouseenter/touchstart
  // listeners that show the custom controls (showVideoControls, defined
  // further down) never fire for pointer activity here, even though this
  // surface covers nearly the entire mini-player. Left alone, the controls
  // auto-hide after CONTROLS_AUTO_HIDE_MS and then have no way to reappear
  // outside the thin strip at the very bottom this surface deliberately
  // excludes. showVideoControls() is called explicitly from this surface's
  // own pointerdown/pointermove below (and from the resize handle's own
  // pointerdown) to keep the same show/hide behavior the main player
  // already has, rather than the mini-player silently losing it.
  function pinchPair() {
    return [...readingVideoPinchPointers.values()].slice(0, 2);
  }
  function pinchDistance(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }
  function pinchMidpoint(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  function readingVideoResizeBaseline(clientX, clientY) {
    const rect = float.getBoundingClientRect();
    const x = Number.isFinite(clientX) && clientX > 0 ? clientX : rect.left + rect.width / 2;
    const y = Number.isFinite(clientY) && clientY > 0 ? clientY : rect.top + rect.height / 2;
    return {
      width: float.offsetWidth,
      height: float.offsetHeight,
      clientX: x,
      clientY: y,
      anchorX: x - rect.left,
      anchorY: y - rect.top,
    };
  }
  function resizeReadingVideoFromBaseline(baseline, targetWidth, clientX = baseline.clientX, clientY = baseline.clientY) {
    const nextWidth = setReadingVideoWidth(targetWidth, { persist: false, reposition: false });
    const bounds = readingVideoBounds();
    if (!nextWidth || !bounds) return nextWidth;
    const scaleX = nextWidth / baseline.width;
    const scaleY = float.offsetHeight / baseline.height;
    placeReadingVideo(
      clientX - baseline.anchorX * scaleX - bounds.containerRect.left,
      clientY - baseline.anchorY * scaleY - bounds.containerRect.top,
    );
    return nextWidth;
  }
  function finishReadingVideoGestureResize() {
    clearTimeout(readingVideoGestureSaveTimer);
    readingVideoPinch = null;
    readingVideoNativeGesture = null;
    float.classList.remove('is-resizing');
    captureReadingVideoPosition();
    saveReadingVideoPreferences();
    if (state.readingVideoFollow) scheduleReadingVideoFollow(true, 0);
  }
  function beginReadingVideoPinch() {
    const [a, b] = pinchPair();
    if (!a || !b) return;
    const mid = pinchMidpoint(a, b);
    readingVideoPinch = {
      ...readingVideoResizeBaseline(mid.x, mid.y),
      distance: Math.max(1, pinchDistance(a, b)),
    };
    readingVideoDrag = null;
    readingVideoTap = null;
    float.classList.remove('is-dragging');
    float.classList.add('is-resizing');
  }
  pinchSurface.addEventListener('pointerdown', (event) => {
    if (!state.readingModeEnabled || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const controlsHidden = $('videoFrame')?.classList.contains('controls-hidden');
    showVideoControls();
    clearTimeout(readingVideoGestureSaveTimer);
    readingVideoNativeGesture = null;
    const point = { x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY };
    readingVideoPinchPointers.set(event.pointerId, point);
    if (readingVideoPinchPointers.size === 1) {
      const pos = readingVideoPosition();
      readingVideoDrag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: pos.left, top: pos.top, moved: false };
      readingVideoTap = {
        pointerId: event.pointerId,
        startedAt: performance.now(),
        pointerType: event.pointerType || '',
        controlsHidden,
      };
    } else if (readingVideoPinchPointers.size === 2) {
      beginReadingVideoPinch();
    }
    pinchSurface.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  pinchSurface.addEventListener('pointermove', (event) => {
    // Fires on plain hover too (no button pressed), not just an active
    // drag -- matching the main player's mousemove-driven show/hide (see
    // this surface's own comment above for why it can't just rely on
    // #videoFrame's own listener). Deliberately before the early return
    // below so idle hovering still keeps the controls up.
    showVideoControls();
    const point = readingVideoPinchPointers.get(event.pointerId);
    if (!point) return;
    point.x = event.clientX;
    point.y = event.clientY;
    if (!readingVideoPinch && readingVideoPinchPointers.size >= 2) beginReadingVideoPinch();
    if (readingVideoPinch) {
      const [a, b] = pinchPair();
      if (!a || !b) return;
      const mid = pinchMidpoint(a, b);
      const ratio = pinchDistance(a, b) / readingVideoPinch.distance;
      resizeReadingVideoFromBaseline(readingVideoPinch, readingVideoPinch.width * ratio, mid.x, mid.y);
      event.preventDefault();
      return;
    }

    if (!readingVideoDrag || readingVideoDrag.pointerId !== event.pointerId) return;
    const dx = event.clientX - readingVideoDrag.startX;
    const dy = event.clientY - readingVideoDrag.startY;
    if (!readingVideoDrag.moved && Math.hypot(dx, dy) > 5) {
      readingVideoDrag.moved = true;
      readingVideoTap = null;
      setReadingVideoFollow(false, { announce: false });
      float.classList.add('is-dragging');
    }
    if (readingVideoDrag.moved) placeReadingVideo(readingVideoDrag.left + dx, readingVideoDrag.top + dy);
    event.preventDefault();
  });
  function finishReadingVideoPinchPointer(event, cancelled = false) {
    const point = readingVideoPinchPointers.get(event.pointerId);
    if (!point) return;
    const wasPinching = Boolean(readingVideoPinch);
    readingVideoPinchPointers.delete(event.pointerId);

    if (wasPinching && readingVideoPinchPointers.size < 2) {
      readingVideoPinchPointers.clear();
      readingVideoDrag = null;
      readingVideoTap = null;
      finishReadingVideoGestureResize();
      return;
    }

    const drag = readingVideoDrag?.pointerId === event.pointerId ? readingVideoDrag : null;
    readingVideoDrag = null;
    float.classList.remove('is-dragging');
    if (drag?.moved) captureReadingVideoPosition();
    const tap = readingVideoTap;
    if (!cancelled && !drag?.moved && tap?.pointerId === event.pointerId && readingVideoPinchPointers.size === 0) {
      const travel = Math.hypot(point.x - point.startX, point.y - point.startY);
      // Same guard, same reason, as splitVideoTap's own identical check
      // below -- a YouTube embed is a cross-origin iframe this page can
      // never see clicks inside; without this surface, a tap on it outside
      // Reading Mode does nothing this app's own JS can observe, let alone
      // toggle. Calling togglePlay() unconditionally manufactured a "tap
      // anywhere pauses it" behavior Reading Mode's floating mini player
      // never had for a YouTube video outside this mode.
      if (travel < 10 && performance.now() - tap.startedAt < 450) handleVideoPictureTap(tap);
    }
    if (readingVideoPinchPointers.size === 0) readingVideoTap = null;
  }
  pinchSurface.addEventListener('pointerup', (event) => finishReadingVideoPinchPointer(event));
  pinchSurface.addEventListener('pointercancel', (event) => finishReadingVideoPinchPointer(event, true));

  // Chrome-style trackpad pinch arrives as Ctrl+wheel rather than two touch
  // pointers. Resize around the cursor so it feels like the same gesture.
  pinchSurface.addEventListener('wheel', (event) => {
    if (!state.readingModeEnabled || !event.ctrlKey) return;
    event.preventDefault();
    const baseline = readingVideoResizeBaseline(event.clientX, event.clientY);
    readingVideoNativeGesture = baseline;
    const factor = clampReadingValue(Math.exp(-event.deltaY * 0.01), 0.78, 1.28);
    resizeReadingVideoFromBaseline(baseline, baseline.width * factor, baseline.clientX, baseline.clientY);
    float.classList.add('is-resizing');
    clearTimeout(readingVideoGestureSaveTimer);
    readingVideoGestureSaveTimer = setTimeout(finishReadingVideoGestureResize, 180);
  }, { passive: false });

  // Safari exposes trackpad pinch through gesture events. Touchscreen Safari
  // still uses the pointer path above; the pointer check prevents duplicate
  // handling when both event families are present.
  pinchSurface.addEventListener('gesturestart', (event) => {
    if (!state.readingModeEnabled || readingVideoPinchPointers.size) return;
    event.preventDefault();
    clearTimeout(readingVideoGestureSaveTimer);
    readingVideoNativeGesture = readingVideoResizeBaseline(event.clientX, event.clientY);
    float.classList.add('is-resizing');
  });
  pinchSurface.addEventListener('gesturechange', (event) => {
    if (!readingVideoNativeGesture) return;
    event.preventDefault();
    resizeReadingVideoFromBaseline(
      readingVideoNativeGesture,
      readingVideoNativeGesture.width * (Number(event.scale) || 1),
      readingVideoNativeGesture.clientX,
      readingVideoNativeGesture.clientY,
    );
  });
  pinchSurface.addEventListener('gestureend', (event) => {
    if (!readingVideoNativeGesture) return;
    event.preventDefault();
    finishReadingVideoGestureResize();
  });

  pinchSurface.addEventListener('keydown', (event) => {
    const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (!state.readingModeEnabled) return;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      togglePlay();
      return;
    }
    if (['-', '+', '='].includes(event.key)) {
      event.preventDefault();
      setReadingVideoWidth((state.readingVideoWidth || float.offsetWidth) + (event.key === '-' ? -30 : 30));
      return;
    }
    if (!moves[event.key]) return;
    event.preventDefault();
    setReadingVideoFollow(false, { announce: false });
    const pos = readingVideoPosition();
    const amount = event.shiftKey ? 30 : 10;
    placeReadingVideo(pos.left + moves[event.key][0] * amount, pos.top + moves[event.key][1] * amount);
    captureReadingVideoPosition();
  });

  resizeHandle.addEventListener('pointerdown', (event) => {
    if (!state.readingModeEnabled) return;
    // Same reasoning as the pinch surface's own pointerdown/pointermove --
    // this handle is also a sibling of #videoFrame, so grabbing it would
    // otherwise never keep the controls visible on its own.
    showVideoControls();
    readingVideoResize = { pointerId: event.pointerId, startX: event.clientX, width: float.offsetWidth };
    resizeHandle.setPointerCapture(event.pointerId);
    float.classList.add('is-resizing');
    event.preventDefault();
  });
  resizeHandle.addEventListener('pointermove', (event) => {
    if (!readingVideoResize || readingVideoResize.pointerId !== event.pointerId) return;
    setReadingVideoWidth(readingVideoResize.width + (event.clientX - readingVideoResize.startX), { persist: false });
  });
  function finishReadingVideoResize(event) {
    if (!readingVideoResize || (event && readingVideoResize.pointerId !== event.pointerId)) return;
    readingVideoResize = null;
    float.classList.remove('is-resizing');
    captureReadingVideoPosition();
    saveReadingVideoPreferences();
    if (state.readingVideoFollow) scheduleReadingVideoFollow(true, 0);
  }
  resizeHandle.addEventListener('pointerup', finishReadingVideoResize);
  resizeHandle.addEventListener('pointercancel', finishReadingVideoResize);
  resizeHandle.addEventListener('keydown', (event) => {
    if (!state.readingModeEnabled || !['ArrowLeft', 'ArrowRight', '-', '+', '='].includes(event.key)) return;
    event.preventDefault();
    const largerKey = event.key === 'ArrowRight' || event.key === '+' || event.key === '=';
    setReadingVideoWidth((state.readingVideoWidth || float.offsetWidth) + (largerKey ? 30 : -30));
  });

  window.addEventListener('resize', () => {
    if (!state.readingModeEnabled) return;
    setReadingVideoWidth(state.readingVideoWidth || float.offsetWidth, { persist: false });
    const pos = readingVideoPosition();
    placeReadingVideo(pos.left, pos.top);
    scheduleVilnaPageLayoutRefresh(120);
  });
  function handleReadingModeFullscreenChange() {
    if (!state.readingModeEnabled) return;
    requestAnimationFrame(() => {
      setReadingVideoWidth(state.readingVideoWidth || float.offsetWidth, { persist: false });
      restoreReadingVideoPlacement();
      scheduleVilnaPageLayoutRefresh(0);
    });
  }
  document.addEventListener('fullscreenchange', handleReadingModeFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleReadingModeFullscreenChange);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.readingModeEnabled && !document.fullscreenElement && !document.querySelector('dialog[open]')) {
      setViewerMode('split', { persist: true });
    }
  });
  $('dafScroll')?.addEventListener('scroll', () => {
    if (state.readingModeEnabled && state.readingVideoFollow && Date.now() >= readingFollowScrollUntil) {
      scheduleReadingVideoFollow(false, 100);
    }
  }, { passive: true });
})();

// --- Split View: video and daf in separate, non-overlapping panes ---------
// The third viewing mode, alongside the overlay ("daf on video") above and
// Reading Mode ("video on daf") just above that. Deliberately built the same
// way Reading Mode actually is (see that section's own opening comment) and
// NOT the way an earlier draft of this feature's spec first described it:
// #videoFrame and the daf card are never detached or reparented, only laid
// out differently -- CSS Grid on the very same .watch-layout/.workspace
// element that already holds both of them as plain siblings on every page
// that ships this. That is what keeps the YouTube iframe (playback, buffer,
// captions, sync clock) and the daf's own live listeners (word taps,
// highlighting, select-text, the right-click/long-press context menu --
// daf-context-menu.js captures #vilnaPageWrap/#dafPage ONCE at page load and
// never re-queries them, so recreating those nodes would silently break it)
// completely undisturbed by switching modes.
//
// setViewerMode() is the one authoritative entry point every UI control below
// goes through -- the prominent 3-button selector, its toolbar mirror in
// player-chrome.js, and (after the small redirects added to their own click/
// change handlers just above) the pre-existing #readingModeButton and
// #overlayToggle too. It never manipulates readingModeEnabled/
// videoOverlayEnabled/splitViewEnabled directly; it calls each mode's own
// existing toggle function (setReadingMode/applyVideoOverlayEnabled/
// setSplitView), so every side effect those already have keeps happening
// exactly as before, and there is exactly one place that decides which mode
// is active.
const SPLIT_VIEW_PREFS_KEY = 'dafsync-immersive-split-v1';
const SPLIT_VIEW_MIN_RATIO = 0.22;
const SPLIT_VIEW_MAX_RATIO = 0.78;
const SPLIT_VIDEO_MAX_ZOOM = 5;
const VIEWER_MODES = ['standard', 'daf-on-video', 'video-on-daf', 'split'];
// The old key stored the overlay preference as if it were the view. It is
// deleted once and never read again. A choice made after that lives here.
const LEGACY_VIEW_KEYS = [
  'dafsync-viewer-mode',
  'dafsync-view',
  'dafsync-view-mode',
  'dafsync.viewMode',
  'dafsync.viewerMode',
  'dafsync-overlay',
  'dafsync-overlay-enabled',
  'dafsync.overlay',
  'dafsync.overlayEnabled',
];
const VIEW_MIGRATION_KEY = 'dafsync-view-migrated';
const VIEW_CHOICE_KEY = 'dafsync-view-choice';
// Set only by a tap after the migration, so a late sign-in cannot replace it.
let viewerModeExplicit = false;
let consumedUrlMode = null;
const viewDecisionLog = [];
let splitDividerDrag = null;
let splitVideoZoomIndicatorTimer = null;
let splitVideoLastTapAt = 0;
const splitVideoPinchPointers = new Map();
let splitVideoPinch = null;

function loadSplitViewPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(SPLIT_VIEW_PREFS_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    // A layout chosen before version 3 is dropped once: a computer now
    // opens Split side by side, and an old "stacked" kept it stacked.
    if (saved.v >= 3) {
      if (saved.layout === 'side-by-side' || saved.layout === 'stacked') state.splitViewLayout = saved.layout;
      if (typeof saved.layoutExplicit === 'boolean') state.splitViewLayoutExplicit = saved.layoutExplicit;
    }
    if (saved.videoPosition === 'start' || saved.videoPosition === 'end') state.splitViewVideoPosition = saved.videoPosition;
    // A divider position saved before version 2 meant something else: the
    // stacked default was 40% of the screen, which now opens zoomed in.
    // Start those readers from the full-picture default instead.
    if (!(saved.v >= 2)) return;
    if (Number.isFinite(saved.ratio)) state.splitViewRatio = clampReadingValue(saved.ratio, SPLIT_VIEW_MIN_RATIO, SPLIT_VIEW_MAX_RATIO);
    if (saved.ratios && typeof saved.ratios === 'object') {
      for (const layout of ['side-by-side', 'stacked']) {
        const value = saved.ratios[layout];
        if (Number.isFinite(value)) state.splitViewRatios[layout] = clampReadingValue(value, SPLIT_VIEW_MIN_RATIO, SPLIT_VIEW_MAX_RATIO);
      }
    } else if (Number.isFinite(state.splitViewRatio)) {
      state.splitViewRatios[state.splitViewLayout] = state.splitViewRatio;
    }
  } catch {
    // A malformed preference should never keep the viewer from opening.
  }
}
function saveSplitViewPreferences() {
  if (Number.isFinite(state.splitViewRatio)) state.splitViewRatios[state.splitViewLayout] = state.splitViewRatio;
  else delete state.splitViewRatios[state.splitViewLayout];
  try {
    localStorage.setItem(SPLIT_VIEW_PREFS_KEY, JSON.stringify({
      v: 3,
      layout: state.splitViewLayout,
      layoutExplicit: state.splitViewLayoutExplicit,
      ratio: state.splitViewRatio,
      ratios: state.splitViewRatios,
      videoPosition: state.splitViewVideoPosition,
    }));
  } catch {
    // Private browsing/storage denial is harmless; the live controls work.
  }
}

function splitViewContainer() {
  return document.querySelector('.watch-layout');
}
// Recommended defaults from the spec: desktop and landscape tablet/phone get
// side-by-side, portrait phone/tablet gets stacked -- landscape-vs-portrait
// (rather than a fixed width breakpoint) is what actually distinguishes
// those cases across device sizes.
// A computer opens Split side by side, whatever the window's shape; a
// phone or tablet follows the way it is held (splitFollowsOrientation).
function preferredSplitViewLayoutForViewport() {
  if (!splitFollowsOrientation()) return 'side-by-side';
  return window.innerWidth >= window.innerHeight ? 'side-by-side' : 'stacked';
}
// With a mouse, this only picks a default while the reader has never
// explicitly chosen a layout (the toolbar's layout toggle below is the only
// place splitViewLayoutExplicit is set true); once they have, a window
// resize never overrides it.
// A phone or tablet follows the way it is held: portrait is video on top,
// daf below; landscape is video on the left, daf on the right. That is
// applied on the first Split of a page load (whatever was saved before)
// and again on every rotation. Between rotations the toolbar's layout and
// swap buttons still work; the next rotation hands the layout back to the
// orientation. A mouse-driven window keeps the old rule: an explicit
// choice sticks through resizes.
function splitFollowsOrientation() {
  return window.matchMedia('(pointer: coarse), (hover: none)').matches;
}
let splitAppliedOrientation = null;
function applySplitViewDefaultLayout() {
  const orientationLayout = preferredSplitViewLayoutForViewport();
  if (!splitFollowsOrientation()) {
    if (!state.splitViewLayoutExplicit) state.splitViewLayout = orientationLayout;
    return false;
  }
  if (orientationLayout === splitAppliedOrientation) return false;
  if (splitAppliedOrientation && Number.isFinite(state.splitViewRatio)) {
    state.splitViewRatios[state.splitViewLayout] = state.splitViewRatio;
  }
  splitAppliedOrientation = orientationLayout;
  state.splitViewLayout = orientationLayout;
  state.splitViewVideoPosition = 'start';
  const remembered = state.splitViewRatios[orientationLayout];
  state.splitViewRatio = Number.isFinite(remembered) ? remembered : null;
  return true;
}
function splitViewRatioOrDefault() {
  const ratio = Number.isFinite(state.splitViewRatio)
    ? state.splitViewRatio
    : (state.splitViewLayout === 'stacked' ? stackedFullPictureRatio() : 0.5);
  return clampSplitRatio(ratio);
}
// Stacked default: the video pane is exactly as tall as the whole 16:9
// picture at full width, so the default shows the entire frame with no
// space left over. A taller pane (divider dragged down) grows the picture
// and crops its sides (styles.css); a shorter one shrinks it to fit.
// Recomputed on every layout pass, so a resize or rotation keeps it exact.
function stackedFullPictureRatio() {
  const container = splitViewContainer();
  if (!container) return 0.4;
  const cs = getComputedStyle(container);
  const width = container.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const height = container.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
  const divider = parseFloat(cs.getPropertyValue('--split-divider-size')) || 10;
  if (!(width > 0) || !(height - divider > 40)) return 0.4;
  return (width * 9 / 16) / (height - divider);
}
// The divider used to follow the finger as a fraction of the whole screen,
// and the YouTube picture was shifted up by a fixed crop. Past a point,
// shrinking the video walked its top edge off the viewport. The ratio now
// keeps a real minimum and maximum pane, in pixels, in both orientations.
const SPLIT_VIDEO_MIN_PX = 112;
const SPLIT_OTHER_MIN_PX = 148;
function clampSplitRatio(ratio) {
  const fallback = clampReadingValue(ratio, SPLIT_VIEW_MIN_RATIO, SPLIT_VIEW_MAX_RATIO);
  const container = splitViewContainer();
  if (!container) return fallback;
  const rect = container.getBoundingClientRect();
  const stacked = state.splitViewLayout === 'stacked';
  const size = stacked ? rect.height : rect.width;
  if (!size || size < 80) return fallback;
  const dividerSize = parseFloat(getComputedStyle(container).getPropertyValue('--split-divider-size')) || 10;
  const minVideo = Math.min(SPLIT_VIDEO_MIN_PX, size * 0.42);
  const minOther = Math.min(SPLIT_OTHER_MIN_PX, size * 0.28);
  const minRatio = minVideo / size;
  const maxRatio = (size - dividerSize - minOther) / size;
  if (!(maxRatio > minRatio + 0.02)) return fallback;
  return clampReadingValue(ratio, minRatio, maxRatio);
}
function phoneSplitToolsActive() {
  if (!state.splitViewEnabled) return false;
  // A landscape phone is side-by-side and about 900px wide, so the portrait
  // width cap never matches it and the picker stays painted on the video.
  // Coarse or touch landscape uses the divider panel at any width. A mouse
  // in a wide window keeps the desktop chrome.
  const touchLandscape = window.matchMedia(
    '(pointer: coarse) and (orientation: landscape), (hover: none) and (orientation: landscape)'
  ).matches;
  if (touchLandscape) return true;
  return state.splitViewLayout === 'stacked'
    && window.matchMedia('(max-width: 760px)').matches;
}
function ensureSplitToolsPanel() {
  const card = $('dafCard');
  if (!card) return null;
  let panel = $('splitToolsPanel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'splitToolsPanel';
    panel.className = 'split-tools-panel';
    panel.hidden = true;
    card.insertBefore(panel, card.firstChild);
  }
  if (!panel.querySelector(':scope > .split-tools-scroll')) {
    const scroller = document.createElement('div');
    scroller.className = 'split-tools-scroll';
    panel.appendChild(scroller);
  }
  const divider = $('splitDivider');
  if (divider && !$('splitDividerCue')) {
    const cue = document.createElement('span');
    cue.id = 'splitDividerCue';
    cue.className = 'split-divider-cue';
    cue.setAttribute('aria-hidden', 'true');
    cue.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '<span class="split-divider-cue-label">Daf tools</span>';
    cue.querySelector('.split-divider-cue-label').hidden = Boolean(splitCueRead('dafsync.split.toolsOpened'));
    divider.appendChild(cue);
  }
  if (divider && !$('splitToolsHint')) {
    const hint = document.createElement('span');
    hint.id = 'splitToolsHint';
    hint.className = 'split-tools-hint';
    hint.hidden = true;
    hint.setAttribute('aria-hidden', 'true');
    divider.appendChild(hint);
  }
  return panel;
}
// Where a node lived before the open phone panel borrowed it. A comment
// marker stays in the card so closing the panel puts the header, notes, and
// zoom bar back as direct children — the collapsed rules only hide those.
const phoneToolsHome = new WeakMap();
function rememberPhoneToolsHome(node) {
  if (!node || phoneToolsHome.has(node)) return;
  const marker = document.createComment('phone-tools-home');
  node.before(marker);
  phoneToolsHome.set(node, marker);
}
function restorePhoneToolsHome(node) {
  const marker = node && phoneToolsHome.get(node);
  if (!marker?.parentNode) return false;
  marker.after(node);
  return true;
}
function phoneSplitPageView() {
  const placeholder = $('vilnaPlaceholder');
  return Boolean(placeholder && !placeholder.hidden);
}
// The open panel is a dropdown over the daf, not a row that steals its
// height. The picker, the daf header, the review/skip row, and the zoom
// bar all live in that dropdown while it is open, then go home on close.
function mountPhoneSplitOverlay() {
  const panel = $('splitToolsPanel');
  const card = $('dafCard');
  if (!panel || !card || !phoneSplitToolsActive()) return;
  const topbar = $('playerTopbar');
  if (topbar && topbar.parentElement !== panel) panel.prepend(topbar);
  const scroller = panel.querySelector(':scope > .split-tools-scroll');
  if (!scroller) return;
  // The daf header (title, Following, Video on daf, Daf page) stays out:
  // the mode row below already offers each of those. Auto-scroll and Select
  // text join the amud arrows in the daf row. The zoom bar is gone on a
  // phone (pinch zooms the page); an admin keeps it for its correction tools.
  const rows = ensureSplitToolsRows(panel);
  placeSplitMdyAudioControls(true);
  const notes = $('readerDafNotes');
  const zoom = $('vilnaZoomControls');
  const autoScroll = document.querySelector('.header-auto-scroll');
  const selectText = $('vilnaSelectTextModeButton');
  const pageView = phoneSplitPageView();
  const admin = document.body.classList.contains('is-admin');
  const parked = (node) => node && node.parentElement !== scroller;
  for (const node of [autoScroll, pageView ? selectText : null]) {
    if (node && node.parentElement !== rows.daf) {
      rememberPhoneToolsHome(node);
      rows.daf.appendChild(node);
    }
  }
  if (selectText && !pageView && rows.daf.contains(selectText)) restorePhoneToolsHome(selectText);
  // The Skip / Reviewing / Not synced notes ride at the end of the daf row,
  // so the drop-down is two rows, not three.
  if (notes && notes.parentElement !== rows.daf) {
    rememberPhoneToolsHome(notes);
    rows.daf.appendChild(notes);
  }
  if (zoom && pageView && admin && parked(zoom)) {
    rememberPhoneToolsHome(zoom);
    scroller.appendChild(zoom);
  } else if (zoom && (!pageView || !admin) && panel.contains(zoom)) {
    if (!restorePhoneToolsHome(zoom)) $('vilnaPlaceholder')?.prepend(zoom);
  }
  for (const node of [rows.modes, rows.daf, pageView && admin ? zoom : null]) {
    if (node && panel.contains(node)) scroller.appendChild(node);
  }
  panel.appendChild(scroller);
  updateAmudPinUi();
}
// The drop-down's two compact rows: the viewing modes with the Split tools,
// then the daf row -- amud arrows, Auto-scroll, Select text.
function ensureSplitToolsRows(panel) {
  const scroller = panel.querySelector(':scope > .split-tools-scroll');
  let modes = $('splitToolsModesRow');
  if (!modes) {
    modes = document.createElement('div');
    modes.id = 'splitToolsModesRow';
    modes.className = 'split-tools-row split-tools-modes';
    scroller.prepend(modes);
  }
  let daf = $('splitToolsDafRow');
  if (!daf) {
    daf = document.createElement('div');
    daf.id = 'splitToolsDafRow';
    daf.className = 'split-tools-row split-tools-daf';
    const step = (id, glyph, label, direction) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = id;
      button.className = 'split-amud-step';
      button.innerHTML = glyph;
      button.setAttribute('aria-label', label);
      button.title = `${label} (the video keeps playing)`;
      button.addEventListener('click', () => stepViewedAmud(direction));
      return button;
    };
    // A Hebrew book turns leftward: the next amud is on the left.
    const back = document.createElement('button');
    back.type = 'button';
    back.id = 'splitAmudBackButton';
    back.className = 'split-amud-back';
    back.textContent = 'Back to the shiur';
    back.title = 'Show the amud the shiur is on';
    back.hidden = true;
    back.addEventListener('click', returnToShiurAmud);
    daf.append(step('splitAmudNextButton', '&#8249;', 'Next amud', 1), step('splitAmudPrevButton', '&#8250;', 'Previous amud', -1), splitLiveButton(), ...splitMdyAudioControls(), back);
    modes.after(daf);
    refreshMdyAudioControl();
  }
  watchLiveToggle();
  return { modes, daf };
}
// An MDY shiur's audio in the drop-down: listen to it alone, or save the mp3
// (refreshMdyAudioControl keeps both, and the More menu's copies, current).
function splitMdyAudioControls() {
  const listen = document.createElement('button');
  listen.type = 'button';
  listen.id = 'splitListenButton';
  listen.className = 'split-mdy-control';
  listen.hidden = true;
  listen.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14v-2a8 8 0 0 1 16 0v2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><rect x="3.5" y="13.5" width="4.5" height="7" rx="1.6" fill="none" stroke="currentColor" stroke-width="2"/><rect x="16" y="13.5" width="4.5" height="7" rx="1.6" fill="none" stroke="currentColor" stroke-width="2"/></svg>'
    + '<span class="mdy-control-text">Audio only</span>';
  listen.addEventListener('click', () => toggleMdyListen());
  const download = document.createElement('a');
  download.id = 'splitDownloadLink';
  download.className = 'split-mdy-control';
  download.hidden = true;
  download.href = '#';
  download.setAttribute('download', '');
  download.title = 'Download the audio (MP3)';
  download.setAttribute('aria-label', 'Download the audio (MP3)');
  download.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    + '<span class="mdy-control-text-static">MP3</span>';
  return [listen, download];
}
// Cloud Chaburah Live from the drop-down: the same panel the daf heading's
// "Live discussions" button opens (live-chaburah-ui.js), with its count.
function splitLiveButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'splitLiveButton';
  button.className = 'split-live-button';
  button.hidden = true;
  button.setAttribute('aria-label', 'Live discussions');
  button.title = 'Live discussions on this daf';
  // Named, not an icon alone: the floating button is gone, so this is the
  // way to the discussions while Split is on.
  button.innerHTML = '<span class="split-live-dot" aria-hidden="true"></span><span class="split-live-label">Live discussions</span>'
    + '<span class="split-live-count" hidden></span>';
  button.addEventListener('click', () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) exitFullscreenIfActive();
    setSplitToolsOpen(false);
    window.DafLive?.open();
  });
  return button;
}
let liveToggleObserver = null;
function syncSplitLiveButton() {
  const button = $('splitLiveButton');
  const toggle = document.querySelector('.live-toggle');
  if (!button) return;
  const available = Boolean(toggle && !toggle.hidden && window.DafLive?.available?.());
  button.hidden = !available;
  const count = button.querySelector('.split-live-count');
  const fresh = toggle?.querySelector('.live-toggle-new');
  const total = toggle?.querySelector('.live-toggle-count');
  const text = fresh && !fresh.hidden && fresh.textContent ? fresh.textContent.replace(/\s*new$/, '')
    : (total && !total.hidden ? total.textContent : '');
  count.textContent = text;
  count.hidden = !text;
  count.classList.toggle('is-new', Boolean(fresh && !fresh.hidden && fresh.textContent));
}
function watchLiveToggle() {
  syncSplitLiveButton();
  if (liveToggleObserver) return;
  const toggle = document.querySelector('.live-toggle');
  if (!toggle) {
    // The live panel builds itself after this script; look again shortly.
    setTimeout(() => { if (!liveToggleObserver && document.querySelector('.live-toggle')) watchLiveToggle(); }, 1500);
    return;
  }
  liveToggleObserver = new MutationObserver(syncSplitLiveButton);
  liveToggleObserver.observe(toggle, { attributes: true, attributeFilter: ['hidden'], subtree: true, childList: true, characterData: true });
}
function unmountPhoneSplitOverlay() {
  const panel = $('splitToolsPanel');
  const card = $('dafCard');
  if (!panel || !card) return;
  const notes = $('readerDafNotes');
  const zoom = $('vilnaZoomControls');
  for (const node of [document.querySelector('.header-auto-scroll'), $('vilnaSelectTextModeButton')]) {
    if (node && panel.contains(node)) restorePhoneToolsHome(node);
  }
  if (notes && panel.contains(notes)) {
    if (!restorePhoneToolsHome(notes)) {
      const home = card.querySelector(':scope > .daf-header, :scope > .card-heading');
      if (home) home.insertAdjacentElement('afterend', notes);
      else card.insertBefore(notes, card.querySelector('.daf-scroll') || null);
    }
  }
  if (zoom && panel.contains(zoom)) {
    if (!restorePhoneToolsHome(zoom)) $('vilnaPlaceholder')?.prepend(zoom);
  }
}
// How the divider's drop-down introduces itself on a phone: the "Daf tools"
// words on its handle until it has been opened once, a bounce of the handle
// the first two times Split opens, and a one-time tip beside the bar.
const SPLIT_TOOLS_OPENED_KEY = 'dafsync.split.toolsOpened';
const SPLIT_CUE_BOUNCES_KEY = 'dafsync.split.cueBounces';
const SPLIT_TIP_KEY = 'dafsync.split.tipShown';
function splitCueRead(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function splitCueWrite(key, value) {
  try { window.localStorage.setItem(key, String(value)); } catch { /* not remembered */ }
}
let splitDividerTip = null;
let splitDividerTipTimer = null;
function hideSplitDividerTip() {
  clearTimeout(splitDividerTipTimer);
  splitDividerTip?.remove();
  splitDividerTip = null;
}
function introducePhoneSplitTools() {
  const cue = $('splitDividerCue');
  const divider = $('splitDivider');
  if (!cue || !divider) return;
  const bounces = Number(splitCueRead(SPLIT_CUE_BOUNCES_KEY)) || 0;
  if (bounces < 2 && !splitCueRead(SPLIT_TOOLS_OPENED_KEY)) {
    splitCueWrite(SPLIT_CUE_BOUNCES_KEY, bounces + 1);
    cue.classList.remove('is-bouncing');
    void cue.offsetWidth;
    cue.classList.add('is-bouncing');
    setTimeout(() => cue.classList.remove('is-bouncing'), 2400);
  }
  if (splitCueRead(SPLIT_TIP_KEY) || splitCueRead(SPLIT_TOOLS_OPENED_KEY)) return;
  splitCueWrite(SPLIT_TIP_KEY, '1');
  // After the layout settles, beside the bar on the daf's side.
  setTimeout(() => {
    if (!phoneSplitToolsActive() || document.body.classList.contains('split-tools-open')) return;
    const rect = divider.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    hideSplitDividerTip();
    const tip = document.createElement('div');
    tip.className = 'split-divider-tip';
    tip.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = 'Drag the bar to resize. Tap it for the daf tools and viewing modes.';
    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss the tip');
    close.textContent = '×';
    close.addEventListener('click', hideSplitDividerTip);
    tip.append(text, close);
    (document.fullscreenElement || document.webkitFullscreenElement || document.body).appendChild(tip);
    const box = tip.getBoundingClientRect();
    const stacked = state.splitViewLayout === 'stacked';
    const left = stacked ? (window.innerWidth - box.width) / 2 : Math.min(rect.right + 12, window.innerWidth - box.width - 12);
    const top = stacked ? rect.bottom + 14 : rect.top + rect.height / 2 - box.height / 2;
    tip.style.left = `${Math.max(12, left)}px`;
    tip.style.top = `${Math.max(12, top)}px`;
    splitDividerTip = tip;
    splitDividerTipTimer = setTimeout(hideSplitDividerTip, 7000);
  }, 700);
}

// A computer in Split (mouse, not the phone layout): clicking the divider
// opens a drop-down of daf tools at the top of the daf side. The viewing
// modes stay on the video and the zoom bar stays on the daf.
function deskSplitToolsActive() {
  return Boolean(state.splitViewEnabled) && !phoneSplitToolsActive();
}
// Where the drop-down's audio controls sit: on a phone, as two icons in the
// top row beside Layout (the room the Layout menu freed -- the daf row is
// full); on a computer, in the daf row, where the drop-down is wide.
function placeSplitMdyAudioControls(phone) {
  const listen = $('splitListenButton');
  const download = $('splitDownloadLink');
  if (!listen || !download) return;
  const toolbar = $('splitToolbar');
  const exit = $('splitExitButton');
  if (phone && toolbar && exit?.parentElement === toolbar) {
    if (listen.nextElementSibling !== download || download.nextElementSibling !== exit) exit.before(listen, download);
    return;
  }
  const back = $('splitAmudBackButton');
  if (back && (listen.nextElementSibling !== download || download.nextElementSibling !== back)) back.before(listen, download);
}
function mountDeskSplitTools() {
  const panel = $('splitToolsPanel');
  if (!panel) return;
  const rows = ensureSplitToolsRows(panel);
  placeSplitMdyAudioControls(false);
  for (const node of [document.querySelector('.header-auto-scroll'), $('readerDafNotes')]) {
    if (node && node.parentElement !== rows.daf) {
      rememberPhoneToolsHome(node);
      rows.daf.appendChild(node);
    }
  }
  updateAmudPinUi();
  syncSplitLiveButton();
}
function setSplitToolsOpen(open) {
  const desk = deskSplitToolsActive();
  const want = Boolean(open) && (phoneSplitToolsActive() || desk);
  if (want) {
    splitCueWrite(SPLIT_TOOLS_OPENED_KEY, '1');
    hideSplitDividerTip();
    const label = document.querySelector('#splitDividerCue .split-divider-cue-label');
    if (label) label.hidden = true;
  }
  document.body.classList.toggle('split-tools-open', want);
  const panel = $('splitToolsPanel');
  if (panel) panel.hidden = !want;
  const divider = $('splitDivider');
  if (divider && (phoneSplitToolsActive() || desk)) divider.setAttribute('aria-expanded', String(want));
  if (want && desk) mountDeskSplitTools();
  else if (want) mountPhoneSplitOverlay();
  else unmountPhoneSplitOverlay();
}
function syncPhoneSplitTools() {
  const panel = ensureSplitToolsPanel();
  const topbar = $('playerTopbar');
  const frame = $('videoFrame');
  const active = phoneSplitToolsActive();
  const wasActive = document.body.classList.contains('split-tools-phone');
  document.body.classList.toggle('split-tools-phone', active);
  const deskWas = document.body.classList.contains('split-tools-desk');
  const desk = deskSplitToolsActive();
  document.body.classList.toggle('split-tools-desk', desk);
  // The computer drop-down stays as it is while Split stays on a computer.
  if (desk && deskWas && document.body.classList.contains('split-tools-open')) {
    if (panel) { panel.hidden = false; mountDeskSplitTools(); }
    return;
  }
  if (active && !wasActive) introducePhoneSplitTools();
  if (!active) hideSplitDividerTip();
  if (!panel || !topbar || !frame) return;
  // On a phone the viewing-mode bar (with the Split tools) lives in the
  // drop-down; elsewhere it is the bar over the top of the page.
  const modeBar = $('viewerModeSelect');
  if (active && modeBar) {
    const rows = ensureSplitToolsRows(panel);
    if (modeBar.parentElement !== rows.modes) {
      rememberPhoneToolsHome(modeBar);
      rows.modes.appendChild(modeBar);
    }
  } else if (modeBar && panel.contains(modeBar)) {
    restorePhoneToolsHome(modeBar);
  }
  if (active) {
    if (topbar.parentElement !== panel) panel.prepend(topbar);
    if (document.body.classList.contains('split-tools-open')) {
      panel.hidden = false;
      mountPhoneSplitOverlay();
    } else {
      unmountPhoneSplitOverlay();
      panel.hidden = true;
    }
  } else {
    unmountPhoneSplitOverlay();
    if (topbar.parentElement !== frame) frame.appendChild(topbar);
    document.body.classList.remove('split-tools-open');
    panel.hidden = true;
    $('splitDivider')?.setAttribute('aria-expanded', 'false');
  }
}
function applySplitViewLayoutToDom() {
  const container = splitViewContainer();
  if (!container) return;
  const stacked = state.splitViewLayout === 'stacked';
  const videoAtEnd = state.splitViewVideoPosition === 'end';
  container.classList.toggle('split-stacked', stacked);
  container.classList.toggle('split-video-end', videoAtEnd);
  const ratio = String(splitViewRatioOrDefault());
  container.style.setProperty('--split-video-ratio', ratio);
  // The mode bar is a sibling of this container, so it cannot see a
  // variable set only here. Publishing it on the root lets the bar size
  // itself to the video pane instead of covering the daf.
  document.documentElement.style.setProperty('--split-video-ratio', ratio);
  document.body.classList.toggle('split-layout-stacked', state.splitViewEnabled && stacked);
  document.body.classList.toggle('split-video-at-end', state.splitViewEnabled && videoAtEnd);
  placeSwitchBackChip();
  updateSplitViewToolbarUi();
  syncPhoneSplitTools();
}
// The three layout tools (stacked / side by side, swap, reset sizes) behind
// one "Layout" button, so the Split toolbar and the phone's drop-down have
// room for the audio controls. The three buttons are moved into the menu as
// they are -- same ids, same listeners -- each with its name beside its icon.
function buildSplitLayoutMenu() {
  const toolbar = $('splitToolbar');
  if (!toolbar || $('splitLayoutMenuButton')) return;
  const items = [
    ['splitLayoutToggleButton', state.splitViewLayout === 'stacked' ? 'Side by side' : 'Stacked'],
    ['splitSwapButton', 'Swap video and daf'],
    ['splitResetButton', 'Reset sizes'],
  ].map(([id, text]) => [$(id), text]).filter(([el]) => el);
  if (!items.length) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'splitLayoutMenuButton';
  button.className = 'icon-button split-layout-menu-button';
  button.title = 'Layout';
  button.setAttribute('aria-label', 'Layout');
  button.setAttribute('aria-haspopup', 'true');
  button.setAttribute('aria-expanded', 'false');
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 4v16M12 12h9" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>'
    + '<span class="split-layout-menu-label">Layout</span>';
  items[0][0].before(button);
  const menu = document.createElement('div');
  menu.id = 'splitLayoutMenu';
  menu.className = 'split-layout-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  for (const [item, text] of items) {
    item.classList.add('split-layout-menu-item');
    item.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.className = 'split-layout-menu-text';
    label.textContent = text;
    item.appendChild(label);
    menu.appendChild(item);
    // Each choice closes the menu once it has run.
    item.addEventListener('click', () => setSplitLayoutMenuOpen(false));
  }
  document.body.appendChild(menu);
  // On the press itself, like the bar's other menus: a phone tap's click can
  // be lost when the bar moves under the finger (player-chrome.js).
  let press = null;
  let swallowUntil = 0;
  button.addEventListener('pointerdown', (event) => {
    if (event.button > 0) return;
    press = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  button.addEventListener('pointerup', (event) => {
    if (!press || press.id !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    press = null;
    if (moved > 10) return;
    swallowUntil = performance.now() + 700;
    setSplitLayoutMenuOpen(menu.hidden);
  });
  button.addEventListener('pointercancel', () => { press = null; });
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (performance.now() < swallowUntil) return;
    setSplitLayoutMenuOpen(menu.hidden);
  });
  document.addEventListener('pointerdown', (event) => {
    if (menu.hidden || menu.contains(event.target) || button.contains(event.target)) return;
    setSplitLayoutMenuOpen(false);
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !menu.hidden) setSplitLayoutMenuOpen(false);
  });
  window.addEventListener('resize', () => { if (!menu.hidden) setSplitLayoutMenuOpen(true); });
}

function setSplitLayoutMenuOpen(open) {
  const button = $('splitLayoutMenuButton');
  const menu = $('splitLayoutMenu');
  if (!button || !menu) return;
  button.setAttribute('aria-expanded', String(Boolean(open)));
  if (!open) {
    menu.hidden = true;
    return;
  }
  // Fixed to the button, in whatever is fullscreen (a menu left on <body>
  // is not painted while Split is fullscreen).
  const host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
  if (menu.parentElement !== host) host.appendChild(menu);
  menu.hidden = false;
  const r = button.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width));
  const below = r.bottom + 6;
  const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, r.top - height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function updateSplitViewToolbarUi() {
  const stacked = state.splitViewLayout === 'stacked';
  for (const id of ['splitLayoutToggleButton']) {
    const button = $(id);
    if (!button) continue;
    button.setAttribute('aria-pressed', String(stacked));
    button.title = stacked ? 'Switch to side by side' : 'Switch to stacked';
    button.setAttribute('aria-label', stacked ? 'Switch to side by side' : 'Switch to stacked');
    const text = button.querySelector('.split-layout-menu-text');
    if (text) text.textContent = stacked ? 'Side by side' : 'Stacked';
  }
  const divider = $('splitDivider');
  if (divider) {
    divider.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical');
    divider.setAttribute('aria-valuenow', String(Math.round(splitViewRatioOrDefault() * 100)));
    divider.setAttribute('aria-label', phoneSplitToolsActive()
      ? 'Resize video and daf. Tap to show daf controls.'
      : 'Resize video and daf panels');
  }
}

function setSplitView(enabled) {
  const nextEnabled = Boolean(enabled);
  if (nextEnabled === state.splitViewEnabled) return;
  const container = splitViewContainer();
  if (!container) { state.splitViewEnabled = false; return; }

  if (nextEnabled) {
    applySplitViewDefaultLayout();
    state.splitViewEnabled = true;
    document.body.classList.add('split-view-active');
    container.classList.add('split-active');
    applySplitViewLayoutToDom();
    applySplitVideoTransform();
    showSplitChrome();
    ensureSplitBackButton();
    // While the Back from leaving Split a moment ago is still on its way,
    // the entry it is about to leave still reads split: true. Its popstate
    // pushes the new entry instead (see the listener below).
    if (!splitHistoryQuiet && !splitHistoryBackPending && !history.state?.split) {
      pushSplitHistory();
    }
    // Double rAF, matching restoreReadingVideoPlacement's own reasoning: one
    // frame for the class change to take effect, a second so the resulting
    // layout is what gets measured.
    requestAnimationFrame(() => requestAnimationFrame(() => scheduleVilnaPageLayoutRefresh(0)));
    return;
  }

  const popSplitHistory = !splitHistoryQuiet && Boolean(history.state?.split);
  state.splitViewEnabled = false;
  document.body.classList.remove('split-view-active', 'split-chrome-hidden', 'split-layout-stacked', 'split-video-at-end', 'split-tools-phone', 'split-tools-open');
  syncPhoneSplitTools();
  document.documentElement.style.removeProperty('--split-video-ratio');
  clearTimeout(splitChromeHideTimer);
  pointerRestingOnSplitChrome = false;
  container.classList.remove('split-active', 'split-stacked', 'split-video-end');
  container.style.removeProperty('--split-video-ratio');
  resetSplitVideoZoom({ announce: false });
  scheduleVilnaPageLayoutRefresh(0);
  if (popSplitHistory) {
    splitHistoryBackPending = true;
    clearTimeout(splitHistoryBackTimer);
    splitHistoryBackTimer = setTimeout(() => { splitHistoryBackPending = false; }, 3000);
    history.back();
  }
}

// True while a popstate is applying the history entry, so setSplitView does
// not push or pop a second time.
let splitHistoryQuiet = false;
// True from leaving Split until the Back that leaving asked for arrives.
// history.back() lands a moment later, and a reader who taps Split again
// before it does must not be thrown out of Split by it.
let splitHistoryBackPending = false;
let splitHistoryBackTimer = null;

function pushSplitHistory() {
  try { history.pushState({ ...(history.state || {}), split: true }, ''); }
  catch { /* ignore a non-cloneable existing state */ }
}

function overlayConsumesEscape() {
  if (document.querySelector('dialog[open]')) return true;
  const speedMenu = $('speedMenu');
  if (speedMenu && !speedMenu.hidden) return true;
  const toolsMenu = document.querySelector('.pc-tools-menu');
  if (toolsMenu && !toolsMenu.hidden) return true;
  if ($('videoSettings')?.open) return true;
  return false;
}

function exitFullscreenIfActive() {
  const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
  if (!fullscreenElement) return;
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (exit) Promise.resolve(exit.call(document)).catch(() => {});
}

function requestExitSplit() {
  if (state.viewerMode !== 'split') return;
  // This exit already leaves Split. fullscreenchange must not do it again
  // (a second history.back) when the browser finishes leaving fullscreen.
  if (document.fullscreenElement || document.webkitFullscreenElement) suppressSplitExitOnFullscreenChange = true;
  exitFullscreenIfActive();
  setViewerMode('standard', { persist: true });
  if (!(document.fullscreenElement || document.webkitFullscreenElement)) suppressSplitExitOnFullscreenChange = false;
}

function toggleSplitViewerMode() {
  if (state.viewerMode === 'split') requestExitSplit();
  else setViewerMode('split', { persist: true });
}

function ensureSplitBackButton() {
  let button = $('splitBackToDaf');
  if (button) return button;
  const header = document.querySelector('#dafCard .daf-header, #dafCard .card-heading, #dafCard > header');
  if (!header) return null;
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'splitBackToDaf';
  button.className = 'split-back-to-daf';
  button.textContent = '← Daf page';
  button.title = 'Back to the daf page';
  button.setAttribute('aria-label', 'Back to the daf page');
  button.hidden = state.viewerMode !== 'split';
  button.addEventListener('click', () => requestExitSplit());
  const tools = header.querySelector('.daf-tools, .daf-heading-tools, .view-switch');
  if (tools) tools.prepend(button);
  else header.append(button);
  return button;
}

function ensureSplitChromeWake() {
  const frame = $('videoFrame');
  if (!frame || $('splitChromeWake')) return;
  const wake = document.createElement('button');
  wake.type = 'button';
  wake.id = 'splitChromeWake';
  wake.className = 'split-chrome-wake';
  wake.tabIndex = -1;
  wake.setAttribute('aria-label', 'Show split view controls');
  wake.addEventListener('pointerdown', (event) => {
    showSplitChrome();
    event.preventDefault();
    event.stopPropagation();
  });
  frame.appendChild(wake);
}

// Only appears on cursor movement or a tap, then fades -- mirroring
// showVideoControls' own .controls-hidden idea (further down in this file)
// for the same reason: a bar that's always on screen is more chrome than a
// reader watching a shiur actually wants up there. A plain top-level
// function (not nested in initSplitView's own IIFE below) so setSplitView
// above can call it directly the moment Split View is entered, not just the
// event listeners that otherwise drive it.
//
// Two things are deliberately narrower here than showVideoControls' own
// pattern, both informed by this feature's first attempt freezing real
// devices: the reveal listeners (below, in initSplitView) are scoped to
// just the daf pane and the bar itself, not every pointer/touch/focus event
// on the whole document -- the bar has nothing to do with the video's own
// control bar, which already has its own, separate auto-hide/reveal system,
// and listening globally meant this bar's own class churn ran again on
// every single tap on THAT bar too, for no reason. And the auto-HIDE half
// below (never the reveal half, which must stay instant) defers while a
// pointer is down anywhere, the same guard fitChrome() already relies on --
// this bar's own churn is just a class toggle, never a reparent, so it was
// never confirmed to be part of that corruption itself, but it costs
// nothing to keep it out of a gesture's way regardless.
const SPLIT_CHROME_AUTO_HIDE_MS = 2400;
let splitChromeHideTimer = null;
let pointerRestingOnSplitChrome = false;
let splitChromePointersDown = 0;
document.addEventListener('pointerdown', () => { splitChromePointersDown += 1; }, { capture: true });
const onSplitChromePointerSettle = () => { splitChromePointersDown = Math.max(0, splitChromePointersDown - 1); };
document.addEventListener('pointerup', onSplitChromePointerSettle, { capture: true });
document.addEventListener('pointercancel', onSplitChromePointerSettle, { capture: true });
function splitChromeShouldStayVisible() {
  if (pointerRestingOnSplitChrome || splitDividerDrag) return true;
  // Stay up for as long as the player bar is up, and leave with it.
  const frame = $('videoFrame');
  if (frame && !frame.classList.contains('controls-hidden')) return true;
  const active = document.activeElement;
  return !!(active && active.closest?.('#viewerModeSelect') && active.matches(':focus-visible'));
}
function showSplitChrome() {
  if (!state.splitViewEnabled) return;
  document.body.classList.remove('split-chrome-hidden');
  clearTimeout(splitChromeHideTimer);
  const tick = () => {
    if (splitChromePointersDown > 0) { splitChromeHideTimer = setTimeout(tick, 120); return; }
    if (splitChromeShouldStayVisible()) { splitChromeHideTimer = setTimeout(tick, SPLIT_CHROME_AUTO_HIDE_MS); return; }
    document.body.classList.add('split-chrome-hidden');
  };
  splitChromeHideTimer = setTimeout(tick, SPLIT_CHROME_AUTO_HIDE_MS);
}

// --- Split View's own video pinch-zoom/pan --------------------------------
// A CSS transform on #videoFrame itself (never on .video-frame's children
// individually, so the custom controls/chrome zoom and pan together with the
// picture rather than drifting out of alignment with it), clipped by
// #videoFrame's existing overflow:hidden. Deliberately a SEPARATE gesture
// surface/state from Reading Mode's own pinch (which keeps resizing the
// mini-player exactly as before) -- see splitVideoZoom's own comment in the
// state object.
function applySplitVideoTransform() {
  const frame = $('videoFrame');
  if (!frame) return;
  frame.style.setProperty('--split-video-zoom', String(state.splitVideoZoom));
  frame.style.setProperty('--split-video-pan-x', `${state.splitVideoPanX}px`);
  frame.style.setProperty('--split-video-pan-y', `${state.splitVideoPanY}px`);
  const zoomed = splitVideoTransformed();
  frame.classList.toggle('split-video-zoomed', zoomed);
  const fit = ensureSplitVideoFitButton();
  if (fit) fit.hidden = !(zoomed && state.splitViewEnabled);
}
function splitVideoTransformed() {
  return Math.abs(state.splitVideoZoom - 1) > 0.001
    || Math.abs(state.splitVideoPanX) > 0.5 || Math.abs(state.splitVideoPanY) > 0.5;
}
// The picture's own box (before any pinch), and the pane it shows in. The
// picture can be larger than the pane: it fills the pane's height and has
// its sides cut (stacked dragged down, and side by side on a phone).
function splitVideoPictureGeometry() {
  const frame = $('videoFrame');
  if (!frame) return null;
  const picture = frame.classList.contains('youtube-active') ? $('youtubePlayerHost') : $('video');
  const frameW = frame.clientWidth;
  const frameH = frame.clientHeight;
  const pictureW = picture?.offsetWidth || frameW;
  const pictureH = picture?.offsetHeight || frameH;
  if (!(frameW > 0 && frameH > 0 && pictureW > 0 && pictureH > 0)) return null;
  return { frameW, frameH, pictureW, pictureH };
}
// Pinching out goes all the way to the whole frame: the scale at which the
// whole picture fits inside the pane. A picture that already fits stops at 1.
function splitVideoMinZoom() {
  const geo = splitVideoPictureGeometry();
  if (!geo) return 1;
  return Math.min(1, geo.frameW / geo.pictureW, geo.frameH / geo.pictureH);
}
// While the picture is pinched in, out or slid across, a visible button
// says so and puts the starting picture back in one tap -- a double-tap on
// the picture does the same, but nothing on screen told anyone that.
function ensureSplitVideoFitButton() {
  let button = $('splitVideoFitButton');
  if (button) return button;
  const frame = $('videoFrame');
  if (!frame) return null;
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'splitVideoFitButton';
  button.className = 'split-video-fit-button';
  button.hidden = true;
  button.title = 'Back to the starting picture';
  button.setAttribute('aria-label', 'Reset the video zoom');
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Reset zoom</span>';
  // The pinch surface sits under this button. Stop the press here so it
  // never becomes the start of a pan or a play/pause tap underneath.
  button.addEventListener('pointerdown', (event) => event.stopPropagation());
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    resetSplitVideoZoom({ announce: false });
  });
  frame.appendChild(button);
  return button;
}
function showSplitVideoZoomIndicator() {
  const indicator = $('splitVideoZoomIndicator');
  if (!indicator) return;
  indicator.textContent = `${state.splitVideoZoom.toFixed(1)}×`;
  indicator.classList.add('show');
  clearTimeout(splitVideoZoomIndicatorTimer);
  splitVideoZoomIndicatorTimer = setTimeout(() => indicator.classList.remove('show'), 1100);
}
// Pan is in screen pixels (the translate comes before the scale, see
// styles.css), as far as the picture reaches past the pane on each side --
// so one finger can also slide a side-cut picture across at its first size.
function clampSplitVideoPan(zoom, panX, panY) {
  const geo = splitVideoPictureGeometry();
  if (!geo) return { x: 0, y: 0 };
  const maxX = Math.max(0, (geo.pictureW * zoom - geo.frameW) / 2);
  const maxY = Math.max(0, (geo.pictureH * zoom - geo.frameH) / 2);
  return { x: clampReadingValue(panX, -maxX, maxX), y: clampReadingValue(panY, -maxY, maxY) };
}
function splitVideoCanPan() {
  const geo = splitVideoPictureGeometry();
  if (!geo) return false;
  const zoom = state.splitVideoZoom;
  return geo.pictureW * zoom > geo.frameW + 1 || geo.pictureH * zoom > geo.frameH + 1;
}
function setSplitVideoZoom(zoom, { panX = state.splitVideoPanX, panY = state.splitVideoPanY, announce = true } = {}) {
  const nextZoom = clampReadingValue(zoom, splitVideoMinZoom(), SPLIT_VIDEO_MAX_ZOOM);
  const pan = clampSplitVideoPan(nextZoom, panX, panY);
  state.splitVideoZoom = nextZoom;
  state.splitVideoPanX = pan.x;
  state.splitVideoPanY = pan.y;
  applySplitVideoTransform();
  if (announce) showSplitVideoZoomIndicator();
}
function resetSplitVideoZoom({ announce = true } = {}) {
  setSplitVideoZoom(1, { panX: 0, panY: 0, announce });
}

// The shiur a mode choice belongs to. A mode picked in the player (or left
// with Back) is kept for that shiur only -- a reload keeps it -- and every
// other shiur opens in the account default, or Split. Reported directly:
// keeping it for every shiur meant that leaving Split once (even by pressing
// Back to get home) opened every later shiur in the regular player.
function viewerChoiceScope() {
  const params = new URLSearchParams(window.location.search);
  return ['ref', 'variant', 'language', 'maggid', 'v']
    .map((key) => `${key}=${params.get(key) || ''}`).join('&');
}

function readSavedViewerMode() {
  try {
    const parsed = JSON.parse(localStorage.getItem(VIEW_CHOICE_KEY) || 'null');
    if (parsed && parsed.v === 1 && parsed.explicit === true && VIEWER_MODES.includes(parsed.mode)
        && parsed.scope === viewerChoiceScope()) return parsed.mode;
  } catch { /* not a choice */ }
  return '';
}

// What a page opens in when nothing else says: Split on the shiur player,
// the regular layout on the Interactive Daf page and the others.
function builtInViewerMode() {
  // The regression suite was written against the regular player as the
  // opening layout; its harness (tests/support/harness.mjs) asks for that
  // through the same test-control object the Supabase stand-in reads.
  // Nothing outside a test run sets it.
  const forTests = window.__DAFSYNC_TEST_CONTROL__?.builtInViewerMode;
  if (VIEWER_MODES.includes(forTests)) return forTests;
  return document.body.classList.contains('player-page') ? 'split' : 'standard';
}

// Once per browser: throw away every stored view that predates the account
// default. That includes the overlay checkbox's old local value and any
// session copy. A choice saved after this flag is left alone.
function migrateLegacyViewStorage() {
  const removed = [];
  let already = false;
  try {
    already = localStorage.getItem(VIEW_MIGRATION_KEY) === '1';
    if (!already) {
      for (const store of [localStorage, sessionStorage]) {
        const prefix = store === sessionStorage ? 'session:' : '';
        for (const key of LEGACY_VIEW_KEYS) {
          if (store.getItem(key) != null) {
            removed.push(prefix + key);
            store.removeItem(key);
          }
        }
      }
      for (const id of ['overlayToggle', 'overlayToggleInVideo']) {
        const box = document.getElementById(id);
        if (!box) continue;
        box.autocomplete = 'off';
        if (box.checked) {
          box.checked = false;
          removed.push('checkbox:' + id);
        }
      }
      localStorage.setItem(VIEW_MIGRATION_KEY, '1');
    }
  } catch { /* private mode */ }
  return { already, removed };
}

function profileViewerMode() {
  const chosen = window.DafSyncAuth?.getUser?.()?.user_metadata?.default_view_mode;
  return VIEWER_MODES.includes(chosen) ? chosen : '';
}

// ?mode= is stripped from the address. It opens that mode only when the
// account has no default. It never outranks default_view_mode.
function consumeUrlMode() {
  if (consumedUrlMode !== null) return consumedUrlMode;
  const url = new URL(window.location.href);
  const mode = url.searchParams.get('mode') || '';
  if (url.searchParams.has('mode')) {
    url.searchParams.delete('mode');
    try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch { /* keep the address */ }
  }
  consumedUrlMode = VIEWER_MODES.includes(mode) ? mode : '';
  return consumedUrlMode;
}

// The player inside another site's page (?embed=1, player/index.html).
function isEmbedded() {
  return document.documentElement.classList.contains('embed');
}

function decideViewerMode() {
  const migration = migrateLegacyViewStorage();
  const urlMode = consumeUrlMode();
  const choice = readSavedViewerMode();
  const profile = profileViewerMode();
  const signedIn = Boolean(window.DafSyncAuth?.getUser?.());
  let mode = '';
  let reason = builtInViewerMode() === 'split' ? 'built-in-split' : 'built-in-standard';
  // Embedded in another site, a shiur always opens in Split: the visitor
  // there never chose a view on DafSync, and a view this browser saved on
  // dafsync.com is not theirs to bring into the other site's page.
  if (isEmbedded() && !state.browseMode) {
    mode = 'split';
    reason = 'embed';
  } else if (choice) {
    mode = choice;
    reason = 'explicit-choice';
  } else if (profile) {
    mode = profile;
    reason = 'account-default';
  } else if (urlMode) {
    mode = urlMode;
    reason = 'url';
  }
  const decision = {
    reason,
    mode: mode || builtInViewerMode(),
    urlMode: urlMode || null,
    choice: choice || null,
    accountDefault: profile || null,
    signedIn,
    migration,
    mobile: window.matchMedia('(pointer: coarse), (hover: none), (max-width: 760px)').matches,
    live: Boolean(state.videoSource?.liveBroadcast),
  };
  viewDecisionLog.push(decision);
  window.__dafsyncViewLog = viewDecisionLog;
  console.info('[dafsync view]', decision);
  return decision;
}

function applyInitialViewerMode() {
  // The Interactive Daf page opens as the book alone; a viewing mode there
  // belongs to a shiur that has been brought up (see showBookVideo).
  if (state.browseMode) return;
  const decision = decideViewerMode();
  if (viewerModeExplicit && decision.reason !== 'explicit-choice') return;
  if (!decision.mode || decision.reason === 'built-in-standard') return;
  if (decision.reason === 'explicit-choice') viewerModeExplicit = true;
  setViewerMode(decision.mode);
}

function rememberViewerMode(mode) {
  // The book page keeps its own choice (how a shiur comes up over the daf),
  // apart from the player pages' per-shiur one.
  if (state.browseMode) {
    if (mode !== 'standard') {
      try { localStorage.setItem(BOOK_VIDEO_MODE_KEY, mode); } catch { /* private mode */ }
    }
    return;
  }
  viewerModeExplicit = true;
  // A switch made inside another site's page stays in that page: it is
  // not saved as this browser's view for dafsync.com.
  if (isEmbedded()) return;
  try {
    localStorage.setItem(VIEW_MIGRATION_KEY, '1');
    localStorage.setItem(VIEW_CHOICE_KEY, JSON.stringify({ v: 1, explicit: true, mode, scope: viewerChoiceScope() }));
  } catch { /* private mode */ }
}

// --- The one authoritative mode switch -------------------------------------
function setViewerMode(mode, options = {}) {
  const nextMode = VIEWER_MODES.includes(mode) ? mode : 'standard';
  if (options.persist) rememberViewerMode(nextMode);
  if (nextMode === state.viewerMode) return;
  state.viewerMode = nextMode;
  // An open daf picker is positioned against the split video. Leaving Split
  // (or switching mode) used to leave that panel stuck over the picture.
  window.closePlayerChromeMenus?.();
  setSplitLayoutMenuOpen(false);
  // The Interactive Daf page keeps its player out of sight until a video is
  // up; every one of these modes is a way of showing it.
  if (state.browseMode && nextMode !== 'standard') document.body.classList.add('book-video-up');
  // Order matters only a little here (see each function's own early-return
  // guard, which makes calling one already at its target value a no-op) --
  // Split View settles the shared container's own layout first, then each
  // pre-existing mode settles on top of that, so whichever one of THEM
  // schedules a deferred layout read (Reading Mode's restoreReadingVideoPlacement,
  // both via rAF) sees the container's final state.
  setSplitView(nextMode === 'split');
  setReadingMode(nextMode === 'video-on-daf');
  applyVideoOverlayEnabled(nextMode === 'daf-on-video');
  document.body.dataset.viewerMode = nextMode;
  updateViewerModeUi();
  announceViewerMode(nextMode);
  // On the book page, leaving all three modes puts the shiur away.
  if (state.browseMode && nextMode === 'standard') closeBookVideo();
}

function updateViewerModeUi() {
  const mode = state.viewerMode;
  const entries = [
    ['viewerModeSplitButton', 'split'],
    ['viewerModeDafOnVideoButton', 'daf-on-video'],
    ['viewerModeVideoOnDafButton', 'video-on-daf'],
  ];
  for (const [id, value] of entries) {
    const button = $(id);
    if (!button) continue;
    const active = mode === value;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  const exitButton = $('splitExitButton');
  if (exitButton) exitButton.hidden = mode !== 'split';
  const back = ensureSplitBackButton();
  if (back) back.hidden = mode !== 'split';
}

function announceViewerMode(mode) {
  const region = $('viewerModeAnnouncer');
  if (!region) return;
  const labels = {
    split: state.splitViewLayout === 'stacked' ? 'Split view, stacked' : 'Split view, side by side',
    'daf-on-video': 'Daf on video',
    'video-on-daf': 'Video on daf',
    standard: 'Standard view',
  };
  region.textContent = `Viewing mode: ${labels[mode] || mode}`;
}

(function initSplitView() {
  const container = splitViewContainer();
  const divider = $('splitDivider');
  loadSplitViewPreferences();
  // Combine the prominent selector and Split View's own toolbar into ONE
  // bar -- reader-requested, in place of two separate floating bars. Moved
  // once here, not per mode-transition: these are plain buttons with no
  // fragile state tied to their DOM position (unlike the video/daf, which
  // are never reparented -- see this feature's own opening comment), so a
  // one-time move at init is all this needs. #splitToolbar becomes a
  // trailing child of #viewerModeSelect, a visually-merged continuation of
  // its own row, separated by a thin divider.
  const viewerModeSelect = $('viewerModeSelect');
  const splitToolbar = $('splitToolbar');
  if (viewerModeSelect && splitToolbar) {
    const barDivider = document.createElement('span');
    barDivider.className = 'viewer-mode-bar-divider';
    barDivider.setAttribute('aria-hidden', 'true');
    viewerModeSelect.append(barDivider, splitToolbar);
  }
  // The video's own topbar is pushed down in Split View to clear this bar
  // (see body.split-view-active .video-frame .player-topbar in styles.css)
  // -- but that offset used to be a flat guess (74px, carried over from an
  // earlier, narrower version of this same combined bar), and #viewerModeSelect
  // is a position:fixed SIBLING of .watch-layout, not a descendant, so no
  // CSS on the .video-frame side can ever measure its actual rendered size
  // on its own. Reported directly: the topbar hanging noticeably lower than
  // the bar above it actually reaches, real-device evidence that guess was
  // wrong for at least one viewport/content combination. A ResizeObserver
  // keeps a CSS var in sync with this bar's REAL height instead -- correct
  // for any viewport, any wrapping, any future content added to it -- and
  // fires once immediately on observe() with the initial size, so no
  // separate first-paint call is needed.
  if (viewerModeSelect) {
    // Always measured via getBoundingClientRect(), never a ResizeObserver
    // entry's own contentRect -- confirmed directly, contentRect is the
    // CONTENT box only (excludes this bar's own 8px padding + 1px border on
    // every side), 18px short of the bar's real rendered height, which
    // reintroduced a too-small gap under a different guise.
    const updateViewerModeBarHeight = () => {
      const height = viewerModeSelect.getBoundingClientRect().height;
      document.documentElement.style.setProperty('--viewer-mode-bar-h', `${Math.ceil(height)}px`);
    };
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(updateViewerModeBarHeight).observe(viewerModeSelect);
    } else {
      updateViewerModeBarHeight();
      window.addEventListener('resize', () => updateViewerModeBarHeight());
    }
  }
  // Standard until a link, a saved choice, or the account default says
  // otherwise. The account default can arrive a moment later, when sign-in
  // resolves; a choice already made is left alone.
  if (container) updateViewerModeUi();
  if (container) setTimeout(applyInitialViewerMode, 0);
  window.applyInitialViewerMode = applyInitialViewerMode;
  if (!container || !divider) return;

  function ratioFromPoint(clientX, clientY) {
    const rect = container.getBoundingClientRect();
    const stacked = state.splitViewLayout === 'stacked';
    const size = stacked ? rect.height : rect.width;
    if (!size) return splitViewRatioOrDefault();
    const offset = stacked ? clientY - rect.top : clientX - rect.left;
    let fraction = offset / size;
    if (state.splitViewVideoPosition === 'end') fraction = 1 - fraction;
    return clampSplitRatio(fraction);
  }
  function setRatioLive(ratio) {
    state.splitViewRatio = ratio;
    const value = String(ratio);
    container.style.setProperty('--split-video-ratio', value);
    document.documentElement.style.setProperty('--split-video-ratio', value);
    updateSplitViewToolbarUi();
  }

  // A tap opens the phone controls. A drag resizes. The two share one
  // gesture, so a few pixels of movement — more than a finger's jitter —
  // is what decides. Opening on pointerdown made every resize also pop
  // the panel.
  const SPLIT_DIVIDER_TAP_PX = 8;
  divider.addEventListener('pointerdown', (event) => {
    if (!state.splitViewEnabled || (event.pointerType === 'mouse' && event.button !== 0)) return;
    splitDividerDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
    divider.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  divider.addEventListener('pointermove', (event) => {
    if (!splitDividerDrag || splitDividerDrag.pointerId !== event.pointerId) return;
    const dx = event.clientX - splitDividerDrag.x;
    const dy = event.clientY - splitDividerDrag.y;
    // A drag resizes across the bar. Sliding along it is how a finger
    // lands a tap, especially on the thin vertical bar in landscape, so
    // only the cross-axis counts toward the 8px threshold.
    const across = state.splitViewLayout === 'stacked' ? Math.abs(dy) : Math.abs(dx);
    if (!splitDividerDrag.moved && across < SPLIT_DIVIDER_TAP_PX) return;
    if (!splitDividerDrag.moved) {
      splitDividerDrag.moved = true;
      divider.classList.add('is-dragging');
    }
    setRatioLive(ratioFromPoint(event.clientX, event.clientY));
    event.preventDefault();
  });
  function endDividerDrag(event) {
    if (!splitDividerDrag || (event && splitDividerDrag.pointerId !== event.pointerId)) return;
    const moved = splitDividerDrag.moved;
    splitDividerDrag = null;
    divider.classList.remove('is-dragging');
    if (moved) {
      saveSplitViewPreferences();
      return;
    }
    if (event?.type === 'pointerup' && (phoneSplitToolsActive() || deskSplitToolsActive())) {
      setSplitToolsOpen(!document.body.classList.contains('split-tools-open'));
    }
  }
  divider.addEventListener('pointerup', endDividerDrag);
  divider.addEventListener('pointercancel', endDividerDrag);
  // A drag that loses capture still has to commit. A tap waits for
  // pointerup: releasing capture can fire this first, and treating it as
  // the tap would swallow the toggle.
  divider.addEventListener('lostpointercapture', (event) => {
    if (!splitDividerDrag?.moved || splitDividerDrag.pointerId !== event.pointerId) return;
    endDividerDrag(event);
  });
  divider.addEventListener('keydown', (event) => {
    if (!state.splitViewEnabled) return;
    const stacked = state.splitViewLayout === 'stacked';
    const growKey = stacked ? 'ArrowDown' : 'ArrowRight';
    const shrinkKey = stacked ? 'ArrowUp' : 'ArrowLeft';
    if (![growKey, shrinkKey].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.08 : 0.04;
    const sign = event.key === growKey ? 1 : -1;
    const directional = state.splitViewVideoPosition === 'end' ? -sign : sign;
    setRatioLive(clampSplitRatio(splitViewRatioOrDefault() + directional * step));
    saveSplitViewPreferences();
  });
  divider.addEventListener('keydown', (event) => {
    if (!phoneSplitToolsActive() && !deskSplitToolsActive()) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setSplitToolsOpen(!document.body.classList.contains('split-tools-open'));
  });

  // The computer drop-down closes with Escape or a click anywhere else.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !document.body.classList.contains('split-tools-desk')) return;
    if (!document.body.classList.contains('split-tools-open')) return;
    event.stopPropagation();
    setSplitToolsOpen(false);
  }, true);
  document.addEventListener('pointerdown', (event) => {
    if (!document.body.classList.contains('split-tools-desk') || !document.body.classList.contains('split-tools-open')) return;
    if (event.target.closest?.('#splitToolsPanel, #splitDivider, .player-chrome-menu, .live-panel')) return;
    setSplitToolsOpen(false);
  }, true);

  // --- Prominent selector + Split View's own small toolbar ----------------
  $('viewerModeSplitButton')?.addEventListener('click', () => toggleSplitViewerMode());
  // Tapping the mode that is already on returns to Standard. Sending that
  // tap to Split left no way back from Daf on video / Video on daf except
  // the Split button itself.
  $('viewerModeDafOnVideoButton')?.addEventListener('click', () => setViewerMode(state.viewerMode === 'daf-on-video' ? 'standard' : 'daf-on-video', { persist: true }));
  $('viewerModeVideoOnDafButton')?.addEventListener('click', () => setViewerMode(state.viewerMode === 'video-on-daf' ? 'standard' : 'video-on-daf', { persist: true }));
  $('splitExitButton')?.addEventListener('click', () => requestExitSplit());
  // The X leaves Split on the press itself. Waiting for click loses the
  // tap: while the bar is fading it already has pointer-events:none, so the
  // finger falls through to the video and the gesture only hides the chrome.
  // The button's box still counts when the bar is hidden or mid-fade.
  // Closing moves the header's Sign in button under that same point, and
  // the click the browser synthesizes after touchend lands on it. The rest
  // of this gesture, and any click in the next half second, is swallowed.
  let splitExitSwallowUntil = 0;
  function splitExitButtonHit(x, y) {
    const button = $('splitExitButton');
    if (!button || button.hidden || state.viewerMode !== 'split') return false;
    const rect = button.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }
  function closeSplitFromExit(event) {
    splitExitSwallowUntil = performance.now() + 500;
    requestExitSplit();
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function swallowSplitExitFollowup(event) {
    if (performance.now() > splitExitSwallowUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  document.addEventListener('touchstart', (event) => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (!touch || !splitExitButtonHit(touch.clientX, touch.clientY)) return;
    closeSplitFromExit(event);
  }, { capture: true, passive: false });
  document.addEventListener('pointerdown', (event) => {
    if (event.button > 0) return;
    if (!splitExitButtonHit(event.clientX, event.clientY)) return;
    closeSplitFromExit(event);
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'mouseup', 'click']) {
    document.addEventListener(type, swallowSplitExitFollowup, true);
  }
  $('splitLayoutToggleButton')?.addEventListener('click', () => {
    window.closePlayerChromeMenus?.();
    state.splitViewLayout = state.splitViewLayout === 'stacked' ? 'side-by-side' : 'stacked';
    state.splitViewLayoutExplicit = true;
    state.splitViewRatio = null; // the new layout's own default, not the old one's
    applySplitViewLayoutToDom();
    saveSplitViewPreferences();
    scheduleVilnaPageLayoutRefresh(0);
    announceViewerMode('split');
  });
  $('splitSwapButton')?.addEventListener('click', () => {
    window.closePlayerChromeMenus?.();
    state.splitViewVideoPosition = state.splitViewVideoPosition === 'end' ? 'start' : 'end';
    applySplitViewLayoutToDom();
    saveSplitViewPreferences();
  });
  $('splitResetButton')?.addEventListener('click', () => {
    window.closePlayerChromeMenus?.();
    state.splitViewRatio = null;
    state.splitViewVideoPosition = 'start';
    applySplitViewLayoutToDom();
    saveSplitViewPreferences();
  });
  buildSplitLayoutMenu();
  // --- Video pinch-zoom/pan gesture surface --------------------------------
  // The YouTube iframe is cross-origin and never bubbles touch events to this
  // page, so (following the exact same reasoning Reading Mode's own pinch
  // surface already uses -- see readingVideoPinchSurface above) a dedicated,
  // transparent surface sits over the video picture ONLY, never over
  // .player-controls, so ordinary play/pause/seek/captions/settings/
  // fullscreen use is untouched.
  const pinchSurface = $('splitVideoPinchSurface');
  let splitVideoTap = null;
  function pinchPair() { return [...splitVideoPinchPointers.values()].slice(0, 2); }
  function pinchDistance(a, b) { return Math.hypot(b.x - a.x, b.y - a.y); }
  if (pinchSurface) {
    pinchSurface.addEventListener('pointerdown', (event) => {
      if (!state.splitViewEnabled) return;
      const point = { x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY };
      splitVideoPinchPointers.set(event.pointerId, point);
      pinchSurface.setPointerCapture?.(event.pointerId);
      if (splitVideoPinchPointers.size === 2) {
        const [a, b] = pinchPair();
        splitVideoPinch = { distance: Math.max(1, pinchDistance(a, b)), startZoom: state.splitVideoZoom, startPanX: state.splitVideoPanX, startPanY: state.splitVideoPanY };
        splitVideoTap = null;
      } else if (splitVideoPinchPointers.size === 1) {
        // A second finger lifting mid-pinch leaves exactly one pointer down
        // without a fresh pointerdown on it -- this branch only starts a NEW
        // gesture, so it must not stomp a pinch this same pointerdown already
        // continues as a pan.
        splitVideoPinch = splitVideoCanPan()
          ? { pan: true, startX: event.clientX, startY: event.clientY, startPanX: state.splitVideoPanX, startPanY: state.splitVideoPanY }
          : null;
        splitVideoTap = {
          pointerId: event.pointerId,
          startedAt: performance.now(),
          pointerType: event.pointerType || '',
          controlsHidden: $('videoFrame')?.classList.contains('controls-hidden'),
        };
      }
    });
    pinchSurface.addEventListener('pointermove', (event) => {
      const point = splitVideoPinchPointers.get(event.pointerId);
      if (!point) return;
      point.x = event.clientX;
      point.y = event.clientY;
      if (splitVideoPinchPointers.size >= 2 && splitVideoPinch && !splitVideoPinch.pan) {
        const [a, b] = pinchPair();
        const ratio = pinchDistance(a, b) / splitVideoPinch.distance;
        setSplitVideoZoom(splitVideoPinch.startZoom * ratio, { panX: splitVideoPinch.startPanX, panY: splitVideoPinch.startPanY, announce: true });
        splitVideoTap = null;
        event.preventDefault();
      } else if (splitVideoPinch?.pan) {
        if (Math.hypot(point.x - point.startX, point.y - point.startY) > 6) splitVideoTap = null;
        setSplitVideoZoom(state.splitVideoZoom, {
          panX: splitVideoPinch.startPanX + (event.clientX - splitVideoPinch.startX),
          panY: splitVideoPinch.startPanY + (event.clientY - splitVideoPinch.startY),
          announce: false,
        });
        event.preventDefault();
      } else if (Math.hypot(point.x - point.startX, point.y - point.startY) > 6) {
        splitVideoTap = null;
      }
    });
    function releasePinchPointer(event, cancelled = false) {
      const wasPinching = Boolean(splitVideoPinch) && splitVideoPinchPointers.size >= 2;
      splitVideoPinchPointers.delete(event.pointerId);
      if (splitVideoPinchPointers.size < 2) splitVideoPinch = null;
      // A single, un-moved tap that never became a pinch or pan either
      // double-taps to reset (when already zoomed) or acts exactly like
      // tapping the video normally would -- since this surface sits
      // directly over the video picture and would otherwise silently
      // swallow that tap. See readingVideoTap's own identical reasoning
      // above.
      //
      // "Acts like tapping the video normally would" is NOT "always
      // toggles play/pause", though -- that's only true for the direct-
      // link <video> path (htmlVideo's own 'click' listener below). A
      // YouTube embed is a cross-origin iframe this page can never see
      // clicks inside at all; with this surface absent, a tap on it
      // outside Split View does nothing this app's own JS can observe, let
      // alone toggle. Reported directly: every tap anywhere on the video
      // paused it, in Split View ONLY -- this surface calling togglePlay()
      // unconditionally is exactly what manufactured a "tap always pauses"
      // behavior for YouTube that plain, non-Split-View playback never had.
      if (!cancelled && !wasPinching && splitVideoTap?.pointerId === event.pointerId) {
        const now = performance.now();
        if (splitVideoTransformed() && now - splitVideoLastTapAt < 320) {
          resetSplitVideoZoom();
          splitVideoLastTapAt = 0;
        } else {
          splitVideoLastTapAt = now;
          if (performance.now() - splitVideoTap.startedAt < 450) handleVideoPictureTap(splitVideoTap);
        }
      }
      splitVideoTap = null;
    }
    pinchSurface.addEventListener('pointerup', (event) => releasePinchPointer(event));
    pinchSurface.addEventListener('pointercancel', (event) => releasePinchPointer(event, true));
    // Desktop/non-multitouch accessibility: Ctrl/Cmd+wheel over the video.
    pinchSurface.addEventListener('wheel', (event) => {
      if (!state.splitViewEnabled || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      setSplitVideoZoom(state.splitVideoZoom - event.deltaY * 0.01);
    }, { passive: false });
  }

  // Rotation is a resize. Only the layout classes and the ratio variable
  // change -- the iframe and the daf are never moved -- so playback, the
  // current daf, and the highlight carry straight through. Some phones
  // report the new innerWidth/innerHeight a frame after the orientation
  // media query flips, so the orientation listener re-checks on the next
  // frames as well.
  function onSplitViewportChange() {
    if (!state.splitViewEnabled) return;
    const rotated = applySplitViewDefaultLayout();
    if (rotated) {
      window.closePlayerChromeMenus?.();
      if (document.body.classList.contains('split-tools-open')) setSplitToolsOpen(false);
    }
    applySplitViewLayoutToDom();
    resetSplitVideoZoom({ announce: false });
    scheduleVilnaPageLayoutRefresh(120);
    if (rotated) announceViewerMode('split');
  }
  window.addEventListener('resize', onSplitViewportChange);
  const orientationQuery = window.matchMedia('(orientation: portrait)');
  const onOrientationFlip = () => {
    onSplitViewportChange();
    requestAnimationFrame(() => requestAnimationFrame(onSplitViewportChange));
    setTimeout(onSplitViewportChange, 300);
  };
  if (orientationQuery.addEventListener) orientationQuery.addEventListener('change', onOrientationFlip);
  else orientationQuery.addListener?.(onOrientationFlip);
  // player-chrome.js builds the top bar after this file. Pick it up once
  // that script has run, so a phone split entered later can move it.
  setTimeout(syncPhoneSplitTools, 0);
  // Esc while Split is fullscreen only leaves fullscreen. Chrome often
  // swallows the key and only fires fullscreenchange; when it also delivers
  // the key, that arrives after fullscreen is already gone. Either way Split
  // stays on. Esc while Split is not fullscreen still leaves Split.
  let leftSplitFullscreenAt = -Infinity;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || state.viewerMode !== 'split' || overlayConsumesEscape()) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    if (performance.now() - leftSplitFullscreenAt < 500) return;
    event.preventDefault();
    requestExitSplit();
  });
  const onSplitFullscreenChange = () => {
    const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
    if (fullscreenElement) return;
    leftSplitFullscreenAt = performance.now();
    suppressSplitExitOnFullscreenChange = false;
  };
  document.addEventListener('fullscreenchange', onSplitFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onSplitFullscreenChange);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !overlayConsumesEscape()) return;
    suppressSplitExitOnFullscreenChange = true;
    setTimeout(() => { suppressSplitExitOnFullscreenChange = false; }, 80);
  }, true);
  window.addEventListener('popstate', () => {
    if (splitHistoryBackPending) {
      // Our own Back from leaving Split. If the reader went back into Split
      // while it was on its way, keep Split and give it its entry again.
      splitHistoryBackPending = false;
      clearTimeout(splitHistoryBackTimer);
      if (state.viewerMode === 'split' && !history.state?.split) pushSplitHistory();
      return;
    }
    const wantsSplit = Boolean(history.state?.split);
    if (wantsSplit === (state.viewerMode === 'split')) return;
    splitHistoryQuiet = true;
    try { setViewerMode(wantsSplit ? 'split' : 'standard', { persist: true }); }
    finally { splitHistoryQuiet = false; }
  });
  ensureSplitChromeWake();

  // A tap that starts on the picture must not land on the overlay toolbar.
  // The bar sits on the video and can appear or shift under the finger, and
  // the click that follows was reaching Split view / the X and leaving Split.
  let splitPicturePointerDown = false;
  document.addEventListener('pointerdown', (event) => {
    if (!state.splitViewEnabled || event.button > 0) {
      splitPicturePointerDown = false;
      return;
    }
    const frame = $('videoFrame');
    // The pinch surface is role=button so a tap can zoom it. It is still the
    // picture: a click that follows must not hit the mode bar or the X.
    const picture = event.target?.closest?.('#splitVideoPinchSurface, #video, .video-click-surface, .player-wake-layer, #youtubePlayerHost');
    splitPicturePointerDown = Boolean(frame && picture && frame.contains(picture));
  }, true);
  document.addEventListener('click', (event) => {
    if (!splitPicturePointerDown) return;
    splitPicturePointerDown = false;
    const bar = event.target?.closest?.('#viewerModeSelect, #splitToolbar');
    if (!bar) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  // --- Bringing the combined bar back once it has faded out --------------
  // Scoped to the daf pane and the bar itself -- NOT the whole document,
  // and deliberately NOT the video pane, which has its own, separate
  // auto-hide/reveal system already (.controls-hidden/showVideoControls)
  // with nothing to do with this bar. Listening on the whole document was
  // this feature's first real-device freeze report: every single tap on
  // the VIDEO's own control bar (speed, captions, settings, ...) also
  // retriggered this bar's own class churn, for no reason connected to
  // what was actually tapped, doubling the DOM churn already running on
  // that tap alongside the video-controls system's own reveal. The daf
  // pane still needs to trigger a reveal here (it's the one place in Split
  // View this bar's absence isn't covered by anything else), and the bar
  // itself needs to via pointerover/pointerout below, for a mouse resting
  // on it without generating further mousemove.
  const dafCard = container.querySelector('.daf-card');
  // A press that lands on a daf control (Auto-scroll, a word, the back
  // button) has to run that control. Revealing the bar on pointerdown
  // covered it before click, so the first tap only brought the chrome
  // back. Empty daf space still reveals immediately.
  const splitChromeFromDaf = (event) => {
    const control = event.target?.closest?.('button, a, input, select, textarea, label, [role="button"]');
    if (control && dafCard.contains(control)) return;
    showSplitChrome();
  };
  if (dafCard) {
    dafCard.addEventListener('mousemove', showSplitChrome);
    dafCard.addEventListener('pointerdown', splitChromeFromDaf);
    dafCard.addEventListener('touchstart', splitChromeFromDaf, { passive: true });
    dafCard.addEventListener('click', showSplitChrome);
  }
  if (viewerModeSelect) {
    viewerModeSelect.addEventListener('mousemove', showSplitChrome);
    viewerModeSelect.addEventListener('pointerdown', showSplitChrome);
  }
  // keydown stays document-wide, unlike the pointer/touch listeners above:
  // it never fires as part of a touch gesture (nothing here is guarding
  // against a keyboard event racing one), and scoping it would strand a
  // reader tabbing in from elsewhere on the page on a bar that's still
  // invisible right under their new focus.
  document.addEventListener('keydown', showSplitChrome);
  if (viewerModeSelect) {
    viewerModeSelect.addEventListener('pointerover', (event) => {
      if (event.pointerType !== 'mouse') return;
      pointerRestingOnSplitChrome = true;
    });
    viewerModeSelect.addEventListener('pointerout', (event) => {
      if (event.pointerType !== 'mouse') return;
      pointerRestingOnSplitChrome = false;
    });
  }
})();

// Mirrors toggleVilnaFullscreen's own WebKit-prefixed fallback below --
// unlike that one, this used to check/request only the unprefixed Fullscreen
// API. Safari versions before 16.4 (still current on older macOS/iOS
// installs) expose fullscreen only under the webkit-prefixed names, so on
// those this button's own document.fullscreenElement check never matched
// and requestFullscreen was undefined -- frame.requestFullscreen?.() then
// short-circuits the whole chained .catch() too, so the click did nothing
// at all, not even an error toast.
// Where the page was scrolled before standard-view video fullscreen. Leaving
// that fullscreen scrolls the document to the daf; this puts it back.
let standardVideoFullscreenScrollY = null;
function restoreStandardFullscreenScroll() {
  if (standardVideoFullscreenScrollY == null) return;
  const y = standardVideoFullscreenScrollY;
  standardVideoFullscreenScrollY = null;
  const apply = () => { if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y); };
  apply();
  requestAnimationFrame(apply);
  setTimeout(apply, 60);
  setTimeout(apply, 280);
}
function onStandardVideoFullscreenChange() {
  const current = document.fullscreenElement || document.webkitFullscreenElement;
  if (current) return;
  restoreStandardFullscreenScroll();
}
document.addEventListener('fullscreenchange', onStandardVideoFullscreenChange);
document.addEventListener('webkitfullscreenchange', onStandardVideoFullscreenChange);

function ensureVideoFullscreenExit() {
  let button = $('videoFullscreenExit');
  if (button) return button;
  const frame = $('videoFrame');
  if (!frame) return null;
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'videoFullscreenExit';
  button.className = 'video-fullscreen-exit';
  button.textContent = 'Exit';
  button.title = 'Exit fullscreen';
  button.setAttribute('aria-label', 'Exit fullscreen');
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleVideoFullscreen();
  });
  frame.appendChild(button);
  return button;
}

// The video alone, fullscreen -- in Split view too, where the bar's second
// fullscreen button (player-chrome.js, #splitFullscreenBarButton) is the one
// that fills the screen with the video and the daf together
// (toggleVilnaFullscreen). From that one, this switches to the video alone.
function toggleVideoFullscreen() {
  ensureVideoFullscreenExit();
  const frame = $('videoFrame');
  const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
  if (fullscreenElement === frame) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) Promise.resolve(exit.call(document)).catch((error) => showToast(`Could not exit fullscreen: ${error.message}`, 'error'));
    return;
  }
  const request = frame.requestFullscreen || frame.webkitRequestFullscreen;
  if (!request) return showToast('Fullscreen is not available in this browser.', 'error');
  standardVideoFullscreenScrollY = window.scrollY;
  Promise.resolve(request.call(frame)).catch((error) => {
    standardVideoFullscreenScrollY = null;
    showToast(`Fullscreen not available: ${error.message}`, 'error');
  });
}

// The daf text itself needs no per-tick work any more -- .daf-segment.active
// (set in buildSegmentSpan/renderDafWindow whenever the active segment
// changes) is the whole highlight. Only the two page-image overlays track
// playback position within a segment.
function updateActiveWords(time) {
  updateVilnaOverlay(time);
  updateScanOverlay(time);
  updateVideoOverlay(time);
  // In Reading Mode this is intentionally gentle: the scheduler only moves
  // once the current words and mini-player no longer fit comfortably
  // together, and respects the same manual-scroll cooldown as the text view.
  scheduleReadingVideoFollow(false);
}

function requestedDafLabelFromRef(ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return ref || '';
  return `${parsed.tractate} ${parsed.daf}${parsed.amud}${parsed.variant === 'chazarah' ? ' · Chazarah' : ''}`;
}

function requestedDafLabel() {
  return requestedDafLabelFromRef(state.dafRef);
}

function fullRefFromSearch(params) {
  const ref = params.get('ref');
  if (!ref) return null;
  const wantsChazarah = params.get('variant') === 'chazarah';
  const wantsHebrew = params.get('language') === 'hebrew' || params.get('language') === 'he';
  const wantedMaggid = MAGGIDIM.find((m) => m.marker && m.id === params.get('maggid'));
  let fullRef = ref;
  if (wantsChazarah && !/chazarah/i.test(fullRef)) fullRef += ' (Chazarah Daf)';
  if (wantsHebrew && !/hebrew/i.test(fullRef)) fullRef += ' (Hebrew)';
  if (wantedMaggid && !fullRef.includes(`(${wantedMaggid.marker})`)) fullRef += ` (${wantedMaggid.marker})`;
  return fullRef;
}

// Paint the requested daf before any alignment fetch returns, so the player
// doesn't sit on "No daf loaded" for the whole round trip.
function paintRequestedDafSkeleton(fullRef) {
  const label = requestedDafLabelFromRef(fullRef);
  const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  set('dafTitle', label);
  set('currentRef', `Loading ${label}…`);
  const lecture = $('lectureTitle');
  const generic = ['DafSync Studio', 'Daf Yomi shiur', 'Interactive Daf', 'No daf loaded'];
  if (lecture && (/^(DafSync Studio|Daf Yomi shiur|Interactive Daf|No daf loaded)$/i.test(lecture.textContent.trim())
    || generic.map(T).includes(lecture.textContent.trim()))) lecture.textContent = label;
  const phrase = $('currentPhrase');
  if (phrase) phrase.textContent = '';
  const translation = $('currentTranslation');
  if (translation) { translation.hidden = true; translation.textContent = ''; }
  const empty = document.querySelector('#videoEmpty p');
  if (empty) empty.textContent = `Loading ${label}…`;
  const status = $('vilnaPageStatusText');
  if (status) status.textContent = `Loading the page for ${label}…`;
}

function segmentDafKey(ref) {
  const parsed = parseDafRef(ref);
  return parsed ? `${parsed.tractate} ${parsed.daf}${parsed.amud}` : '';
}

function loadedVilnaDafKey() {
  const map = state.vilnaPageMap;
  if (!map || map.daf == null || !map.amud) return '';
  return segmentDafKey(`${map.tractate || ''} ${map.daf}${map.amud}`);
}

function ownContentStartTime() {
  const wanted = realDafRef(state.dafRef);
  if (!wanted) return null;
  let fallback = null;
  for (const segment of state.segments) {
    if (segmentDafKey(segment.ref) !== wanted) continue;
    if (!segment.estimated) return segment.start;
    if (fallback == null) fallback = segment.start;
  }
  return fallback;
}

function ensureReaderNotes() {
  if ($('readerDafNotes')) return;
  const header = document.querySelector('#dafCard .daf-header, #dafCard .card-heading, #dafCard header') || $('dafCard');
  if (!header) return;
  const wrap = document.createElement('div');
  wrap.id = 'readerDafNotes';
  wrap.className = 'reader-daf-notes';
  wrap.innerHTML = '<p class="reviewing-label" id="reviewingLabel" hidden></p>'
    + '<button type="button" class="skip-to-daf-chip" id="skipToDafChip" hidden></button>'
    + '<p class="not-synced-note" id="notSyncedNote" hidden>Not synced yet</p>';
  // Outside the header, in its own fixed-height row. Toggling the chips
  // inside the header wrapped it onto another line and shifted the daf.
  header.insertAdjacentElement('afterend', wrap);
  $('skipToDafChip')?.addEventListener('click', () => {
    const start = ownContentStartTime();
    if (start == null) return;
    const wanted = realDafRef(state.dafRef);
    const index = state.segments.findIndex((segment) => !segment.estimated && segmentDafKey(segment.ref) === wanted);
    if (index >= 0) activatePhrase(index);
    else seek(start, true);
  });
}

// The review of the previous amud (Bekhorot 44a reviews 43b until 7:28) is
// one span, not a label that exists only while a phrase is the active one.
// Gaps of 7–9s inside that span used to clear "Reviewing …" after 4s.
function reviewAmudAt(time) {
  const wanted = realDafRef(state.dafRef);
  if (!wanted) return '';
  let label = '';
  let labelStart = -1;
  for (const segment of state.segments) {
    if (segment.estimated) continue;
    const start = Number(segment.start);
    if (!Number.isFinite(start) || start > time + 0.05) continue;
    const key = segmentDafKey(segment.ref);
    if (!key || key === wanted) continue;
    if (start >= labelStart) {
      labelStart = start;
      label = key;
    }
  }
  return label;
}

function updateReaderNotes(time, index) {
  ensureReaderNotes();
  const ownStart = ownContentStartTime();
  const inLeadIn = ownStart != null && time + 0.05 < ownStart;
  const active = state.segments[index];
  const requested = requestedDafLabel();
  const anchor = firstRealSegmentStart();
  const inPreAnchor = anchor != null && time < anchor - 0.05;
  const beforeFirst = state.segments.length > 0 && time < state.segments[0].start - 0.05 && index < 0;
  const reviewKey = inLeadIn && !beforeFirst && !inPreAnchor ? reviewAmudAt(time) : '';
  let refText = requested || 'No daf loaded';
  let reviewing = '';
  if (!state.segments.length) refText = state.dafRef ? `Loading ${requested}…` : 'No daf loaded';
  else if (beforeFirst || inPreAnchor) {
    refText = 'Intro';
    state.statusHoldText = refText;
    state.statusHoldUntil = 0;
  } else if (reviewKey) {
    reviewing = `Reviewing ${reviewKey}`;
    refText = reviewing;
    state.statusHoldText = refText;
    state.statusHoldUntil = ownStart;
  } else if (index < 0) {
    // Bekhorot 44a flips this line every second or two (25:24, then 25:25)
    // because phrases end a few seconds before the next one starts. The
    // hold is armed only by the phrase just shown, so a seek into a later
    // silence still reads "Between phrases". A gap inside the review span
    // never reaches this branch — reviewKey stays set until the daf itself.
    refText = state.statusHoldText && time < state.statusHoldUntil
      ? state.statusHoldText
      : 'Between phrases';
  } else {
    // A live shiur's page holds every amud it covers: name the one being read.
    refText = (state.liveCaptions && segmentDafKey(active?.ref)) || requested;
    state.statusHoldText = refText;
    state.statusHoldUntil = (Number(active?.end) || time) + STATUS_GAP_HOLD_S;
  }
  const currentRef = $('currentRef');
  if (currentRef) currentRef.textContent = refText;
  const reviewingLabel = $('reviewingLabel');
  if (reviewingLabel) {
    reviewingLabel.hidden = !reviewing;
    reviewingLabel.textContent = reviewing;
  }
  const chip = $('skipToDafChip');
  const showSkip = Boolean(inLeadIn && ownStart > 0.5);
  if (chip) {
    chip.hidden = !showSkip;
    if (showSkip) {
      chip.textContent = `Skip to ${realDafRef(state.dafRef)} (${formatTime(ownStart)})`;
      // The phone drop-down's daf row shows this shorter label (CSS).
      chip.dataset.short = `Skip to ${formatTime(ownStart)}`;
      chip.dataset.time = formatTime(ownStart);
      chip.setAttribute('aria-label', chip.textContent);
    }
  }
  const toolsHint = $('splitToolsHint');
  if (toolsHint) {
    const showHint = phoneSplitToolsActive() && Boolean(reviewing || showSkip);
    toolsHint.hidden = !showHint;
    toolsHint.title = reviewing || (showSkip ? chip?.textContent || '' : '');
  }
  const note = $('notSyncedNote');
  if (note) {
    const hasReal = state.segments.some((segment) => !segment.estimated);
    note.hidden = !state.segments.length || hasReal;
  }
  if (!state.browseMode && state.dafRef && $('dafTitle')) $('dafTitle').textContent = displayRef(requested);
  const phrase = $('currentPhrase');
  const translation = $('currentTranslation');
  if (!active) {
    if (phrase) phrase.textContent = '';
    if (translation) { translation.hidden = true; translation.textContent = ''; }
  } else {
    if (phrase) phrase.textContent = active.he || '';
    if (translation) {
      if (active.en) { translation.hidden = false; translation.textContent = active.en; }
      else { translation.hidden = true; translation.textContent = ''; }
    }
  }
}

// The daf's own scroller, when it actually scrolls. On a phone in the
// standard layout the daf grows the page, so the only scroller is the
// document — scrollIntoView({block:'center'}) then yanks that page until
// the phrase is centered and the video is gone. A tap on the video must
// not do that. Follow the phrase only inside a pane that already scrolls
// on its own (desktop column, Split).
function dafScrollContainer(node) {
  const dafScroll = $('dafScroll');
  const dafCard = $('dafCard');
  const candidates = [];
  if (dafScroll?.contains(node)) candidates.push(dafScroll);
  if (dafCard?.contains(node)) candidates.push(dafCard);
  for (const el of candidates) {
    const overflow = getComputedStyle(el).overflowY;
    const scrolls = (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay')
      && el.scrollHeight > el.clientHeight + 2;
    if (scrolls) return el;
  }
  return null;
}

function scrollChildIntoScroller(scroller, node, behavior) {
  const scrollerRect = scroller.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const delta = nodeRect.top - scrollerRect.top - (scroller.clientHeight - nodeRect.height) / 2;
  if (Math.abs(delta) < 2) return;
  const top = Math.max(0, scroller.scrollTop + delta);
  if (behavior === 'smooth' && typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top, behavior: 'smooth' });
  } else {
    scroller.scrollTop = top;
  }
}

function scrollActiveIntoView(force) {
  const autoScroll = $('autoScroll');
  if (!autoScroll?.checked) return;
  if (Date.now() - state.lastManualScrollAt < AUTO_SCROLL_RESUME_MS) return;
  const view = document.querySelector('.daf-card')?.getAttribute('data-daf-view');
  const node = view === 'page'
    ? document.querySelector('#vilnaActiveOverlay .vilna-active-rect')
    : document.querySelector(`.daf-segment[data-index="${state.activeIndex}"]`);
  if (!node) return;
  const scroller = dafScrollContainer(node);
  if (!scroller) return;
  state.programmaticScrollUntil = performance.now() + (force ? 80 : 900);
  scrollChildIntoScroller(scroller, node, force ? 'auto' : 'smooth');
}

function updateActiveSegment(force = false, timeOverride = null) {
  // A stream on the air stays a "plain" live daf (no alignment of its own,
  // taps do not seek) while live-captions.js moves the highlight on it.
  if ((state.livePlainDaf && !state.liveCaptions) || state.unsyncedDaf) return;
  const time = timeOverride ?? getCurrentTime();
  let jumpedBack = false;
  let jumpedForward = false;
  if (timeOverride == null) {
    const previous = state.lastObservedTime;
    jumpedBack = previous != null && time < previous - 1;
    jumpedForward = previous != null && time > previous + 2;
    state.lastObservedTime = time;
    // A real rewind (media keys, a seek this page didn't pin) must drop the
    // tap pin so the highlight can follow. The landing of a tap's own seek
    // is also a backward jump — the clock finally reports the earlier
    // target — and that one has to keep the pin, or the 0.4s lead-in falls
    // in the previous phrase's gap and the tap goes idle.
    const pin = state.phrasePin;
    const arrivedAtPin = pin && Math.abs(time - pin.seekTarget) <= 0.5;
    if (jumpedBack && !arrivedAtPin) state.phrasePin = null;
  }
  let index = findSegmentAt(time);
  if (state.phrasePin) {
    const pin = state.phrasePin;
    const segment = state.segments[pin.index];
    const sameSeek = force && timeOverride != null && Math.abs(timeOverride - pin.seekTarget) <= 0.08;
    if (!segment) state.phrasePin = null;
    else if (sameSeek || time < pin.until) index = pin.index;
    else state.phrasePin = null;
  }
  if (timeOverride == null) {
    // A natural playback tick must not follow a tiny backward blip. A real
    // rewind (media keys, a seek the player applied on its own) moves the
    // clock by more than a second and is allowed through. Idle (-1) is also
    // allowed: dimming in a gap is not "moving backward."
    if (!force && !jumpedBack && index !== -1 && state.activeIndex >= 0 && index < state.activeIndex) {
      // A later estimated (or zero-length) row can win the binary search
      // while an earlier real phrase still contains this time. That move
      // is a correction, not the clock jitter this guard is for.
      const chosen = state.segments[index];
      if (!segmentStrictlyCovers(chosen, time)) {
        updateActiveWords(time);
        updateVaaterButtonUi(time);
        return;
      }
    }
  }
  // A seek, or a clock jump the poll didn't take one tick at a time, shows
  // the amud under the playhead immediately. Steady playback waits.
  const turned = noteVilnaFollow(index, time, Boolean(force) || jumpedBack || jumpedForward);
  if (!force && index === state.activeIndex) {
    updateActiveWords(time);
    updateVaaterButtonUi(time);
    updateReaderNotes(time, index);
    if (turned) renderVilnaPage();
    return;
  }
  state.activeIndex = index;
  updateVaaterButtonUi(time);
  const active = state.segments[index];

  renderDafWindow();
  updateActiveWords(time);
  renderVilnaPage();
  document.querySelectorAll('.editor-row').forEach((node, i) => node.classList.toggle('active', i === index));
  updateReaderNotes(time, index);
  if (timeOverride === null) scrollActiveIntoView(force);
}

function applyDuration(duration, resetDefault = true) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  scrubberEls.forEach((el) => { el.max = String(duration); });
  $('duration').textContent = formatTime(duration);
  // MDY's file of another recording, played because YouTube would not load,
  // has already said so in its own words (playFromYouTubeInstead).
  const knownMismatch = Boolean(state.mdyPlayback && state.mdyAcceptMismatch.has(state.mdyPlayback.videoId));
  if (resetDefault && !knownMismatch && state.alignmentDuration > 0 && Math.abs(duration - state.alignmentDuration) > 5) {
    showToast(
      `This video is ${formatTime(duration)} long, but the synced daf was built from a ${formatTime(state.alignmentDuration)} video — ` +
      `they don't match, so the highlighting will be off. Load the exact video that was analyzed.`,
      'error'
    );
  }
  if (resetDefault && state.usingDefaultAlignment) {
    const mappedEnd = state.segments.at(-1)?.end || 0;
    if (Math.abs(mappedEnd - duration) > 1) resetEvenSpacing(true);
  }
  updateTimeline();
}

function updateTimeline() {
  const current = getCurrentTime();
  const duration = getDuration() || Number(scrubber.max) || 0;
  if (duration > 0 && Number(scrubber.max) !== duration) scrubberEls.forEach((el) => { el.max = String(duration); });
  if (!state.seeking) scrubberEls.forEach((el) => { el.value = String(Math.min(current, duration || current)); });
  $('currentTime').textContent = formatTime(current);
  $('duration').textContent = formatTime(duration);
  updateScrubberFill();
  updateActiveSegment();
  // Self-corrects the play/pause icon on every poll tick (this runs every
  // 100ms during YouTube playback -- see startYouTubePoll), independent of
  // whichever discrete event last fired -- a defense-in-depth backstop for
  // the same missed-onStateChange-event risk isPaused() above already
  // reads around directly, so the icon can never drift for more than one
  // tick even in an environment where events are unreliable.
  updatePlayUi();
}

// How much of the video has actually downloaded, 0-1 -- matches YouTube's
// own lighter-gray "buffered ahead of playback" fill, distinct from
// updateScrubberFill's existing accent-colored "played so far" fill below.
// YouTube: getVideoLoadedFraction() is a single 0-1 number already covering
// however much has buffered from the start (its own player never shows
// buffered *behind* the current position either, so this matches that).
// Direct video: HTMLMediaElement.buffered is a TimeRanges set (a browser can
// buffer in several disjoint chunks, e.g. after a seek into an unbuffered
// spot) -- the chunk that actually covers (or, if playback hasn't reached it
// yet, starts at/before) the current time is the one relevant to "how far
// ahead can the reader scrub without waiting," same as what YouTube shows.
function getLoadedFraction() {
  if (state.playerType === 'youtube') {
    return state.youtubeReady ? (Number(state.youtubePlayer.getVideoLoadedFraction?.()) || 0) : 0;
  }
  const duration = htmlVideo.duration;
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const buffered = htmlVideo.buffered;
  const current = htmlVideo.currentTime;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= current && current <= buffered.end(i)) return buffered.end(i) / duration;
  }
  return 0;
}

function updateScrubberFill() {
  const max = Number(scrubber.max) || 1;
  const loadedPercent = Math.min(100, Math.max(0, getLoadedFraction() * 100));
  for (const el of scrubberEls) {
    const playedPercent = Math.min(100, Math.max(0, (Number(el.value) || 0) / max * 100));
    // Buffered can never trail behind played (a player doesn't un-buffer
    // what it's already shown) -- clamps against rounding/staleness between
    // this and the poll/timeupdate tick that last refreshed loadedPercent.
    const bufferedPercent = Math.max(playedPercent, loadedPercent);
    // Painted by the track pseudo-element only (styles.css .scrubber). On the
    // input itself it would fill the whole tall touch box, not the thin bar.
    el.style.setProperty('--scrub-played-f', String(playedPercent / 100));
    el.style.setProperty('--scrub-buffered-f', String(bufferedPercent / 100));
    // Screen readers otherwise announce the raw seconds ("1834.27").
    const valueText = `${formatTime(Number(el.value) || 0)} of ${formatTime(Number(el.max) || 0)}`;
    if (el.getAttribute('aria-valuetext') !== valueText) el.setAttribute('aria-valuetext', valueText);
  }
}

const PLAY_STALL_MS = 8000;
function clearPlayWatchdog() {
  clearTimeout(state.playStallTimer);
  state.playStallTimer = null;
}
function youtubeLiveState() {
  return state.youtubePlayer?.getPlayerState?.() ?? state.youtubeState;
}
// Buffering, cued and unstarted while the reader has asked to play.
function isPlayLoading() {
  if (!state.wantPlaying || state.playerType !== 'youtube') return false;
  return youtubeLiveState() !== 1;
}
function armPlayWatchdog() {
  clearPlayWatchdog();
  state.playStallTimer = setTimeout(() => {
    state.playStallTimer = null;
    if (!state.wantPlaying || state.playerType !== 'youtube') return;
    if (youtubeLiveState() === 1) return;
    if (!state.playRetryUsed) {
      state.playRetryUsed = true;
      const time = getCurrentTime();
      try {
        state.youtubePlayer?.seekTo?.(time, true);
        state.youtubePlayer?.playVideo?.();
      } catch (error) {
        console.warn('[yt] play retry failed', error);
      }
      armPlayWatchdog();
      return;
    }
    state.wantPlaying = false;
    updatePlayUi();
    showToast('Video is slow to start — tap to retry', 'error');
  }, PLAY_STALL_MS);
}
const deferredPlaybackWork = [];
function scheduleNonEssential(fn) {
  let ran = false;
  const attempt = () => {
    if (ran) return;
    if (state.wantPlaying && state.playerType === 'youtube' && youtubeLiveState() !== 1) {
      deferredPlaybackWork.push(attempt);
      return;
    }
    ran = true;
    try { fn(); } catch (error) { console.error(error); }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(attempt, { timeout: 1200 });
  else setTimeout(attempt, 350);
}
function flushDeferredPlaybackWork() {
  const queued = deferredPlaybackWork.splice(0);
  for (const fn of queued) {
    try { fn(); } catch (error) { console.error(error); }
  }
}

let largePlayHiddenLastLogged = null;
function updatePlayUi() {
  const paused = isPaused();
  const loading = isPlayLoading();
  // toggleAttribute, not `.hidden = `: reported directly (and confirmed
  // live in a real browser) that the play/pause icon never actually
  // switched, no matter what isPaused() returned. Root cause -- SVGElement
  // doesn't reliably reflect the `hidden` IDL property back to the actual
  // `hidden` content attribute the way HTMLElement does, so setting
  // `.play-icon`/`.pause-icon`'s own `.hidden` property here silently did
  // nothing to the real DOM attribute the [hidden]{display:none!important}
  // CSS rule keys off -- whichever icon started hidden in the static
  // markup (pause-icon) just stayed hidden forever, regardless of playback
  // state. toggleAttribute operates on the actual attribute directly (it's
  // defined on Element, not HTMLElement-specific reflection), so it works
  // correctly on an <svg> the same as any other element.
  document.querySelectorAll('.play-icon').forEach((el) => { el.toggleAttribute('hidden', !paused || loading); });
  document.querySelectorAll('.pause-icon').forEach((el) => { el.toggleAttribute('hidden', paused || loading); });
  // Reported directly: the big center button only ever worked once, right
  // as a video first began playing -- after that it never came back, and
  // on the rare occasion it did reappear (loading a new video resets it
  // unconditionally, see loadVideoFromUrl/handleVideoFile), clicking it
  // didn't pause anything either. Root cause was this same line's own
  // `getCurrentTime() > 0.15` clause: once playback had moved even a
  // fraction of a second past the very start, this button stayed hidden
  // FOREVER regardless of paused state -- so pausing later never brought
  // it back, and the only time it legitimately reappeared (a fresh video,
  // paused at time 0) it could only ever mean "play", never "pause" (the
  // one time a reader actually saw it, the video was already paused, so
  // there was nothing left to pause). This poll already runs every 100ms
  // during playback (see its caller's own comment), same as the small
  // button's own icon swap right below, so there's no staleness risk in
  // tracking `paused` alone the same way that one already does.
  const largePlayHidden = !state.videoSource || (!paused && !loading);
  if (largePlayHidden !== largePlayHiddenLastLogged) {
    largePlayHiddenLastLogged = largePlayHidden;
    debugPlayLog(`updatePlayUi(): paused=${paused} loading=${loading} videoSource=${Boolean(state.videoSource)} -> largePlay.hidden=${largePlayHidden}`);
  }
  const largePlay = $('largePlay');
  const playButton = $('playButton');
  if (largePlay) {
    largePlay.hidden = largePlayHidden;
    largePlay.classList.toggle('is-loading', loading);
    largePlay.setAttribute('aria-busy', String(loading));
    largePlay.setAttribute('aria-label', loading ? 'Loading video' : 'Play video');
  }
  // On a touchscreen the centre button is the only place a tap plays or
  // pauses, so while the video plays a centre pause button comes and goes
  // with the controls (styles.css shows it on touch devices only).
  const largePause = ensureLargePauseButton();
  if (largePause) largePause.hidden = !state.videoSource || paused || loading;
  if (playButton) {
    playButton.classList.toggle('is-loading', loading);
    playButton.setAttribute('aria-busy', String(loading));
    playButton.setAttribute('aria-label', loading ? 'Loading video' : (paused ? 'Play' : 'Pause'));
  }
  updateVaaterButtonUi();
}

// TEMPORARY diagnostic for the big center play/pause button, reported as
// broken on a real Android Chrome phone (100% reproducible there) but
// working correctly in every scripted/mocked reproduction attempted so
// far, including a faithful YouTube-player mock with the real 100ms poll
// running, in both the normal and Split View layouts. The exact same
// "works in no synthetic test, 100% fails on one real device" shape is
// what the speed control's own three-rounds-of-fixes saga needed a real-
// device diagnostic (then called ?debugtouch=1) to finally pin down -- see
// that history in player-chrome.js/controls-autohide.spec.mjs. This is the
// same idea, as a small on-screen log instead of requiring remote devtools
// access: ?debugplay=1 on the URL shows the last several togglePlay/
// updatePlayUi events directly on screen, so they can be read straight off
// the phone and reported back. Remove once the real cause is found.
const DEBUG_PLAY = new URLSearchParams(location.search).has('debugplay');
function debugPlayLog(line) {
  if (!DEBUG_PLAY) return;
  console.log('[debugplay]', line);
  let panel = document.getElementById('debugPlayPanel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'debugPlayPanel';
    panel.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:99999;max-width:94vw;max-height:40vh;overflow:auto;background:rgba(0,0,0,.85);color:#9f9;font:10px/1.3 monospace;padding:6px;border-radius:6px;white-space:pre-wrap;pointer-events:none;';
    document.body.appendChild(panel);
  }
  const row = document.createElement('div');
  row.textContent = `${new Date().toISOString().slice(11, 23)} ${line}`;
  panel.appendChild(row);
  while (panel.children.length > 40) panel.removeChild(panel.firstChild);
  panel.scrollTop = panel.scrollHeight;
}

// A tap on the video picture. Direct video always toggles. YouTube only
// toggles for a real mouse click, or for a touch that lands while the
// controls are already showing — the first touch only wakes the bar
// (the frame's touchstart listener). A typeless synthetic tap does not
// toggle YouTube: the pinch surfaces used to pause every YouTube video
// because they treated those the same as a finger.
function ensureLargePauseButton() {
  let button = $('largePause');
  if (button) return button;
  const largePlay = $('largePlay');
  if (!largePlay) return null;
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'largePause';
  button.className = 'large-play large-pause';
  button.hidden = true;
  button.setAttribute('aria-label', 'Pause video');
  button.innerHTML = '<svg viewBox="0 0 44 44" aria-hidden="true"><path d="M14 12h6v20h-6zM24 12h6v20h-6z" fill="currentColor"/></svg>';
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePlay();
    showVideoControls();
  });
  largePlay.after(button);
  return button;
}

// A tap on the video picture. With a mouse, a click anywhere plays or
// pauses, as on YouTube's desktop player. With a finger, only the big centre
// button does that: a tap anywhere else on the picture shows the controls,
// or puts them away if they are already up, as on YouTube's phone player.
function handleVideoPictureTap(tap) {
  if (tap?.pointerType === 'mouse') {
    togglePlay();
    return;
  }
  if (tap?.controlsHidden) showVideoControls();
  else hideVideoControls();
}

async function togglePlay() {
  debugPlayLog(`togglePlay() called -- playerType=${state.playerType} youtubeReady=${state.youtubeReady} isPaused()=${isPaused()} wantPlaying=${state.wantPlaying} loading=${isPlayLoading()}`);
  try {
    if (state.playerType === 'youtube') {
      if (!state.youtubeReady) throw new Error('The YouTube player is not ready yet.');
      // A second click while the first play is still buffering cancels it.
      // playVideo() again is a no-op, which is why both Play buttons looked dead.
      if (isPlayLoading()) {
        state.wantPlaying = false;
        clearPlayWatchdog();
        debugPlayLog('cancelling in-flight play');
        state.youtubePlayer.pauseVideo();
      } else if (isPaused()) {
        state.wantPlaying = true;
        pausedFrameSuppressPlay = false;
        pauseAnchor = null;
        state.playRetryUsed = false;
        debugPlayLog('calling youtubePlayer.playVideo()');
        state.youtubePlayer.playVideo();
        armPlayWatchdog();
      } else {
        state.wantPlaying = false;
        clearPlayWatchdog();
        pauseAnchor = getCurrentTime();
        debugPlayLog('calling youtubePlayer.pauseVideo()');
        state.youtubePlayer.pauseVideo();
      }
      updatePlayUi();
    } else if (htmlVideo.paused) {
      state.wantPlaying = true;
      await htmlVideo.play();
      state.wantPlaying = false;
    } else {
      state.wantPlaying = false;
      htmlVideo.pause();
    }
  } catch (error) {
    state.wantPlaying = false;
    clearPlayWatchdog();
    updatePlayUi();
    debugPlayLog(`togglePlay() threw: ${error?.message || error}`);
    // A shiur's own file that would not load says so in plain words (the
    // media element's 'error' handler); the browser's own wording is not for readers.
    if (state.mdyPlayback && error?.name === 'NotSupportedError') {
      if (isLakewoodShiur(state.mdyShiur)) showToast("This shiur didn't load from Lakewood Daf Yomi's server. Try again in a little while.", 'error');
      return;
    }
    showToast(error.message || 'The browser could not play this video.', 'error');
  }
}

// A YouTube seekTo() issued moments after cueVideoById/onReady can be
// silently ignored by the player -- it reports a valid duration (and
// youtubeReady goes true) before it's actually able to honor a seek, so the
// request looks like it worked while the video just keeps playing from
// wherever it naturally started. There's no "seek was actually accepted"
// event on the IFrame API to await instead, so the only way to catch this is
// to check back and retry. Without this, the scrubber/time labels (updated
// optimistically below, on the assumption the seek took) would permanently
// disagree with the real, unmoved video -- exactly what "Continue watching"
// resuming a saved position right after a video loads would trigger.
//
// `generation` guards against a stale retry chain fighting a newer, unrelated
// seek -- e.g. a resume-on-load retry still pending when the reader drags the
// scrubber themselves a moment later. Every fresh top-level call (attempt 0)
// claims a new generation; a retry only fires if nothing newer has started.
//
// 20 attempts (~8s) rather than the original 5 (~2s): a *freshly constructed*
// player cueing its very first video -- the Daf browser's inline video and
// the camera-scan page's deep link both hit exactly this case on every tap,
// not just the occasional "resume where I left off" -- can take meaningfully
// longer than 2 seconds to become seek-ready, especially on a slower
// connection. The old budget gave up silently well within that window,
// which is exactly what "tapping a word just plays from the beginning"
// looked like: not a missing retry, just not enough of it.
let seekGeneration = 0;
let pausedFrameToken = 0;
let pausedFrameTimer = null;
let pausedFrameTarget = null;
// The blip's PLAYING event can arrive after the token is already cleared.
// Treating that late event as a real play is what resumed a paused Vaater.
let pausedFrameSuppressPlay = false;
let pausedFrameLastTarget = null;
// pauseVideo from the unwanted-PLAYING guard can itself report PLAYING
// before the player has stopped. That second event must not pause again.
let suppressingUnwantedPlay = false;
// Time shown when the reader hit pause. YouTube often reports the previous
// keyframe (~1s earlier) once playback stops; a slip that small is put back.
let pauseAnchor = null;
// YouTube often updates currentTime on a paused seekTo without painting the
// new frame. A muted blip of playback is the reliable way to force that
// paint; it is skipped while the reader actually wants the video playing.
// The blip used to run for 250ms from whatever frame was already up, so the
// clock and the highlight stayed on the phrase just left until the player
// caught up on its own.
function finishPausedFrameRefresh(token) {
  if (state.pausedFrameRefresh !== token) return;
  const target = pausedFrameTarget;
  const player = state.youtubePlayer;
  state.pausedFrameRefresh = 0;
  pausedFrameTarget = null;
  clearTimeout(pausedFrameTimer);
  pausedFrameTimer = null;
  if (player && target != null && !state.wantPlaying) {
    const actual = Number(player.getCurrentTime?.()) || 0;
    if (Math.abs(actual - target) > 0.35) player.seekTo?.(target, true);
    // Arm before pause. A PLAYING notification from the blip can land after
    // this token is cleared; the pause handler must not treat it as Play.
    pausedFrameLastTarget = target;
    pausedFrameSuppressPlay = true;
    pauseAnchor = null;
    player.pauseVideo?.();
    // The blip's PLAYING event returns before the bands are touched. Put
    // them back now so a paused seek cannot leave the title up.
    if ($('videoFrame')?.classList.contains('yt-started')) maskYouTubeEdges();
    stopYouTubeAdvanceWatch();
  } else {
    pausedFrameSuppressPlay = false;
  }
  if (player && !state.muted) player.unMute?.();
  if (target != null) {
    armPendingSeek(target);
    paintSeekUi(target);
  }
  updateMuteIcons();
  updatePlayUi();
}
function repaintPausedYouTubeFrame(targetTime) {
  const player = state.youtubePlayer;
  if (!player || state.wantPlaying || state.pausedFrameRefresh) return;
  const live = player.getPlayerState?.();
  if (live === 1 || live === 3) return;
  const token = ++pausedFrameToken;
  state.pausedFrameRefresh = token;
  pausedFrameTarget = targetTime;
  if (!state.muted) player.mute?.();
  player.playVideo?.();
  if (state.pausedFrameRefresh !== token) return;
  clearTimeout(pausedFrameTimer);
  pausedFrameTimer = setTimeout(() => finishPausedFrameRefresh(token), 160);
}
function seekYouTubePlayer(time, allowSeekAhead, attempt = 0, generation = ++seekGeneration) {
  const player = state.youtubePlayer;
  if (!player?.seekTo) return;
  player.seekTo(time, allowSeekAhead);
  // A seek while the shiur is already playing can leave YouTube paused on
  // the old frame, which is what made Vaater look like a no-op at 1.5×.
  // Ask it to keep going from the new time. A paused seek must not do this:
  // that path uses the muted frame blip below instead.
  if (state.wantPlaying && !state.pausedFrameRefresh) {
    try { player.playVideo?.(); } catch { /* already playing */ }
    const rate = Number($('speedSelect')?.value);
    if (rate && rate !== 1) {
      try { player.setPlaybackRate?.(rate); } catch { /* rate list not ready */ }
    }
  }
  if (attempt === 0 && allowSeekAhead) repaintPausedYouTubeFrame(time);
  if (attempt >= 20) return;
  setTimeout(() => {
    if (generation !== seekGeneration) return; // superseded by a newer seek request
    if (state.playerType !== 'youtube' || state.youtubePlayer !== player) return; // moved on since
    const actual = Number(player.getCurrentTime?.()) || 0;
    // A phrase under 2s ahead used to look "landed" while the player was
    // still on the previous jump, so the retry gave up and a rapid second
    // Vaater never moved. Re-issue until the clock is actually there.
    // Buffering that already reports this target is left alone so the
    // retry does not keep restarting a seek that took.
    if (Math.abs(actual - time) > 0.5) seekYouTubePlayer(time, allowSeekAhead, attempt + 1, generation);
  }, 400);
}

// Unlike YouTube's IFrame API (no reliable "ready to seek" event -- see
// seekYouTubePlayer's own comment above), a plain <video> element does have
// one: readyState reaches HAVE_METADATA (1) once seeking is actually honored.
// Setting currentTime before that is silently ignored -- the same "looks
// like it worked, the video just plays from wherever it actually started"
// failure as the YouTube race, just for the direct-video-link path instead
// (loadDirectVideoUrl reassigns src/calls load() without waiting for
// anything, so a seek requested moments later -- e.g. the Daf browser's
// inline video, tapping a word right after the daf/video finish loading --
// routinely lands before metadata's in). `token` is the same kind of guard
// as seekYouTubePlayer's `generation`: if the src changes again (a newer
// video) before this fires, the stale listener must not seek the new video
// to the old target.
let htmlSeekToken = 0;
// A seek the element is given is not always a seek it makes. A reader paused
// R' Bornstein's shiur, left the tab for a few minutes and came back: every tap
// on a word moved the highlight and the audio stayed where it was, though Play
// still played (November 2026). So a seek is checked. If the element is not
// where it was sent, it is sent again; if that fails too, the file is loaded
// afresh and it is sent there once more. A newer seek, a scrub or another
// recording ends the check.
const HTML_SEEK_CHECK_MS = 1500;
const HTML_SEEK_TOLERANCE_SECONDS = 1.5;
const HTML_SEEK_MAX_WAITS = 8;     // checks spent waiting on a seek that is still on its way (buffering)
let htmlSeekCheckTimer = 0;

function htmlSeekLanded(wanted) {
  const now = Number(htmlVideo.currentTime) || 0;
  // Paused, the clock sits on the target; playing, it has moved on from it.
  const played = htmlVideo.paused ? 0
    : ((performance.now() - wanted.sentAt) / 1000) * Math.max(1, Number(htmlVideo.playbackRate) || 1);
  return now >= wanted.time - HTML_SEEK_TOLERANCE_SECONDS && now <= wanted.time + HTML_SEEK_TOLERANCE_SECONDS + played;
}

function sendHtmlSeek(wanted) {
  wanted.sentAt = performance.now();
  if (htmlVideo.readyState >= 1) {
    htmlVideo.currentTime = wanted.time;
  } else if (!wanted.awaitingMetadata) {
    wanted.awaitingMetadata = true;
    const onLoadedMetadata = () => {
      htmlVideo.removeEventListener('loadedmetadata', onLoadedMetadata);
      wanted.awaitingMetadata = false;
      if (wanted.token !== htmlSeekToken) return; // superseded by a newer seek/video since
      wanted.sentAt = performance.now();
      htmlVideo.currentTime = wanted.time;
      if (wanted.resumePlaying) htmlVideo.play().catch(() => {});
    };
    htmlVideo.addEventListener('loadedmetadata', onLoadedMetadata);
  }
  window.clearTimeout(htmlSeekCheckTimer);
  htmlSeekCheckTimer = window.setTimeout(() => checkHtmlSeek(wanted), HTML_SEEK_CHECK_MS);
}

function checkHtmlSeek(wanted) {
  if (wanted.token !== htmlSeekToken || htmlVideo.getAttribute('src') !== wanted.src) return;
  if (htmlSeekLanded(wanted)) return;
  const fetching = htmlVideo.networkState === 2;
  // The file itself is still on its way: sendHtmlSeek's listener seeks when it is here.
  if (htmlVideo.readyState < 1 && fetching) return;
  // Still fetching the place it was sent to: a slow connection, not a seek that went missing.
  if (htmlVideo.seeking && fetching && wanted.waits < HTML_SEEK_MAX_WAITS) {
    wanted.waits += 1;
    htmlSeekCheckTimer = window.setTimeout(() => checkHtmlSeek(wanted), HTML_SEEK_CHECK_MS);
    return;
  }
  if (wanted.tries >= 2) return;
  // Once more as it is; then, or when the element holds nothing at all and is
  // fetching nothing, the file is loaded afresh and it is sent there.
  wanted.tries = htmlVideo.readyState < 1 ? 2 : wanted.tries + 1;
  if (wanted.tries === 2 && wanted.src) {
    wanted.resumePlaying = !htmlVideo.paused;
    const rate = htmlVideo.playbackRate;
    htmlVideo.load();
    htmlVideo.playbackRate = rate;   // .load() puts the rate back to 1
  }
  sendHtmlSeek(wanted);
}

// What ends the check without another seek through seekHtmlVideo: the scrubber
// sets the clock itself, many times a second.
function cancelHtmlSeekCheck() {
  htmlSeekToken += 1;
  window.clearTimeout(htmlSeekCheckTimer);
}

function seekHtmlVideo(time) {
  sendHtmlSeek({
    time, token: ++htmlSeekToken, src: htmlVideo.getAttribute('src'), tries: 0, waits: 0, resumePlaying: false, awaitingMetadata: false,
  });
}

function flushQueuedSeek() {
  const queued = state.queuedSeek;
  if (!queued || !state.youtubeReady || !state.youtubePlayer?.seekTo) return;
  state.queuedSeek = null;
  seekYouTubePlayer(queued.time, queued.allowSeekAhead);
  armPendingSeek(queued.time);
}

function paintSeekUi(time) {
  if (!Number.isFinite(time)) return;
  scrubberEls.forEach((el) => { el.value = String(time); });
  const label = $('currentTime');
  if (label) label.textContent = formatTime(time);
  updateScrubberFill();
  updateActiveSegment(true, time);
  scrollActiveIntoView(true);
}

function seek(time, allowSeekAhead = true) {
  state.seekCount += 1;
  if (time > 0) state.deliberateSeeks += 1;
  // A scrub or a word tap is a new landing. Vaater puts its chain back
  // after this returns, so a rapid second press still sees the phrase end.
  state.vaaterChain = null;
  const max = getDuration() || Number(scrubber.max) || 0;
  const clamped = Math.max(0, Math.min(time, max || time));
  // A tap pins the phrase it landed on, then seeks a fraction early so the
  // opening isn't clipped. That pin's target matches `clamped`; replacing
  // it with findSegmentAt would light the previous phrase. Every other
  // seek (Vaater, ±10s, the scrubber) pins the phrase that actually
  // contains the landing time so a stale paused clock can't keep the old one.
  const pinnedHere = state.phrasePin && Math.abs(clamped - state.phrasePin.seekTarget) <= 0.08;
  if (!pinnedHere) {
    const landing = findSegmentAt(clamped);
    state.phrasePin = landing >= 0
      ? { index: landing, until: pinReleaseTime(landing), seekTarget: clamped }
      : null;
  }
  // Before the player call. The paused-frame blip fires state events
  // synchronously on some players, and those must not paint the old clock.
  armPendingSeek(clamped);
  state.lastObservedTime = clamped;

  if (state.playerType === 'youtube') {
    coverYouTubeSeek();
    if (state.youtubeReady && state.youtubePlayer?.seekTo) seekYouTubePlayer(clamped, allowSeekAhead);
    else state.queuedSeek = { time: clamped, allowSeekAhead };
  } else {
    seekHtmlVideo(clamped);
  }

  paintSeekUi(clamped);
}

// A jump inside a stream that is on the air (live-captions.js: a tap on words
// already read, or back to where the shiur is now). Not seek(): that keeps the
// landing inside the length the player reports, and a stream's length is
// whatever it was the last time the player looked. It also pins a phrase by
// its own start and end, which a live shiur's paragraphs do not have.
function seekLiveStream(time) {
  const target = Math.max(0, Number(time) || 0);
  state.vaaterChain = null;
  state.phrasePin = null;
  state.lastManualScrollAt = 0;
  armPendingSeek(target);
  state.lastObservedTime = target;
  if (state.playerType === 'youtube') {
    coverYouTubeSeek();
    if (state.youtubeReady && state.youtubePlayer?.seekTo) seekYouTubePlayer(target, true);
    else state.queuedSeek = { time: target, allowSeekAhead: true };
  } else {
    seekHtmlVideo(target);
  }
  flashSeekPending();
}

function seekToSegment(index) {
  if (state.liveFollow?.active) return window.dafLiveFollow?.tapSegment(index);
  selectEditingIndex(index);
  activatePhrase(index);
}


function updateMarkTargetUi() {
  const total = state.segments.length;
  const index = Math.min(Math.max(state.editingIndex, 0), Math.max(total - 1, 0));
  state.editingIndex = index;
  const label = $('markTargetLabel');
  if (label) label.textContent = total ? `${index + 1} of ${total}` : 'No phrase';
  renderDafWindow();
  document.querySelectorAll('.editor-row').forEach((node, i) => node.classList.toggle('mark-target-row', i === index));
  updateVilnaMarkTarget();
}

function selectEditingIndex(index) {
  if (!state.segments.length) return;
  state.editingIndex = Math.min(Math.max(Number(index) || 0, 0), state.segments.length - 1);
  updateMarkTargetUi();
}

function markHereAndAdvance() {
  const segment = state.segments[state.editingIndex];
  if (!segment) return showToast('Load a daf before marking timestamps.', 'error');
  const time = Number(getCurrentTime().toFixed(2));
  const index = state.editingIndex;
  segment.start = time;
  if (index > 0) state.segments[index - 1].end = time;
  const nextStart = state.segments[index + 1]?.start;
  if (segment.end <= time) segment.end = nextStart > time ? nextStart : time + 3;
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  state.alignmentStatus = index === state.segments.length - 1 ? 'complete' : 'in-progress';
  updateAlignmentStatus();
  if (index < state.segments.length - 1) state.editingIndex += 1;
  renderDaf();
  saveDraft(true);
  showToast(`Marked phrase ${index + 1} at ${formatTime(time)}${index < state.segments.length - 1 ? ' and advanced.' : '.'}`);
}

// Banks a from-scratch manual phrase sync (no automated engine's guess to
// diff against -- see save-word-sync.mjs) as ground-truth training data:
// the exact (phrase text, real timestamp) pairs the admin hand-defined and
// tapped in. Skipped when voiceCorrectionBaseline is set, since
// bankVoiceCorrection() already banks that case as a correction diff
// instead -- the two shouldn't both fire for the same edit. Only called
// from the explicit "Save draft" click, same reasoning as
// bankVoiceCorrection: each call commits a file to the results branch.
async function bankManualPhraseSync() {
  if (state.voiceCorrectionBaseline) return;
  if (state.usingDefaultAlignment || !state.segments.length) return;
  try {
    const response = await fetch('/api/save-word-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: state.dafRef,
        videoSource: state.videoSource,
        segments: state.segments.map((s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he })),
      }),
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'save failed');
  } catch (error) {
    console.error('Could not bank the manual phrase sync.', error);
  }
}

function setPlaybackRate(rate) {
  if (state.playerType === 'youtube') {
    if (state.youtubeReady) state.youtubePlayer.setPlaybackRate(rate);
  } else {
    htmlVideo.playbackRate = rate;
  }
}

// Captions stay off until the reader turns them on. YouTube's cc_load_policy
// is not enough on its own: automatic captions come back when playback
// starts, so the preference is applied again there. The choice is remembered
// on this device.
const CAPTIONS_STORAGE_KEY = 'dafsync-captions';
// Older builds stored a boolean under these names. None of them mean the
// reader turned captions on. Only the exact string "on" does.
const CAPTION_LEGACY_KEYS = ['dafsync-cc', 'dafsync.captions', 'captions', 'youtube-captions', 'cc'];
function captionsWanted() {
  try {
    for (const key of CAPTION_LEGACY_KEYS) localStorage.removeItem(key);
    const value = localStorage.getItem(CAPTIONS_STORAGE_KEY);
    if (value === 'on') return true;
    if (value != null && value !== 'off') localStorage.removeItem(CAPTIONS_STORAGE_KEY);
    return false;
  } catch { return false; }
}
function updateCaptionsButton() {
  const button = $('captionsButton');
  if (!button) return;
  const on = captionsWanted();
  button.setAttribute('aria-pressed', String(on));
  button.setAttribute('aria-label', on ? 'Captions on' : 'Captions off');
  button.title = on ? 'Captions on' : 'Captions off';
  const stack = button.closest('.pc-stack');
  stack?.classList.toggle('is-on', on);
  const label = stack?.querySelector('.pc-label');
  if (label) label.textContent = on ? 'Captions on' : 'Captions off';
}
function captionTrackChoice(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  return list.find((item) => item?.languageCode === 'en' && item.kind !== 'asr')
    || list.find((item) => /^en/i.test(item?.languageCode || '') && item.kind !== 'asr')
    || list.find((item) => item?.languageCode === 'en')
    || list.find((item) => /^en/i.test(item?.languageCode || ''))
    || list[0]
    || null;
}
let captionApplyToken = 0;
// True once captions have actually been requested this session. The first
// paint stays unload-only: loading the module just to turn captions off is
// what flashed English auto-captions on a fresh open. After the reader has
// turned them on, turning them off has to clear the live track first —
// unload alone leaves the line YouTube put back up in fullscreen.
let captionsEverOn = false;
function applyYouTubeCaptions(player, on) {
  if (!player) return;
  const token = ++captionApplyToken;
  const run = () => {
    if (token !== captionApplyToken) return;
    try {
      if (!on) {
        if (captionsEverOn) {
          try { player.loadModule('captions'); } catch { /* player not ready */ }
          try { player.loadModule('cc'); } catch { /* same module, other name */ }
          try { player.setOption('captions', 'track', {}); } catch { /* module not loaded */ }
        }
        try { player.unloadModule('captions'); } catch { /* already off */ }
        try { player.unloadModule('cc'); } catch { /* already off */ }
        return;
      }
      captionsEverOn = true;
      // MDY uploads usually have only YouTube's automatic English track.
      // The track list is often empty until the module finishes loading, so
      // an English request is sent even when nothing is listed yet, and
      // again once the asr track shows up.
      try { player.loadModule('captions'); } catch { /* player not ready */ }
      try { player.loadModule('cc'); } catch { /* same module, other name */ }
      let tracks = [];
      try { tracks = player.getOption('captions', 'tracklist') || []; } catch { tracks = []; }
      const listed = captionTrackChoice(tracks);
      const choices = [
        listed,
        { languageCode: 'en', kind: 'asr' },
        { languageCode: 'en' },
      ].filter(Boolean);
      for (const track of choices) {
        try { player.setOption('captions', 'track', track); } catch { /* try the next shape */ }
      }
      try { player.setOption('captions', 'reload', true); } catch { /* optional */ }
    } catch { /* captions module unavailable */ }
  };
  run();
  const delays = on ? [400, 900, 1800, 3200] : [400, 900, 1600, 2800];
  for (const delay of delays) {
    window.setTimeout(() => {
      if (token !== captionApplyToken) return;
      if (on !== captionsWanted()) return;
      run();
    }, delay);
  }
}
function applyHtmlCaptions(on) {
  const tracks = htmlVideo?.textTracks;
  if (!tracks) return;
  for (const track of tracks) track.mode = on ? 'showing' : 'disabled';
}
function applyCaptionsPreference() {
  const on = captionsWanted();
  updateCaptionsButton();
  if (state.playerType === 'youtube' && state.youtubeReady) applyYouTubeCaptions(state.youtubePlayer, on);
  else applyHtmlCaptions(on);
}
function setCaptionsEnabled(on) {
  if (on) captionsEverOn = true;
  try { localStorage.setItem(CAPTIONS_STORAGE_KEY, on ? 'on' : 'off'); }
  catch { /* private mode */ }
  applyCaptionsPreference();
}
document.addEventListener('fullscreenchange', () => {
  if (state.playerType === 'youtube' && state.youtubeReady) applyCaptionsPreference();
});
document.addEventListener('webkitfullscreenchange', () => {
  if (state.playerType === 'youtube' && state.youtubeReady) applyCaptionsPreference();
});

// Video-quality selection, YouTube only -- a direct-link <video> has no
// server-side rendition ladder to pick from, so #qualityControl just stays
// hidden for that source. YouTube's own getAvailableQualityLevels() often
// returns an empty list until playback actually starts buffering (see the
// onStateChange/onPlaybackQualityChange calls in ensureYouTubePlayer), so
// this is re-run at each of those points rather than assumed available the
// moment the player's merely ready.
//
// NOT VERIFIABLE FROM HERE: YouTube's setPlaybackQuality is a request, not a
// guarantee -- their own adaptive-bitrate logic can still override it
// depending on buffer/network conditions, a known, documented limitation of
// this API rather than a bug in this wiring. This UI offers the same choice
// YouTube's own (now-hidden) native quality menu did, no more and no less.
function refreshQualityOptions() {
  const control = $('qualityControl');
  const select = $('qualitySelect');
  if (!control || !select) return;
  // MDY's server keeps each shiur in three sizes and as audio alone.
  if (state.mdyPlayback && state.playerType === 'html5' && !isLakewoodShiur(state.mdyShiur)) {
    select.innerHTML = MDY.QUALITIES.map((quality) =>
      `<option value="${quality}"${quality === state.mdyPlayback.quality ? ' selected' : ''}>${MDY.QUALITY_LABELS[quality]}</option>`
    ).join('');
    control.hidden = false;
    return;
  }
  if (state.mdyPlayback || state.playerType !== 'youtube' || !state.youtubeReady || !state.youtubePlayer.getAvailableQualityLevels) {
    control.hidden = true;
    return;
  }
  const levels = state.youtubePlayer.getAvailableQualityLevels();
  if (!levels || !levels.length) {
    control.hidden = true;
    return;
  }
  const labels = {
    highres: 'Highest', hd2160: '2160p', hd1440: '1440p', hd1080: '1080p',
    hd720: '720p', large: '480p', medium: '360p', small: '240p', tiny: '144p', auto: 'Auto'
  };
  const current = state.youtubePlayer.getPlaybackQuality?.();
  select.innerHTML = levels.map((level) =>
    `<option value="${level}"${level === current ? ' selected' : ''}>${labels[level] || level}</option>`
  ).join('');
  control.hidden = false;
}

// Volume: 0-100 either way, matching the sliders -- YouTube's own API is
// already that scale, htmlVideo.volume just needs /100.
function isMuted() {
  if (state.playerType === 'youtube' && state.youtubeReady) return Boolean(state.youtubePlayer.isMuted?.());
  return Boolean(htmlVideo.muted);
}

function updateMuteIcons() {
  const muted = Boolean(state.muted);
  for (const button of muteButtonEls) {
    const volumeIcon = button.querySelector('.volume-icon');
    const mutedIcon = button.querySelector('.muted-icon');
    // toggleAttribute, not `.hidden = ` -- same SVGElement reflection gap
    // fixed in updatePlayUi above; these icons are <svg> too.
    if (volumeIcon) volumeIcon.toggleAttribute('hidden', muted);
    if (mutedIcon) mutedIcon.toggleAttribute('hidden', !muted);
    button.setAttribute('aria-pressed', String(muted));
    button.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  }
}

function setMuted(muted) {
  state.muted = Boolean(muted);
  if (state.playerType === 'youtube') {
    if (state.youtubeReady) { if (state.muted) state.youtubePlayer.mute(); else state.youtubePlayer.unMute(); }
  } else {
    htmlVideo.muted = state.muted;
  }
  updateMuteIcons();
}

function setVolume(volume) {
  const clamped = Math.max(0, Math.min(100, Math.round(volume)));
  if (state.playerType === 'youtube') {
    if (state.youtubeReady) state.youtubePlayer.setVolume(clamped);
  } else {
    htmlVideo.volume = clamped / 100;
  }
  for (const el of volumeSliderEls) el.value = String(clamped);
  // Dragging the level up while muted should audibly unmute -- otherwise
  // moving the slider looks like it did nothing.
  if (clamped > 0 && isMuted()) setMuted(false);
}

// Reflects whatever the active player's own actual volume/mute state is
// (YouTube typically starts at 100, but keeps whatever a reader last set
// within the page's own session; htmlVideo starts at 100/unmuted) into the
// UI -- called once a player actually has a real volume to report, since
// asking a YouTube player that isn't ready yet just throws.
function syncVolumeUi() {
  const volume = state.playerType === 'youtube'
    ? (state.youtubeReady ? Number(state.youtubePlayer.getVolume?.()) : null)
    : Math.round((htmlVideo.volume ?? 1) * 100);
  if (volume != null && Number.isFinite(volume)) {
    for (const el of volumeSliderEls) el.value = String(volume);
  }
  if (state.playerType === 'youtube' && state.youtubeReady) state.muted = Boolean(state.youtubePlayer.isMuted?.());
  else state.muted = Boolean(htmlVideo.muted);
  updateMuteIcons();
}

function resetEvenSpacing(silent = false) {
  if (!state.segments.length) return;
  const duration = getDuration() || Math.max(...state.segments.map((segment) => segment.end), 48);
  const length = duration / state.segments.length;
  state.segments = state.segments.map((segment, index) => ({
    ...segment,
    start: Number((index * length).toFixed(2)),
    end: Number(((index + 1) * length).toFixed(2))
  }));
  renderDaf();
  if (!silent) showToast('Segments reset to even spacing.');
}

// Setting a segment's start time this way (nudging, or "Use current time")
// only ever touches .start, never .end directly -- normalizeSegmentOrder
// already keeps the previous segment's .end chained to match, so a reader
// only ever has to reason about "where does this phrase begin," not two
// separately-editable, secretly-linked numbers for the same boundary (what
// the old start/end input pair actually was, just not obviously so).
function setSegmentStart(index, time) {
  const clamped = Math.max(0, Number(time.toFixed(2)));
  state.segments[index].start = clamped;
  state.segments[index].estimated = false;
  normalizeSegmentOrder(index, 'start');
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  state.alignmentStatus = index === state.segments.length - 1 ? 'complete' : 'in-progress';
  updateAlignmentStatus();
  renderDaf();
  saveDraft(true);
}

// Manual phrase-boundary editing: instead of trusting a backend engine's
// guess at where one phrase ends and the next begins, the admin carves the
// text up themselves by clicking the word a new phrase should start at --
// "full control of selecting individual words," just applied to defining a
// phrase's boundaries rather than syncing single words. Only splits within
// one segment's own text, so a segment's ref/w0/w1 (when known) always stay
// inside their original parent paragraph.
function splitSegmentAtWord(index, wordIndex) {
  const segment = state.segments[index];
  if (!segment) return;
  const words = segment.he.trim().split(/\s+/);
  if (wordIndex <= 0 || wordIndex >= words.length) return; // nothing to split there
  const nextStart = state.segments[index + 1]?.start;
  const placeholderStart = Math.max(segment.start, nextStart != null
    ? (segment.start + nextStart) / 2
    : segment.start + 1);
  const newSegment = {
    id: `${segment.id || 'segment'}-split-${Date.now()}`,
    ref: segment.ref,
    start: Number(placeholderStart.toFixed(2)),
    end: segment.end,
    he: words.slice(wordIndex).join(' '),
    en: '',
    estimated: true,
    w0: segment.w0 != null ? segment.w0 + wordIndex : null,
    w1: segment.w1 != null ? segment.w1 : null
  };
  segment.he = words.slice(0, wordIndex).join(' ');
  segment.end = newSegment.start;
  if (segment.w1 != null) segment.w1 = segment.w0 + wordIndex - 1;
  state.segments.splice(index + 1, 0, newSegment);
  if (state.editingIndex > index) state.editingIndex += 1;
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  renderDaf();
  saveDraft(true);
}

// The inverse: undoing an over-eager split. Only offered between segments
// that share a ref (the same parent paragraph) -- merging across a
// paragraph boundary wouldn't mean anything for w0/w1 or for later
// re-splitting.
function mergeSegmentWithNext(index) {
  const segment = state.segments[index];
  const next = state.segments[index + 1];
  if (!segment || !next || next.ref !== segment.ref) return;
  segment.he = `${segment.he.trim()} ${next.he.trim()}`.trim();
  segment.end = next.end;
  if (segment.w1 != null && next.w1 != null) segment.w1 = next.w1;
  state.segments.splice(index + 1, 1);
  if (state.editingIndex > index + 1) state.editingIndex -= 1;
  else if (state.editingIndex === index + 1) state.editingIndex = index;
  state.activeIndex = Math.min(state.activeIndex, state.segments.length - 1);
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  renderDaf();
  saveDraft(true);
}

function togglePhraseEditMode() {
  state.phraseEditMode = !state.phraseEditMode;
  $('phraseEditModeButton')?.classList.toggle('active', state.phraseEditMode);
  renderEditor();
}

// Turns Vilna-page word clicks from "seek there" into "mark this phrase's
// start at the current playback time" (see markSegmentAtVilnaWord) --
// correcting alignment by clicking the real word on the real page as the
// speaker says it, instead of stepping through the phrase list. Works
// alongside the marking-bar/phrase-list editor, not instead of them: they
// all drive the same state.editingIndex/state.segments, so a correction
// started one way can be finished the other. Only meaningful while looking
// at the page itself (word click targets don't exist in the plain-text
// view), so turning it on switches there; it doesn't switch back off when
// turned off, since an admin may still want the page visible afterward.
function toggleVilnaMarkMode() {
  if (!state.vilnaMarkMode && !state.vilnaPageMap) {
    showToast("This daf's Vilna page hasn't been synced yet -- open the Vilna page tab first.", 'error');
    return;
  }
  state.vilnaMarkMode = !state.vilnaMarkMode;
  $('vilnaMarkModeButton')?.classList.toggle('active', state.vilnaMarkMode);
  $('vilnaMarkModeButton')?.setAttribute('aria-pressed', String(state.vilnaMarkMode));
  $('vilnaPageWrap')?.classList.toggle('mark-mode', state.vilnaMarkMode);
  const saveButton = $('vilnaMarkSaveButton');
  const discardButton = $('vilnaMarkDiscardButton');
  if (saveButton) saveButton.hidden = !state.vilnaMarkMode;
  if (discardButton) discardButton.hidden = !state.vilnaMarkMode;
  if (state.vilnaMarkMode) {
    switchDafView('page');
    checkpointVilnaMarkChanges();
  } else {
    state.vilnaMarkCheckpoint = null;
  }
  updateVilnaMarkTarget();
}

// Snapshot state.segments/editingIndex so discardVilnaMarkChanges() below
// has something to revert to -- taken when mark mode turns on, and again
// every time the admin explicitly saves, so "Discard changes" only ever
// undoes marks made since the last save, not the whole mark-mode session.
function checkpointVilnaMarkChanges() {
  state.vilnaMarkCheckpoint = JSON.stringify({ segments: state.segments, editingIndex: state.editingIndex });
}

function saveVilnaMarkChanges() {
  saveDraft(false);
  bankVoiceCorrection();
  bankManualPhraseSync();
  checkpointVilnaMarkChanges();
}

function discardVilnaMarkChanges() {
  if (!state.vilnaMarkCheckpoint) return;
  if (!confirm('Discard the word-mark corrections made since the last save?')) return;
  const restored = JSON.parse(state.vilnaMarkCheckpoint);
  state.segments = restored.segments;
  state.editingIndex = restored.editingIndex;
  renderDaf(); // also re-runs updateActiveSegment/renderEditor/renderVilnaPage
  updateVilnaMarkTarget();
  updateAlignmentStatus();
  showToast('Discarded changes since the last save.');
}

const NUDGE_STEPS = [-1, -0.1, 0.1, 1];

function renderEditor() {
  editorBody.innerHTML = '';
  state.segments.forEach((segment, index) => {
    const row = document.createElement('div');
    row.className = `editor-row${index === state.activeIndex ? ' active' : ''}${index === state.editingIndex ? ' mark-target-row' : ''}${segment.estimated ? ' estimated' : ''}`;
    const nudgeButtons = NUDGE_STEPS.map((delta) => `
      <button type="button" class="nudge-btn" data-index="${index}" data-delta="${delta}"
        aria-label="Nudge segment ${index + 1}'s start ${delta > 0 ? 'later' : 'earlier'} by ${Math.abs(delta)}s">
        ${delta > 0 ? '+' : '−'}${Math.abs(delta)}
      </button>`).join('');
    // "estimated" segments are ones voice_align.py (or an OCR pass with
    // patchy caption coverage) never actually matched -- they're only here,
    // with a guessed placeholder time, so the daf's full text is still
    // visible and correctable instead of silently missing. The badge is the
    // only thing telling a corrector "this one's a guess, not a real match."
    const badge = segment.estimated
      ? '<span class="editor-estimated-badge" title="Not matched automatically -- this time is only a rough placeholder.">needs review</span>'
      : '';
    // Phrase-edit mode: click any word other than the first to split the
    // phrase there -- the admin decides where phrases begin and end
    // themselves, instead of a fixed word-count/pause-detection splitter
    // deciding it for them.
    const phraseBody = state.phraseEditMode
      ? segment.he.trim().split(/\s+/).map((word, w) => `<span class="split-word${w === 0 ? ' split-word-first' : ''}" data-index="${index}" data-word="${w}" title="${w === 0 ? '' : 'Split the phrase here'}">${escapeHtml(word)}</span>`).join(' ')
      : escapeHtml(segment.he);
    const mergeButton = state.phraseEditMode && index < state.segments.length - 1 && state.segments[index + 1].ref === segment.ref
      ? `<button type="button" class="button secondary small merge-next" data-index="${index}" title="Merge this phrase with the next one">⤒ Merge with next</button>`
      : '';
    row.innerHTML = `
      <span class="editor-row-num">${index + 1}</span>
      <span class="editor-time">
        <span class="editor-time-display" aria-label="Segment ${index + 1} starts at">${formatTimePrecise(segment.start)}</span>
        ${nudgeButtons}
      </span>
      <span class="editor-phrase">${phraseBody}${badge}</span>
      ${mergeButton}
      <button class="button secondary small use-time" data-index="${index}">Use current time</button>`;
    row.addEventListener('click', (event) => {
      if (event.target.closest('button, .split-word')) return;
      selectEditingIndex(index);
    });
    editorBody.appendChild(row);
  });

  editorBody.querySelectorAll('.split-word:not(.split-word-first)').forEach((el) => {
    el.addEventListener('click', (event) => {
      const index = Number(event.currentTarget.dataset.index);
      const wordIndex = Number(event.currentTarget.dataset.word);
      splitSegmentAtWord(index, wordIndex);
    });
  });

  editorBody.querySelectorAll('.merge-next').forEach((button) => {
    button.addEventListener('click', (event) => {
      mergeSegmentWithNext(Number(event.currentTarget.dataset.index));
    });
  });

  editorBody.querySelectorAll('.nudge-btn').forEach((button) => {
    button.addEventListener('click', (event) => {
      const index = Number(event.currentTarget.dataset.index);
      const delta = Number(event.currentTarget.dataset.delta);
      setSegmentStart(index, state.segments[index].start + delta);
    });
  });

  editorBody.querySelectorAll('.use-time').forEach((button) => {
    button.addEventListener('click', (event) => {
      const index = Number(event.currentTarget.dataset.index);
      const time = getCurrentTime();
      setSegmentStart(index, time);
      state.editingIndex = Math.min(index + 1, state.segments.length - 1);
      showToast(`Segment ${index + 1} now begins at ${formatTime(time)}.`);
    });
  });
}

function normalizeSegmentOrder(index, field) {
  const segment = state.segments[index];
  if (segment.end <= segment.start) segment.end = segment.start + 0.1;
  if (field === 'start' && index > 0) state.segments[index - 1].end = segment.start;
  if (field === 'end' && index < state.segments.length - 1) state.segments[index + 1].start = segment.end;
}

// The next daf's recording often opens by reviewing the tail of this one.
// Kept off the first-paint path: the phrase list is already on screen, and
// this only matters once a tap asks for a word this shiur never reaches.
async function attachForwardAlignment(ref, loadedVideoId, voice) {
  const nextRef = nextDafRef(ref);
  const nextLink = nextRef ? await fetchServerVideoLink(nextRef) : null;
  if (state.dafRef !== ref || !nextLink?.videoId || nextLink.videoId === loadedVideoId) return;
  const forward = await fetchAlignmentForVideo(nextLink.videoId, ref, { voice });
  if (state.dafRef !== ref || !forward) return;
  const before = forward.ownContentStart;
  const wordTimeline = before == null
    ? forward.wordTimeline
    : forward.wordTimeline.filter((entry) => entry.start < before);
  const segments = before == null
    ? forward.segments
    : forward.segments.filter((segment) => segment.start < before);
  if (wordTimeline.length || segments.length) {
    state.forwardAlignment = { ref: nextRef, wordTimeline, segments };
  }
}

async function fillLoadedDafText(ref) {
  const activeSegmentBeforeFill = state.segments[state.activeIndex];
  if (!await fillMissingDafText(realDafRef(ref)) || state.dafRef !== ref) return;
  const preservedIndex = activeSegmentBeforeFill
    ? state.segments.indexOf(activeSegmentBeforeFill)
    : -1;
  if (preservedIndex !== -1) state.activeIndex = preservedIndex;
  renderDaf({ forceActiveSegment: preservedIndex === -1 });
}

// state.dafLoads: loads still under way. account-features.js waits for them
// before it sends a shiur back to the reader's place.
async function loadDaf(refOverride = null, options = {}) {
  state.dafLoads += 1;
  try {
    return await loadDafNow(refOverride, options);
  } finally {
    state.dafLoads -= 1;
  }
}

async function loadDafNow(refOverride = null, options = {}) {
  const ref = canonicalDafRef(String(refOverride || $('dafRef').value).trim());
  state.maggid = parseDafRef(ref)?.maggid || null;
  $('dafRef').value = ref;
  syncDafPickerFromRef(ref);
  // Cleared unconditionally so a stale forward-redirect from whatever daf
  // was loaded before this one can never survive into this one -- only
  // the server-alignment branch below (the only one where the redirect
  // makes sense) has a chance to set it back.
  state.forwardAlignment = null;
  // Deliberately not awaited: whether this daf offers a one-click sync is
  // independent of loading its text, and loadDaf returns early down several
  // paths below (already-synced, saved locally) that would otherwise each
  // need their own call.
  refreshQuickSync(ref);
  if (!ref) return showToast('Enter a Sefaria reference first.', 'error');

  // A daf already synced through the Drive/server job is published on
  // GitHub keyed by reference, so check that first -- it works on any
  // device, not just the one that ran the sync. Only fall back to this
  // browser's own saved copy (a manual import, or a locally-synced video
  // that never goes through the server) if the server doesn't have it.
  // Caption-OCR and voice-recognition syncs publish under separate keys
  // (see refKey()) specifically so both can exist for the same daf at
  // once -- fetched together here so the switch UI (updateSyncMethodSwitchUi)
  // knows immediately whether there's a choice to offer, not just whichever
  // one happens to load first.
  const localSaved = loadProjectForRef(ref);
  // Voice is a second full alignment and is absent for most shiurim. It
  // only blocks the first paint when it is the alignment we would actually
  // play; otherwise it loads after the video has had a chance to start.
  const [ocrAlignment, syncSettings, preferredVideoSource] = await Promise.all([
    fetchServerAlignment(ref),
    // Proxied through get-results-file.mjs, same as the autoSyncToggle
    // fetch further down -- see save-settings.mjs for why this lives
    // per-ref inside the same site-wide settings.json rather than its own
    // file. optional=1: a missing settings file is normal.
    fetch(resultsFileUrl('settings.json', true))
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null),
    resolvePreferredVideoSource(ref, localSaved),
  ]);
  const preferredMethodEarly = syncSettings?.preferredSyncMethod?.[ref];
  const voiceNeededNow = preferredMethodEarly === 'voice' || !ocrAlignment;
  const voiceAlignment = voiceNeededNow ? await fetchServerAlignment(ref, { voice: true }) : null;
  state.availableSyncMethods = { ocr: ocrAlignment, voice: voiceAlignment };
  if (!voiceNeededNow) {
    const voiceRef = ref;
    scheduleNonEssential(() => {
      fetchServerAlignment(voiceRef, { voice: true }).then((voice) => {
        if (state.dafRef !== voiceRef) return;
        state.availableSyncMethods.voice = voice;
        updateSyncMethodSwitchUi(voiceRef);
      }).catch((error) => console.error(error));
    });
  }
  state.syncMethodSettings = syncSettings?.preferredSyncMethod || {};
  const preferredMethod = state.syncMethodSettings[ref];
  state.activeSyncMethod =
    (preferredMethod === 'voice' && voiceAlignment) ? 'voice'
    : (preferredMethod === 'ocr' && ocrAlignment) ? 'ocr'
    : (ocrAlignment ? 'ocr' : (voiceAlignment ? 'voice' : null));
  updateSyncMethodSwitchUi(ref);
  // Caption-OCR preferred as the default view when both exist and no admin
  // override says otherwise (see preferredMethod above, and the
  // "Set as default" admin-only control that writes it) -- absent an
  // override, caption-OCR is the more established of the two engines; the
  // reader can always switch to voice recognition from the toggle this
  // just made visible.
  // A livestream is timed only by by-video/<its own id>. by-ref is whatever
  // upload last claimed the daf, and those timestamps are not this recording.
  let serverAlignment = ocrAlignment || voiceAlignment;
  if (preferredVideoSource?.liveBroadcast && preferredVideoSource.videoId) {
    const own = await fetchAlignmentForVideo(preferredVideoSource.videoId, ref, { full: true });
    serverAlignment = own?.videoId === preferredVideoSource.videoId ? own : null;
  } else if (preferredVideoSource?.videoId && serverAlignment?.videoId
      && serverAlignment.videoId !== preferredVideoSource.videoId) {
    // The daf's by-ref alignment belongs to a different recording. Use this
    // video's own file, or none. Never play one video on another's times.
    const own = await fetchAlignmentForVideo(preferredVideoSource.videoId, ref, { full: true });
    serverAlignment = own?.videoId === preferredVideoSource.videoId ? own : null;
  }
  if (preferredVideoSource?.liveUnavailable && preferredVideoSource?.liveBroadcast) {
    serverAlignment = null;
  }
  // A livestream is played with the daf underneath and no word highlight.
  // An alignment that belongs to a different video (the usual case: this
  // daf's by-ref file is still the previous recording, or not written yet)
  // must not be laid on top of the live player.
  state.livePlainDaf = liveBroadcastHidesHighlight(preferredVideoSource, serverAlignment);
  state.unsyncedDaf = false;
  syncLiveBroadcastChrome(preferredVideoSource, state.livePlainDaf);
  if (serverAlignment && !state.livePlainDaf) {
    // The server's own videoSource is never actually playable -- it's
    // just the generic local filename the OCR job used internally
    // (e.g. "job-video.mp4"), not a real YouTube/direct link. Prefer a
    // real link already known for this daf, whether saved on this
    // browser or on another device, over letting that placeholder
    // silently overwrite it.
    // Checked concurrently with the video-source lookup below, not after
    // it -- this only decides whether the NEXT daf's own recording is a
    // *candidate* for the forward-redirect (see seekToVilnaWord); whether
    // it's actually a different recording than this daf's own gets
    // decided once preferredVideoSource is in hand too.
    // An alignment's timestamps are only meaningful against the one recording
    // they were measured from, so if the video about to play isn't that
    // recording, its timestamps are simply wrong here -- every highlight
    // lands somewhere arbitrary rather than merely out of order. That
    // mismatch is exactly what a reader following a shiur through the tail
    // of the previous daf hits: the daf-104 recording covers the end of
    // 103b, but 103b's own by-ref alignment belongs to the daf-103
    // recording. Prefer the alignment measured against whatever is actually
    // playing, and fall back to the by-ref one when that recording never
    // reaches this daf (see fetchAlignmentForVideo).
    let alignmentToLoad = serverAlignment;
    if (preferredVideoSource?.videoId && serverAlignment.videoId
        && preferredVideoSource.videoId !== serverAlignment.videoId) {
      const forThisVideo = await fetchAlignmentForVideo(
        preferredVideoSource.videoId, ref, { voice: state.activeSyncMethod === 'voice' });
      if (forThisVideo) alignmentToLoad = forThisVideo;
    }
    if (preferredVideoSource) alignmentToLoad.videoSource = preferredVideoSource;
    await loadAlignmentData(alignmentToLoad, { dafRefOverride: ref });
    // Next-daf lead-in redirect and the Sefaria gap-fill both need more
    // network after the phrase list is already on screen. Doing them here,
    // before the first paint, is what left "No daf loaded" up for seconds.
    const loadedRef = ref;
    const loadedVideoId = preferredVideoSource?.videoId || null;
    const voice = state.activeSyncMethod === 'voice';
    scheduleNonEssential(() => {
      if (state.dafRef !== loadedRef) return;
      attachForwardAlignment(loadedRef, loadedVideoId, voice).catch((error) => console.error(error));
      fillLoadedDafText(loadedRef).catch((error) => console.error(error));
    });
    // A shiur Lakewood Daf Yomi's server does not have has said so already; that stays up.
    const lakewoodMissing = isLakewoodShiur(state.mdyShiur) && state.mdyShiur.lakewood === null;
    if (!options.silent && !lakewoodMissing) showToast(`Loaded the synced alignment for ${ref} from the server.`);
    return;
  }
  const saved = state.livePlainDaf ? null : loadProjectForRef(ref);
  if (saved && Array.isArray(saved.segments) && saved.segments.length) {
    await loadAlignmentData(saved, { dafRefOverride: ref });
    if (!options.silent) showToast(`Restored the saved sync for ${ref}.`);
    return;
  }
  // Restore a known video link before the text fetch below, not after --
  // it shouldn't depend on Sefaria's fetch succeeding. Already resolved
  // above, alongside the alignment lookup: this browser's saved link
  // first, then the one published for this daf on the server.
  if (preferredVideoSource && !(preferredVideoSource.liveBroadcast && preferredVideoSource.liveUnavailable)) {
    // Explicit [ref] here, not the default (state.segments-derived) covered
    // refs -- at this point in loadDaf(), state.segments/state.dafRef still
    // hold the *previous* daf's data (this one hasn't matched a synced
    // alignment or saved project), so deriving refs from live state would
    // tag the link onto the wrong daf.
    // restoreVideoSource handles and reports its own failures now (see its
    // own comment) -- every caller gets that for free, this one included.
    await restoreVideoSource(preferredVideoSource, [ref]);
  }

  const button = $('loadDafButton');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Loading…';
  try {
    // Sefaria only knows tractate/daf/amud, never the "(Chazarah Daf)"/
    // "(Hebrew)" variant markers `ref` can carry -- sending those through
    // 404s the request outright, which used to break daf-text loading for
    // any chazarah/Hebrew ref that didn't already have a synced alignment
    // cached under by-ref/ (see realDafRef's own comment).
    const sefariaRef = realDafRef(ref);
    const { heRef, paragraphs } = await fetchSefariaParagraphs(sefariaRef);

    state.dafRef = ref;
    resetVilnaFollow(ref);
    state.wordTimeline = [];
    // No sync, so no recording length to hold a video to (the last daf's
    // stayed behind here and warned about a mismatch that was not there).
    state.alignmentDuration = 0;
    const duration = getDuration() || Number(scrubber.max) || 48;
    const length = duration / paragraphs.length;
    state.segments = stabilizeEstimatedSegments(paragraphs.map((paragraph, index) => {
      const words = paragraph.he.trim().split(/\s+/);
      return {
        id: `${ref.replace(/\W+/g, '-').toLowerCase()}-${index + 1}`,
        ref: paragraph.ref,
        start: Number((index * length).toFixed(2)),
        end: Number(((index + 1) * length).toFixed(2)),
        he: paragraph.he,
        en: paragraph.en,
        // Whole-paragraph bounds to start -- splitSegmentAtWord narrows
        // these as the admin carves the paragraph into hand-picked phrases.
        w0: 0,
        w1: words.length - 1,
        estimated: true,
      };
    }));
    state.unsyncedDaf = !state.livePlainDaf && unsyncedDafShown();
    state.activeIndex = (state.livePlainDaf || state.unsyncedDaf) ? -1 : 0;
    state.editingIndex = 0;
    // Reaching this branch at all means there was no real synced alignment
    // to load (checked above, before the Sefaria fetch) -- these segments
    // are always the even-spacing placeholder, guessed from whatever
    // duration happens to be known yet (often just the scrubber's default
    // before a video has loaded). state.usingDefaultAlignment is what tells
    // applyDuration() it's safe to silently re-spread these once the real
    // video duration comes in; leaving it false here (as an unset caller
    // option previously did) meant that correction never ran for any daf
    // without a real alignment, letting the whole placeholder timeline sit
    // compressed into the first ~100 seconds of a much longer video -- the
    // highlight then raced through every segment in that opening stretch
    // and sat frozen on the last one for the rest of playback, dragging
    // auto-scroll along with it.
    state.usingDefaultAlignment = !state.livePlainDaf;
    state.straightPathSync = false;
    state.alignmentStatus = state.livePlainDaf ? 'live' : 'placeholder';
    updateAlignmentStatus();
    $('dafTitle').textContent = displayRef(state.browseMode && state.browsePageRef ? realDafRef(state.browsePageRef) : (heRef || ref));
    renderDaf();
    if (!state.livePlainDaf || preferredVideoSource?.liveStatus !== 'live') seek(0);
    if (!options.silent) {
      showToast(state.livePlainDaf
        ? (preferredVideoSource?.liveStatus === 'live'
          ? 'Live shiur. The daf is below. Words are not highlighted yet.'
          : 'Live recording. Words are not highlighted until the edited shiur is posted.')
        : state.unsyncedDaf
          ? "This shiur isn't synced with the daf yet. The daf is below, without highlighting."
          : `Loaded ${paragraphs.length} text segments from Sefaria.`);
    }
  } catch (error) {
    console.error(error);
    showToast(`Could not load the daf: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function cleanupObjectUrl() {
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }
}

function handleVideoFile(file) {
  if (!file) return;
  cleanupObjectUrl();
  switchPlayerType('html5');
  state.mdyPlayback = null;
  state.mdyShiur = null;
  refreshMdyChrome();
  state.objectUrl = URL.createObjectURL(file);
  state.videoSource = { type: 'local', fileName: file.name, label: 'Local file' };
  refreshTestRuns(null);
  htmlVideo.src = state.objectUrl;
  htmlVideo.load();
  // .load() resets playbackRate to 1 (confirmed against a real <video>
  // element, not documented behaviour anyone would guess) -- without this,
  // a reader who had set e.g. 1.5x kept the select showing "1.5x" while the
  // video itself silently played at 1x underneath, and going back to "1x"
  // from there was a genuine no-op: the select already read "1x" pre-load
  // (its default), so re-picking the same option fires no 'change' event at
  // all and setPlaybackRate never got called. Matches what the YouTube path
  // already does after cueVideoById -- see waitForYouTubeMetadata's caller.
  setPlaybackRate(Number($('speedSelect').value));
  applyCaptionsPreference();
  $('videoFileName').textContent = file.name;
  $('lectureTitle').textContent = file.name.replace(/\.[^.]+$/, '');
  setSourceBadge('Local file');
  $('largePlay').hidden = false;
  showToast('Video loaded locally. Nothing was uploaded.');
}

function extractYouTubeId(input) {
  const trimmed = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') return url.pathname.split('/').filter(Boolean)[0] || null;
  if (!['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) return null;

  if (url.pathname === '/watch') return url.searchParams.get('v');
  const parts = url.pathname.split('/').filter(Boolean);
  if (['embed', 'shorts', 'live', 'v'].includes(parts[0])) return parts[1] || null;
  return url.searchParams.get('v');
}

function validateYouTubeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}

function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (state.youtubeApiPromise) return state.youtubeApiPromise;
  state.youtubeApiPromise = loadYouTubeApiWithRetry();
  return state.youtubeApiPromise;
}

// Reported directly: this script fails to load roughly half the time, not
// just an occasional blip -- same "genuinely flaky, worth retrying" story
// already confirmed and fixed for the YouTube channel-feed fetch in
// trigger-ocr-job.mjs/trigger-voice-job.mjs. Only retries a definite
// script.onerror (network/DNS/blocked failure) -- never the 15s "took too
// long" timeout in attemptLoadYouTubeApi, since that path means a request
// might still be in flight, and starting a second script tag while the
// first could still complete risks the YouTube API's own global
// onYouTubeIframeAPIReady callback firing twice for two overlapping loads.
const YOUTUBE_API_LOAD_ATTEMPTS = 3;
async function loadYouTubeApiWithRetry() {
  let lastError;
  let realAttempts = 0;
  for (let attempt = 1; attempt <= YOUTUBE_API_LOAD_ATTEMPTS; attempt++) {
    try {
      return await attemptLoadYouTubeApi();
    } catch (error) {
      lastError = error;
      realAttempts = attempt;
      if (error.retryable === false || attempt === YOUTUBE_API_LOAD_ATTEMPTS) break;
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  // Don't leave a permanently-rejected promise cached -- state.youtubeApiPromise
  // being truthy short-circuits every future loadYouTubeApi() call straight to
  // it (see above), so without this, one exhausted retry run would silently
  // doom every later attempt for the rest of the page session (reloading a
  // different daf, clicking play again, anything) to instantly re-fail
  // without even trying.
  state.youtubeApiPromise = null;
  // Reported directly: a reader who reaches this point (every real attempt
  // failed with script.onerror, not just one slow 15s timeout) still sees
  // the exact same failure after a full page reload too -- so "reload the
  // page" is actively wrong advice here, not just unhelpful. The same
  // request failing identically every time, immune to a fresh page load,
  // means something durable is blocking youtube.com specifically (an ad-
  // blocker/privacy extension, or network-level content filtering), not a
  // transient blip retrying could ever paper over -- so say that instead.
  if (lastError.retryable !== false && realAttempts >= YOUTUBE_API_LOAD_ATTEMPTS) {
    lastError = new Error(
      `${lastError.message} Your browser or network may be blocking youtube.com -- `
      + 'try disabling an ad-blocker/privacy extension for this site, or a different network.'
    );
  }
  throw lastError;
}

function attemptLoadYouTubeApi() {
  return new Promise((resolve, reject) => {
    const previousCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof previousCallback === 'function') previousCallback();
      resolve(window.YT);
    };

    // A script tag left over from an earlier onerror'd attempt won't retry
    // on its own -- the browser needs a fresh element to actually try
    // fetching it again.
    document.querySelector('script[src="https://www.youtube.com/iframe_api"]')?.remove();
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => reject(new Error('Could not load the YouTube player API.'));
    document.head.appendChild(script);

    setTimeout(() => {
      if (window.YT?.Player) return;
      const error = new Error('The YouTube player took too long to load.');
      error.retryable = false;
      reject(error);
    }, 15000);
  });
}

function youtubeErrorMessage(code) {
  const messages = {
    // Code 2 also fires for a moment on videos that then play fine. The
    // wording used to blame the link itself.
    2: "YouTube couldn't load this video.",
    5: 'This video cannot be played in the HTML5 YouTube player.',
    100: 'This YouTube video was not found or is private.',
    101: 'The owner does not allow this video to be embedded.',
    150: 'The owner does not allow this video to be embedded.'
  };
  return messages[code] || `YouTube player error ${code}.`;
}

function scheduleYouTubeError(code, player, videoId, { reject, resolve, settled }) {
  const message = youtubeErrorMessage(code);
  console.warn('[yt] onError', code, videoId, player?.getPlayerState?.());
  clearTimeout(state.ytErrTimer);
  state.ytErrTimer = setTimeout(() => {
    const live = player?.getPlayerState?.();
    let sameVideo = true;
    try { sameVideo = !player?.getVideoData || player.getVideoData()?.video_id === videoId; } catch { sameVideo = true; }
    // YouTube emits code 2 about 100ms after a successful cue, then re-cues
    // itself (-1 → 5). If playback is actually usable, the toast is a lie.
    if (state.youtubeCueId && state.youtubeCueId !== videoId) return;
    if (sameVideo && [1, 2, 3, 5].includes(live)) {
      if (!settled()) resolve();
      return;
    }
    if ([100, 101, 150].includes(Number(code)) && state.videoSource?.liveBroadcast) {
      state.videoSource = { ...state.videoSource, liveUnavailable: true };
      state.livePlainDaf = true;
      syncLiveBroadcastChrome(state.videoSource, true);
      try { player?.stopVideo?.(); } catch { /* the embed is already dead */ }
    }
    if (!settled()) reject(new Error(message));
    else showToast(message, 'error');
  }, 1500);
}

// The thumbnail covers only the opening. After the first frame, opaque
// bands hide the title row, share and watch-later icons, the logo, and the
// More videos shelf. YouTube keeps that overlay up for about three seconds
// after a play, a seek, or a resume, so the bands stay at least that long
// and also until the playhead is really moving. They drop sooner only when
// nothing just asked YouTube to paint the overlay.
// The bottom-right card (More videos, the logo) and the bottom-left share
// icon autohide with YouTube's controls, later than the title row. Both
// chips go up with the title band — on a seek, a play, a resume, and a
// pause — and stay until playback has been steady for six seconds. They
// are not a deeper crop: the caption line stays in the picture.
const YT_ADVANCE_MS = 300;
const YT_CHROME_HOLD_MS = 3400;
const YT_CORNER_STEADY_MS = 6000;
// While YouTube reports "playing", getCurrentTime() is a guess: the last time
// the player sent plus the time since, up to one second ahead. A picture that
// is stuck (the live edge, the last second of a recording, a weak connection)
// still has a clock that runs and then snaps back. Only progress past that
// second is the video really moving; anything less lifted the title band and
// put it back about twice a second (a phone, December 2026).
const YT_REAL_PROGRESS_S = 1.2;
let ytRevealTimer = null;
let ytCornerFadeTimer = null;
let ytChromeHoldUntil = 0;
let ytChromeHoldAfterPause = false;
function armYouTubeChromeHold() {
  ytChromeHoldUntil = performance.now() + YT_CHROME_HOLD_MS;
}
function youtubeOverlayRisk(now = performance.now()) {
  return now < ytChromeHoldUntil;
}
function ensureYouTubeMask(frame) {
  if (!frame) return;
  let layer = frame.querySelector(':scope > .yt-mask-layer');
  if (!layer) {
    const stranded = frame.querySelector('.yt-mask-layer');
    if (stranded) stranded.remove();
    layer = document.createElement('div');
    layer.className = 'yt-mask-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '<div class="yt-edge yt-edge-top"></div><div class="yt-edge yt-edge-bottom"></div><div class="yt-edge yt-edge-logo"></div><div class="yt-edge yt-edge-share"></div>';
    frame.appendChild(layer);
  } else if (!layer.querySelector('.yt-edge-share')) {
    const share = document.createElement('div');
    share.className = 'yt-edge yt-edge-share';
    layer.appendChild(share);
  }
}
function ensureYouTubeShield() {
  const existing = $('ytShield');
  const frame = $('videoFrame');
  if (existing) {
    if (frame) ensureYouTubeMask(frame);
    return existing;
  }
  if (!frame) return null;
  const shield = document.createElement('div');
  shield.id = 'ytShield';
  shield.className = 'yt-shield';
  shield.setAttribute('aria-hidden', 'true');
  const stage = $('youtubeStage') || $('youtubePlayerHost');
  if (stage) stage.insertAdjacentElement(stage.id === 'youtubeStage' ? 'beforeend' : 'afterend', shield);
  else frame.appendChild(shield);
  ensureYouTubeMask(frame);
  return shield;
}
function setYouTubePoster(videoId) {
  const shield = ensureYouTubeShield();
  if (!shield) return;
  const id = String(videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const youtube = id ? `url("https://i.ytimg.com/vi/${id}/hqdefault.jpg")` : '';
  shield.style.backgroundImage = youtube;
  // An MDY shiur playing from YouTube shows MDY's own picture once it has
  // loaded (filtered devices often block YouTube's); YouTube's stays if
  // MDY's is missing.
  const mdy = state.mdyShiur?.videoId === id ? mdyPictureUrl(state.mdyShiur) : null;
  if (mdy) {
    const picture = new Image();
    picture.onload = () => { if (state.youtubeCueId === id) shield.style.backgroundImage = `url("${mdy}")`; };
    picture.src = mdy;
  }
}
// Opening poster only. Once a frame has been shown, this does not swap
// the picture for the thumbnail.
function cancelYouTubeCornerFade() {
  clearTimeout(ytCornerFadeTimer);
  ytCornerFadeTimer = null;
}
function dropYouTubeCorner(frame) {
  cancelYouTubeCornerFade();
  frame?.classList.remove('yt-corner', 'yt-corner-out');
}
// The chip fades out instead of popping off. A new mask cancels the fade
// so a seek during it cannot remove the corner a moment later.
function releaseYouTubeCorner(frame) {
  if (!frame?.classList.contains('yt-corner') || frame.classList.contains('yt-corner-out')) return;
  frame.classList.add('yt-corner-out');
  cancelYouTubeCornerFade();
  ytCornerFadeTimer = setTimeout(() => {
    ytCornerFadeTimer = null;
    frame.classList.remove('yt-corner', 'yt-corner-out');
  }, 420);
}
function holdYouTubeChrome() {
  clearTimeout(ytRevealTimer);
  ytRevealTimer = null;
  const frame = $('videoFrame');
  if (!frame || frame.classList.contains('yt-started')) return;
  frame.classList.add('yt-hold');
  frame.classList.remove('yt-playing', 'yt-mask');
  dropYouTubeCorner(frame);
}
function maskYouTubeEdges() {
  const frame = $('videoFrame');
  if (!frame?.classList.contains('yt-started')) return;
  ensureYouTubeMask(frame);
  cancelYouTubeCornerFade();
  frame.classList.remove('yt-corner-out');
  frame.classList.add('yt-mask', 'yt-corner', 'yt-playing');
  frame.classList.remove('yt-hold');
}
function stopYouTubeAdvanceWatch() {
  clearTimeout(ytRevealTimer);
  ytRevealTimer = null;
}
function youtubePlayRate() {
  const fromPlayer = Number(state.youtubePlayer?.getPlaybackRate?.());
  if (fromPlayer > 0.2) return fromPlayer;
  const fromUi = Number($('speedSelect')?.value);
  return fromUi > 0.2 ? fromUi : 1;
}
function scheduleYouTubeReveal() {
  const frame = $('videoFrame');
  if (!frame || state.youtubeState !== 1 || !state.wantPlaying) return;
  const uncovered = frame.classList.contains('yt-playing')
    && frame.classList.contains('yt-started')
    && !frame.classList.contains('yt-hold')
    && !frame.classList.contains('yt-mask');
  // A later PLAYING echo during steady playback must not restart the hold.
  // A corner that is already counting down keeps its watch. A corner left
  // up with no watch (the timer was cleared) starts again below.
  if (uncovered && !frame.classList.contains('yt-corner')) return;
  if (uncovered && ytRevealTimer) return;
  stopYouTubeAdvanceWatch();
  const samples = [];
  let seekArrived = false;
  let steadySince = 0;
  // Where the clock stood when this stretch of playback began.
  let progressFrom = null;
  // YouTube paints its title again on a stall, so the band waits out the
  // whole overlay again. A stall that goes on keeps it up without a gap.
  const stalled = () => {
    steadySince = 0;
    progressFrom = null;
    armYouTubeChromeHold();
  };
  const watch = () => {
    ytRevealTimer = null;
    if (!frame.isConnected) return;
    // Pause, or a seek that has not resumed. Leave the bands where they are.
    if (state.youtubeState !== 1 || !state.wantPlaying) return;
    // First play included: the picture comes out under the bands. A bare
    // iframe here is the title, the share icon, and More videos. Re-assert
    // every tick so a seek jump cannot uncover that chrome early.
    ensureYouTubeMask(frame);
    frame.classList.add('yt-started', 'yt-playing', 'yt-corner');
    frame.classList.remove('yt-hold');
    const pending = state.pendingSeek;
    const time = readPlayerTime();
    const t = performance.now();
    if (pending && Math.abs(time - pending.time) <= 0.45) seekArrived = true;
    // The clock is still on the phrase just left. Counting that motion
    // lifted the bands before the word-tap seek had landed, which is the
    // flash of YouTube's title on a desktop daf click. Once the new time
    // has shown up, later motion is playback and must not re-arm this hold.
    if (!seekArrived && pending && t - pending.issuedAt < 2000 && Math.abs(time - pending.time) > 0.45) {
      samples.length = 0;
      steadySince = 0;
      progressFrom = null;
      frame.classList.add('yt-mask');
      ytRevealTimer = setTimeout(watch, 50);
      return;
    }
    const prev = samples[samples.length - 1];
    const wall = prev ? Math.max(0.05, (t - prev.t) / 1000) : 0.05;
    const rate = youtubePlayRate();
    // A seek steps the clock once. That step is not the playhead advancing.
    if (prev && Math.abs(time - prev.time) > Math.max(0.35, wall * rate * 3 + 0.05)) {
      samples.length = 0;
      stalled();
    }
    samples.push({ t, time });
    if (progressFrom == null) progressFrom = time;
    while (samples.length && t - samples[0].t > 480) samples.shift();
    const first = samples[0];
    const last = samples[samples.length - 1];
    const mid = samples[Math.floor(samples.length / 2)];
    const span = last && first ? last.t - first.t : 0;
    const moved = last && first ? last.time - first.time : 0;
    const expected = (span / 1000) * rate;
    const moving = last && first && mid
      && span >= YT_ADVANCE_MS
      && moved > Math.max(0.04, expected * 0.45)
      && moved < expected * 2.5 + 0.12
      && last.time > mid.time + Math.max(0.015, expected * 0.15)
      && mid.time >= first.time - 0.02;
    // Bands cover the title through YouTube's short overlay. The corner
    // stays until the playhead has been moving smoothly for 6s, which is
    // when the bottom-right card autohides. A jump or a stall starts that
    // stretch over.
    if (!moving) {
      // Too few samples yet is not a stall, only a stretch just beginning.
      if (span >= YT_ADVANCE_MS) stalled();
      steadySince = 0;
      frame.classList.add('yt-mask');
      ytRevealTimer = setTimeout(watch, 50);
      return;
    }
    if (!steadySince) steadySince = first.t;
    const covered = youtubeOverlayRisk(t) || time - progressFrom < YT_REAL_PROGRESS_S;
    frame.classList.toggle('yt-mask', covered);
    if (t - steadySince >= YT_CORNER_STEADY_MS && !covered) {
      frame.classList.remove('yt-hold', 'yt-mask');
      releaseYouTubeCorner(frame);
      return;
    }
    ytRevealTimer = setTimeout(watch, 50);
  };
  ytRevealTimer = setTimeout(watch, 0);
}
// Word taps, Vaater, and the scrubber all come through here. After the
// first frame, cover the chrome YouTube flashes on a jump without putting
// the thumbnail back. A seek that is already playing starts the short
// lift; buffering cancels it until PLAYING.
function coverYouTubeSeek() {
  if (state.playerType !== 'youtube') return;
  const frame = $('videoFrame');
  if (!frame?.classList.contains('yt-started')) return;
  // Word taps, Vaater, and the scrubber all restart the overlay hold.
  // YouTube paints the title again on the jump.
  armYouTubeChromeHold();
  maskYouTubeEdges();
  // A paused seek, including the frame-refresh blip, keeps the bands up.
  // Only a shiur the reader actually has playing may start the lift, and
  // that lift waits out the overlay and a real playhead.
  if (state.youtubeState === 1 && state.wantPlaying) scheduleYouTubeReveal();
  else stopYouTubeAdvanceWatch();
}

async function ensureYouTubePlayer(videoId) {
  await loadYouTubeApi();
  state.youtubeCueId = videoId;
  // Cover first, then reveal the host. Unhiding the iframe before the
  // poster is in the DOM is the flash of YouTube's title bar on load.
  cancelYouTubeCornerFade();
  $('videoFrame')?.classList.remove('yt-started', 'yt-playing', 'yt-mask', 'yt-corner', 'yt-corner-out');
  holdYouTubeChrome();
  setYouTubePoster(videoId);
  switchPlayerType('youtube');

  if (!state.youtubePlayer) {
    await new Promise((resolve, reject) => {
      const playerVars = {
        playsinline: 1,
        rel: 0,
        // YouTube's own control bar (scrubber, play, volume, quality gear,
        // fullscreen, captions) is replaced entirely by this app's own
        // .player-controls bar, now docked directly onto the video frame --
        // see the HTML comment on .video-frame in each page that embeds this
        // player. Every one of those YouTube-native controls has a rebuilt
        // equivalent here driven through this same IFrame API (seek/play via
        // seekYouTubePlayer &c., setVolume/setMuted, setPlaybackRate,
        // setPlaybackQuality via refreshQualityOptions, and our own
        // fullscreenButton), so nothing YouTube's bar offered is actually
        // lost by turning it off.
        controls: 0,
        enablejsapi: 1,
        // YouTube's own keyboard shortcuts (arrows, m, the number keys)
        // seek and mute inside the iframe, bypassing seek() — so the
        // highlight never heard about the rewind. Our document keydown
        // handler is the keyboard surface; the iframe should stay out of it.
        disablekb: 1,
        // YouTube's own fullscreen button only fullscreens the iframe itself,
        // leaving the Vilna page overlay (a sibling element) behind -- our
        // own fullscreen button (below) fullscreens the whole video-frame
        // container instead, so it covers both.
        fs: 0,
        // Captions start off. cc_load_policy 0 asks YouTube not to show
        // them; applyCaptionsPreference() also unloads the captions module
        // because automatic captions otherwise come back when playback
        // starts. The CC button can turn them on later.
        cc_load_policy: 0,
        iv_load_policy: 3,
        // Drops the big YouTube logo in the control bar. The poster covers
        // the opening only. After the first frame, pause and seek keep
        // the picture and mask the title row, More videos strip, and logo.
        modestbranding: 1
      };
      if (location.protocol === 'http:' || location.protocol === 'https:') playerVars.origin = location.origin;

      // videoId is deliberately left out of the constructor -- passing it
      // there makes the IFrame API start playback the instant the player is
      // ready regardless of the autoplay playerVar (a well-known API quirk),
      // which is exactly what turned "pick a daf reference that already has
      // a known video" into "and now it's playing, unasked". cueVideoById
      // in onReady loads the same video without starting it, matching the
      // already-has-a-player branch below.
      let playerSettled = false;
      const settled = () => playerSettled;
      const settleResolve = () => { if (!playerSettled) { playerSettled = true; resolve(); } };
      const settleReject = (error) => { if (!playerSettled) { playerSettled = true; reject(error); } };
      state.youtubePlayer = new window.YT.Player('youtubePlayer', {
        width: '100%',
        height: '100%',
        playerVars,
        events: {
          onReady: (event) => {
            state.youtubeReady = true;
            event.target.cueVideoById(videoId);
            state.youtubeState = 5;
            flushQueuedSeek();
            startPausedDriftWatch();
            syncVolumeUi();
            showVideoControls();
            applyCaptionsPreference();
            settleResolve();
          },
          onStateChange: (event) => {
            const nudgingFrame = Boolean(state.pausedFrameRefresh);
            state.youtubeState = event.data;
            // A paused-seek repaint briefly reports "playing" before the
            // new frame has even seeked. Running the highlight off that
            // event used the pre-seek clock, which expired the tap pin and
            // left the previous phrase lit.
            if (nudgingFrame) {
              // Playing means a frame is up. Freeze it on the requested
              // time instead of letting the blip run on the old clock.
              if (event.data === 1) finishPausedFrameRefresh(state.pausedFrameRefresh);
              return;
            }
            if (event.data === 1 && pausedFrameSuppressPlay) {
              pausedFrameSuppressPlay = false;
              if (!state.wantPlaying) {
                const hold = pausedFrameLastTarget;
                const actual = Number(event.target?.getCurrentTime?.()) || 0;
                if (hold != null && Math.abs(actual - hold) > 0.35) {
                  try { event.target?.seekTo?.(hold, true); } catch { /* player gone */ }
                  armPendingSeek(hold);
                  paintSeekUi(hold);
                }
                try { event.target?.pauseVideo?.(); } catch { /* already paused */ }
                if ($('videoFrame')?.classList.contains('yt-started')) maskYouTubeEdges();
                else holdYouTubeChrome();
                stopYouTubeAdvanceWatch();
                return;
              }
            }
            if (event.data === 2 && state.wantPlaying && state.pendingSeek && performance.now() - state.pendingSeek.issuedAt < 1600) {
              // A seek while playback is running reports PAUSED for a
              // moment. That is not the reader pausing. Treating it as one
              // made the following PLAYING event stop the shiur, so Vaater
              // and a scrub looked like they never moved the clock.
              // Keep the edge mask over the chrome that flash shows, and
              // don't lift it until playback is actually running again.
              maskYouTubeEdges();
              clearTimeout(ytRevealTimer);
              ytRevealTimer = null;
              updatePlayUi();
              return;
            }
            if (event.data === 1 && !state.wantPlaying) {
              // A pause puts the clock back with seekTo, and a paused-frame
              // repaint calls playVideo. Both report PLAYING. Treating that
              // as the reader pressing Play is what started the shiur again
              // a moment after they paused it.
              if (!suppressingUnwantedPlay) {
                suppressingUnwantedPlay = true;
                try { event.target?.pauseVideo?.(); } catch { /* already paused */ }
                suppressingUnwantedPlay = false;
              }
              if ($('videoFrame')?.classList.contains('yt-started')) maskYouTubeEdges();
              else holdYouTubeChrome();
              updatePlayUi();
              return;
            }
            if (event.data === 1) {
              state.wantPlaying = true;
              state.playRetryUsed = false;
              clearPlayWatchdog();
              flushDeferredPlaybackWork();
              const playingFrame = $('videoFrame');
              const firstPlay = !playingFrame?.classList.contains('yt-started')
                || playingFrame.classList.contains('yt-hold');
              // A resume and the first Play ask YouTube for the title row.
              // A later PLAYING echo during a seek does not restart it;
              // coverYouTubeSeek already did.
              if (ytChromeHoldAfterPause || firstPlay) armYouTubeChromeHold();
              ytChromeHoldAfterPause = false;
              // The chips have to be up on the same turn as Play. Waiting
              // for the reveal watch left the More videos card bare for
              // the first frames of a resume.
              if (playingFrame?.classList.contains('yt-started')) maskYouTubeEdges();
              scheduleYouTubeReveal();
            } else if (event.data === 5 || event.data === -1) {
              if ($('videoFrame')?.classList.contains('yt-started')) maskYouTubeEdges();
            } else if (event.data === 3) {
              const frame = $('videoFrame');
              // Buffering after the picture is up is the seek flash: title,
              // share, logo, and the More videos row. Mask the edges and
              // hold them until PLAYING. The opening poster stays up on
              // its own and is not swapped in here.
              if (frame?.classList.contains('yt-started') && state.wantPlaying) {
                // A stuck stream goes back and forth between buffering and
                // playing: the band stays until it has really played on.
                armYouTubeChromeHold();
                maskYouTubeEdges();
                clearTimeout(ytRevealTimer);
                ytRevealTimer = null;
              } else if (frame?.classList.contains('yt-hold')) {
                clearTimeout(ytRevealTimer);
                ytRevealTimer = null;
              }
            } else if (event.data === 2) {
              state.wantPlaying = false;
              ytChromeHoldAfterPause = true;
              stopYouTubeAdvanceWatch();
              // Paused chrome comes back on the frozen frame. Cover the
              // edges only. The frame itself stays; the poster does not.
              if ($('videoFrame')?.classList.contains('yt-started')) maskYouTubeEdges();
              else holdYouTubeChrome();
              clearPlayWatchdog();
              const anchor = pauseAnchor;
              pauseAnchor = null;
              if (anchor != null) {
                const actual = Number(event.target?.getCurrentTime?.()) || 0;
                const slip = anchor - actual;
                // A real rewind (scrub, media key, Vaater) moves much further
                // than one keyframe. Only a sub-1.5s backward step on the
                // pause itself is put back, so 3:48 does not become 3:47.
                if (slip > 0.25 && slip < 1.5) {
                  try { event.target?.seekTo?.(anchor, true); } catch { /* player gone */ }
                  armPendingSeek(anchor);
                  paintSeekUi(anchor);
                }
              }
            }
            updatePlayUi();
            updateVaaterButtonUi();
            if (event.data === 1 && !document.hidden) startYouTubePoll();
            else stopYouTubePoll();
            updateTimeline();
            const duration = getDuration();
            if (duration > 0) applyDuration(duration);
            // getAvailableQualityLevels() often reports nothing until the
            // player has actually started buffering a video -- state 3
            // (buffering) or 1 (playing) is the first reliable point real
            // levels show up, not onReady (see refreshQualityOptions).
            if (event.data === 3 || event.data === 1) refreshQualityOptions();
            // Automatic captions come back when the video starts, and again
            // when it buffers or enters fullscreen. Re-apply the reader's
            // saved choice (off, unless they turned them on).
            if (event.data === 1 || event.data === 3 || event.data === 5) applyCaptionsPreference();
          },
          onPlaybackQualityChange: () => refreshQualityOptions(),
          onError: (event) => {
            scheduleYouTubeError(event.data, event.target, videoId, {
              reject: settleReject,
              resolve: settleResolve,
              settled,
            });
          }
        }
      });
    });
  } else {
    state.youtubePlayer.cueVideoById(videoId);
    state.youtubeState = 5;
    cancelYouTubeCornerFade();
    $('videoFrame')?.classList.remove('yt-started', 'yt-playing', 'yt-mask', 'yt-corner', 'yt-corner-out');
    holdYouTubeChrome();
    setYouTubePoster(videoId);
    flushQueuedSeek();
    showVideoControls();
  }

  setPlaybackRate(Number($('speedSelect').value));
  applyCaptionsPreference();
  waitForYouTubeMetadata();
}

function waitForYouTubeMetadata() {
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    const duration = getDuration();
    if (duration > 0) {
      clearInterval(timer);
      applyDuration(duration);
    } else if (attempts >= 80) {
      clearInterval(timer);
    }
  }, 125);
}

function startYouTubePoll() {
  if (state.youtubePolling) return;
  state.youtubePolling = true;
  let last = 0;
  const tick = (now) => {
    if (!state.youtubePolling) return;
    if (document.hidden || state.playerType !== 'youtube' || isPaused()) {
      state.youtubePolling = false;
      state.youtubePollTimer = null;
      return;
    }
    state.youtubePollTimer = requestAnimationFrame(tick);
    if (now - last < 100) return;
    last = now;
    updateTimeline();
  };
  state.youtubePollTimer = requestAnimationFrame(tick);
}

function stopYouTubePoll() {
  state.youtubePolling = false;
  if (state.youtubePollTimer) cancelAnimationFrame(state.youtubePollTimer);
  state.youtubePollTimer = null;
}

// While paused the playback poll is stopped. A slow check still notices a
// seek the player applied on its own (headset / media keys) so the highlight
// can follow without a 100ms loop running the whole time.
function startPausedDriftWatch() {
  if (state.youtubeDriftTimer) return;
  state.youtubeDriftTimer = setInterval(() => {
    if (document.hidden || state.playerType !== 'youtube' || !isPaused()) return;
    const time = readPlayerTime();
    const pending = state.pendingSeek && performance.now() - state.pendingSeek.issuedAt < 2500;
    const moved = state.lastObservedTime != null && Math.abs(time - state.lastObservedTime) > 0.5;
    if (pending || moved) updateTimeline();
  }, 500);
}

// ---------------------------------------------------------------------------
// MDY's own server. Many readers learn on filtered devices that block YouTube.
// Mercaz Daf Yomi keeps every shiur as plain files on its own server too (see
// mdy-files.js), so an MDY shiur plays from there by default and YouTube is
// the fallback: when the file is not there, or is a different recording from
// the one the daf was synced to. A reader can choose YouTube instead (the
// "Play from" control in the player's settings, or their profile).
// ---------------------------------------------------------------------------
const MDY = window.MdyFiles || null;

function readStoredValue(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeStoredValue(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode */ }
}

// MDY's server, always, for an MDY shiur (YouTube only as the automatic
// fallback below). The one exception is a value stored on this device under
// MDY.SOURCE_STORAGE_KEY -- there is no control for it any more; the test
// harness uses it to keep the older specs on their YouTube stand-ins.
function preferredPlaybackSource() {
  if (!MDY) return 'youtube';
  return MDY.normalizeSource(readStoredValue(MDY.SOURCE_STORAGE_KEY));
}

function preferredMdyQuality() {
  const connection = navigator.connection || {};
  return MDY.defaultQuality({
    saved: readStoredValue(MDY.QUALITY_STORAGE_KEY),
    narrowScreen: Boolean(window.matchMedia?.('(max-width: 760px)')?.matches),
    saveData: Boolean(connection.saveData),
    slowConnection: /(^|-)2g$/.test(connection.effectiveType || ''),
  });
}

// MDY's picture of the shiur, resized by Netlify's image service and sent
// from dafsync.com (MDY's originals are 1280x720 PNGs of over a megabyte;
// netlify.toml allows MDY's server as a source).
function mdyPictureUrl(shiur, width = 960) {
  if (isLakewoodShiur(shiur)) return LAKEWOOD_PICTURE;
  const original = shiur && MDY ? MDY.posterUrl(shiur.parsed, shiur.options) : null;
  return original ? `/.netlify/images?url=${encodeURIComponent(original)}&w=${width}&fm=webp&q=75` : null;
}

// R' Sruly Bornstein's shiurim play from Lakewood Daf Yomi's own server, never
// from YouTube: they publish each daf's shiur as an mp3 through their app's
// podcast feed (shared/lakewood-feed.mjs). It is audio only -- the feed has no
// video -- so his shiur plays in the audio bar. The address has a number only
// the feed knows, so /api/lakewood-audio looks it up (lakewoodAudioFor).
// His picture, shown for every one of his shiurim (index.html and seo-pages.mjs too).
const LAKEWOOD_PICTURE = '/assets/maggidim/bornstein-v1.jpg';
const lakewoodLookups = new Map();
function isLakewoodShiur(shiur) {
  return shiur?.provider === 'lakewood';
}
// { url, seconds, title } for the daf, or null when their server has none.
function lakewoodAudioFor(parsed) {
  const key = `${parsed.tractate}|${parsed.daf}`;
  if (!lakewoodLookups.has(key)) {
    const query = new URLSearchParams({ tractate: parsed.tractate, daf: String(parsed.daf) });
    lakewoodLookups.set(key, fetch(`/api/lakewood-audio?${query}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((found) => (found?.url ? found : null))
      .catch(() => {
        lakewoodLookups.delete(key);
        return null;
      }));
  }
  return lakewoodLookups.get(key);
}

// The shiur a YouTube source is, when it can play from the maggid's own server
// (MDY's, or Lakewood Daf Yomi's for R' Bornstein), or null (another maggid, a
// livestream, MDY not loaded).
function mdyShiurFor(ref, label, extras) {
  const parsed = parseDafRef(ref);
  if (!parsed) return null;
  const options = { title: label || '', liveBroadcast: Boolean(extras?.liveBroadcast) };
  if (parsed.maggid === 'bornstein') return { parsed, options, provider: 'lakewood' };
  if (!MDY) return null;
  return MDY.shiurFolder(parsed, options) ? { parsed, options } : null;
}

// The address of the shiur's own file in one quality, or null.
function ownFileUrl(shiur, quality) {
  if (!shiur) return null;
  if (isLakewoodShiur(shiur)) return quality === 'audio' ? shiur.lakewood?.url || null : null;
  return MDY ? MDY.fileUrl(shiur.parsed, { ...shiur.options, quality }) : null;
}

// Puts MDY's file for the shiur on screen into the <video>. resumeAt/resume
// carry the reader's place across a change of quality or of source.
function playMdyFile({ quality = preferredMdyQuality(), resumeAt = null, resume = false } = {}) {
  const shiur = state.mdyShiur;
  if (!shiur) return;
  if (isLakewoodShiur(shiur)) quality = 'audio';
  const url = ownFileUrl(shiur, quality);
  if (!url) return;
  // The sync's own recording length, when the alignment loaded is this daf's.
  // A daf with no sync yet (loadDaf restores its video before state.dafRef
  // moves to it) has nothing to compare against.
  const expected = state.dafRef && refKey(state.dafRef) === refKey(shiur.ref) ? state.alignmentDuration : 0;
  switchPlayerType('html5');
  $('videoFrame')?.classList.remove('yt-started', 'yt-playing', 'yt-mask', 'yt-corner', 'yt-corner-out');
  const same = state.mdyPlayback?.url === url && htmlVideo.getAttribute('src') === url;
  state.mdyPlayback = {
    url, quality, videoId: shiur.videoId, ref: shiur.ref, expected,
    checked: same ? state.mdyPlayback.checked : false,
  };
  if (!same) {
    htmlVideo.poster = mdyPictureUrl(shiur) || '';
    htmlVideo.src = url;
    htmlVideo.load();
    // .load() resets the rate to 1 -- see handleVideoFile.
    setPlaybackRate(Number($('speedSelect').value));
  }
  $('largePlay').hidden = false;
  showVideoControls();
  if (resumeAt != null && resumeAt > 0) seek(resumeAt);
  if (resume) htmlVideo.play().catch(() => updatePlayUi());
  refreshQualityOptions();
  refreshMdyChrome();
}

// Checked once the file's length is known: a file that is a different
// recording from the sync's would put every highlight in the wrong place.
// Returns true when it turned the file away.
function turnAwayMismatchedMdyFile() {
  const playback = state.mdyPlayback;
  if (!playback || playback.checked) return false;
  playback.checked = true;
  if (state.mdyAcceptMismatch.has(playback.videoId)) return false;
  if (MDY.sameRecording(htmlVideo.duration, playback.expected)) return false;
  if (isLakewoodShiur(state.mdyShiur)) {
    state.mdyAcceptMismatch.add(playback.videoId);
    showToast("Lakewood Daf Yomi's recording of this shiur is a different length from the one the daf is synced to, "
      + 'so the highlighted words may be off.', 'error');
    return false;
  }
  playFromYouTubeInstead('different');
  return true;
}

// Falls back from MDY's file to the YouTube video, keeping the reader's place.
// reason: 'missing' (MDY's server has no such file) or 'different' (it is
// another recording). If YouTube will not load either, a different recording
// still plays from MDY's server -- the shiur with the highlight off beats no
// shiur at all.
async function playFromYouTubeInstead(reason) {
  const playback = state.mdyPlayback;
  if (!playback) return;
  state.mdyTurnedAway.set(playback.videoId, reason);
  const at = Number(htmlVideo.currentTime) || 0;
  const wasPlaying = !htmlVideo.paused;
  htmlVideo.pause();
  htmlVideo.removeAttribute('src');
  htmlVideo.removeAttribute('poster');
  htmlVideo.load();
  state.mdyPlayback = null;
  try {
    await ensureYouTubePlayer(playback.videoId);
    setSourceBadge('YouTube');
    if (at > 1) seek(at);
    if (wasPlaying && isPaused()) togglePlay();
    showToast(reason === 'different'
      ? "MDY's copy of this shiur is a different recording from the one the daf is synced to, so it is playing from YouTube."
      : "This shiur isn't on MDY's server, so it is playing from YouTube.");
  } catch (error) {
    console.error(error);
    if (reason === 'different' && state.mdyShiur?.videoId === playback.videoId) {
      state.mdyTurnedAway.delete(playback.videoId);
      state.mdyAcceptMismatch.add(playback.videoId);
      playMdyFile({ quality: playback.quality, resumeAt: at, resume: wasPlaying });
      setSourceBadge('MDY');
      showToast("YouTube didn't load, so this shiur is playing from MDY's server. It is a different recording "
        + 'from the one the daf is synced to, so the highlighted words will be off.', 'error');
    } else {
      showToast("This shiur isn't on MDY's server, and YouTube didn't load either.", 'error');
    }
  }
  refreshQualityOptions();
  refreshMdyChrome();
}

function changeMdyQuality(quality) {
  const playback = state.mdyPlayback;
  if (!playback || !MDY.QUALITIES.includes(quality) || quality === playback.quality) return;
  writeStoredValue(MDY.QUALITY_STORAGE_KEY, quality);
  if (quality !== 'audio') state.mdyVideoQuality = quality;
  playMdyFile({ quality, resumeAt: Number(htmlVideo.currentTime) || 0, resume: !htmlVideo.paused });
}

// Everything in the player's chrome that depends on MDY's server: the
// captions button goes while a file of MDY's plays (they have no captions),
// and the audio-only / download controls follow the shiur on screen.
function refreshMdyChrome() {
  document.body.classList.toggle('playing-mdy-file', Boolean(state.mdyPlayback));
  // Audio only: a slim bar at the bottom of the screen instead of the player.
  queueMicrotask(updateAudioBar);
  // 2.5x and 3x are offered only for MDY's own files (player-chrome.js);
  // YouTube's player stops at 2x.
  if (!state.mdyPlayback && Number($('speedSelect')?.value) > 2) window.setPlayerSpeed?.('2');
  refreshMdyAudioControl();
  queueMicrotask(() => { if (typeof refreshSwitchShiur === 'function') refreshSwitchShiur(); });
}

// ---------------------------------------------------------------------------
// The audio bar. While a shiur plays as audio alone (MDY's mp3), the video
// player is put away and this slim bar sits at the bottom of the screen, just
// above the phone's bottom bar: the shiur's picture and name, its time, a seek
// bar, back/forward 10 seconds, Vaater (on to the next phrase of the daf, as
// on the video player), play/pause, a speed picker, and Video to bring the
// picture back. On the Interactive Daf page it also closes the shiur. Split
// view and Daf on video have nothing to show while it is up, so the page
// steps out of them and goes back when the video returns.
// ---------------------------------------------------------------------------
// Every speed the page's own player offers (player-chrome.js); the bar always
// plays a file, so 2.5x and 3x are there too.
const AUDIO_BAR_RATES = ['0.75', '1', '1.25', '1.5', '2', '2.5', '3'];
let audioBarPrevMode = null;
function audioBarWanted() {
  if (state.mdyPlayback?.quality !== 'audio') return false;
  return !state.browseMode || document.body.classList.contains('book-video-up');
}
function ensureAudioBar() {
  let bar = $('audioBar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'audioBar';
  bar.className = 'audio-bar';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Audio player');
  bar.hidden = true;
  bar.innerHTML = `
    <input class="audio-bar-seek" id="audioBarSeek" type="range" min="0" max="100" step="0.1" value="0" aria-label="Position in the shiur" />
    <div class="audio-bar-row">
      <img class="audio-bar-picture" id="audioBarPicture" alt="" />
      <div class="audio-bar-text">
        <strong class="audio-bar-title" id="audioBarTitle" translate="no" dir="auto"></strong>
        <span class="audio-bar-time" id="audioBarTime">0:00</span>
      </div>
      <button type="button" class="audio-bar-button" id="audioBarBack" aria-label="Back 10 seconds" title="Back 10 seconds">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4.5h4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor">10</text></svg>
      </button>
      <button type="button" class="audio-bar-button audio-bar-play" id="audioBarPlay" aria-label="Play">
        <svg class="audio-bar-icon-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>
        <svg class="audio-bar-icon-pause" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>
      </button>
      <button type="button" class="audio-bar-button" id="audioBarForward" aria-label="Forward 10 seconds" title="Forward 10 seconds">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v4.5h-4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor">10</text></svg>
      </button>
      <button type="button" class="audio-bar-pill audio-bar-vaater" id="audioBarVaater" aria-label="Vaater -- skip ahead to the daf's next synced phrase" title="Vaater -- skip ahead to the daf's next synced phrase">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 6v12l8-6-8-6Z" fill="currentColor"/><path d="M11 6v12l8-6-8-6Z" fill="currentColor"/><rect x="19.5" y="6" width="2.2" height="12" rx="1" fill="currentColor"/></svg><span>Vaater</span>
      </button>
      <button type="button" class="audio-bar-pill audio-bar-switch" id="audioBarSwitch" aria-label="Switch shiur" title="Switch shiur" hidden>${SWITCH_ICON}<span>Switch shiur</span></button>
      <button type="button" class="audio-bar-pill" id="audioBarSpeed" aria-label="Playback speed, 1×" title="Playback speed" aria-haspopup="listbox" aria-expanded="false" aria-controls="audioBarSpeedMenu">1×</button>
      <a class="audio-bar-pill audio-bar-download" id="audioBarDownload" href="#" download aria-label="Download the MP3" title="Download the MP3">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>MP3</span>
      </a>
      <button type="button" class="audio-bar-pill" id="audioBarVideo" title="Show the video">Video</button>
      <button type="button" class="audio-bar-button audio-bar-close" id="audioBarClose" aria-label="Close the shiur" title="Close the shiur">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
      </button>
    </div>`;
  document.body.appendChild(bar);
  const seekInput = bar.querySelector('#audioBarSeek');
  let dragging = false;
  seekInput.addEventListener('input', () => { dragging = true; paintAudioBarTime(Number(seekInput.value)); });
  seekInput.addEventListener('change', () => { dragging = false; seek(Number(seekInput.value)); });
  bar.querySelector('#audioBarPlay').addEventListener('click', () => togglePlay());
  bar.querySelector('#audioBarBack').addEventListener('click', () => seek(Math.max(0, getCurrentTime() - 10)));
  bar.querySelector('#audioBarForward').addEventListener('click', () => seek(Math.min(getDuration() || Infinity, getCurrentTime() + 10)));
  // Vaater: the video player's own (skipToNextReading), and kept enabled or
  // not with it (updateVaaterButtonUi).
  const vaater = bar.querySelector('#audioBarVaater');
  vaaterButtonEls.push(vaater);
  vaater.addEventListener('click', () => {
    if (state.unsyncedDaf) { sayNotSynced(); return; }
    skipToNextReading();
  });
  updateVaaterButtonUi();
  bar.querySelector('#audioBarSpeed').addEventListener('click', (event) => {
    event.stopPropagation();
    toggleAudioBarSpeedMenu();
  });
  bar.querySelector('#audioBarSwitch').addEventListener('click', (event) => openSwitchShiurMenu(event.currentTarget));
  bar.querySelector('#audioBarVideo').addEventListener('click', () => {
    if (state.browseMode && typeof setBookShiurListening === 'function') setBookShiurListening(false);
    else if (state.mdyPlayback?.quality === 'audio') changeMdyQuality(mdyVideoQuality());
  });
  bar.querySelector('#audioBarClose').addEventListener('click', () => {
    if (state.viewerMode !== 'standard') setViewerMode('standard');
    else closeBookVideo();
  });
  for (const type of ['timeupdate', 'play', 'pause', 'durationchange', 'ratechange']) {
    htmlVideo.addEventListener(type, () => { if (!bar.hidden && !(type === 'timeupdate' && dragging)) paintAudioBar(); });
  }
  window.addEventListener('resize', placeAudioBar);
  return bar;
}
function paintAudioBarTime(at) {
  const duration = Number(htmlVideo.duration) || getDuration() || 0;
  $('audioBarTime').textContent = duration ? `${formatTime(at)} / ${formatTime(duration)}` : formatTime(at);
}
function paintAudioBar() {
  const bar = $('audioBar');
  if (!bar || bar.hidden) return;
  const duration = Number(htmlVideo.duration) || 0;
  const at = Number(htmlVideo.currentTime) || 0;
  const seekInput = $('audioBarSeek');
  seekInput.max = String(duration || 100);
  seekInput.value = String(at);
  seekInput.style.setProperty('--audio-progress', `${duration ? (at / duration) * 100 : 0}%`);
  paintAudioBarTime(at);
  const playing = !htmlVideo.paused;
  bar.classList.toggle('is-playing', playing);
  $('audioBarPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  const rate = `${Number($('speedSelect')?.value) || 1}×`;
  $('audioBarSpeed').textContent = rate;
  $('audioBarSpeed').setAttribute('aria-label', `Playback speed, ${rate}`);
}

// The speeds, as a list that opens above the bar's speed button. It hangs off
// <body>: the bar clips what overflows it on a wide screen.
function audioBarSpeedMenu() {
  let menu = $('audioBarSpeedMenu');
  if (menu) return menu;
  menu = document.createElement('ul');
  menu.id = 'audioBarSpeedMenu';
  menu.className = 'speed-menu audio-bar-speed-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Playback speed');
  menu.hidden = true;
  for (const value of AUDIO_BAR_RATES) {
    const option = document.createElement('li');
    option.setAttribute('role', 'option');
    option.dataset.value = value;
    option.tabIndex = -1;
    option.textContent = `${value}×`;
    option.addEventListener('click', (event) => {
      event.stopPropagation();
      if (window.setPlayerSpeed) window.setPlayerSpeed(value);
      else setPlaybackRate(Number(value));
      closeAudioBarSpeedMenu();
      paintAudioBar();
      $('audioBarSpeed')?.focus({ preventScroll: true });
    });
    menu.appendChild(option);
  }
  menu.addEventListener('keydown', (event) => {
    const options = [...menu.children];
    const at = options.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = at < 0 ? 0 : (at + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
      options[next].focus();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      document.activeElement?.click?.();
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      closeAudioBarSpeedMenu();
      $('audioBarSpeed')?.focus({ preventScroll: true });
    }
  });
  document.body.appendChild(menu);
  document.addEventListener('click', (event) => {
    if (!menu.hidden && !menu.contains(event.target)) closeAudioBarSpeedMenu();
  });
  window.addEventListener('resize', () => { if (!menu.hidden) placeAudioBarSpeedMenu(); });
  return menu;
}
function placeAudioBarSpeedMenu() {
  const menu = $('audioBarSpeedMenu');
  const button = $('audioBarSpeed');
  if (!menu || !button) return;
  const rect = button.getBoundingClientRect();
  const width = menu.offsetWidth || 92;
  menu.style.left = `${Math.round(Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8)))}px`;
  menu.style.top = 'auto';
  // Above the whole bar, not only the button: the list covers none of it.
  const top = Math.min(rect.top, $('audioBar')?.getBoundingClientRect().top ?? rect.top);
  menu.style.bottom = `${Math.round(window.innerHeight - top + 6)}px`;
}
function toggleAudioBarSpeedMenu() {
  const menu = audioBarSpeedMenu();
  if (!menu.hidden) { closeAudioBarSpeedMenu(); return; }
  const now = String(Number($('speedSelect')?.value) || 1);
  for (const option of menu.children) option.setAttribute('aria-selected', String(option.dataset.value === now));
  menu.hidden = false;
  placeAudioBarSpeedMenu();
  $('audioBarSpeed')?.setAttribute('aria-expanded', 'true');
  (menu.querySelector('[aria-selected="true"]') || menu.firstElementChild).focus({ preventScroll: true });
}
function closeAudioBarSpeedMenu() {
  const menu = $('audioBarSpeedMenu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  $('audioBarSpeed')?.setAttribute('aria-expanded', 'false');
}
function placeAudioBar() {
  const bar = $('audioBar');
  if (!bar || bar.hidden) return;
  const nav = document.querySelector('.mobile-nav');
  const navHeight = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().height : 0;
  bar.style.setProperty('--audio-bar-bottom', `${Math.round(navHeight)}px`);
  document.body.style.setProperty('--audio-bar-room', `${Math.round(navHeight + bar.getBoundingClientRect().height + 8)}px`);
  if (typeof placeSwitchBackChip === 'function') placeSwitchBackChip();
}
// The audio bar's MP3 button follows the shiur on screen.
function refreshAudioBarDownload() {
  const link = $('audioBarDownload');
  if (!link) return;
  const download = state.mdyShiur ? ownDownload(state.mdyShiur) : null;
  link.hidden = !download;
  if (download) {
    link.href = download.href;
    link.setAttribute('download', download.name);
  }
}
function updateAudioBar() {
  const want = audioBarWanted();
  const bar = want ? ensureAudioBar() : $('audioBar');
  if (!bar) return;
  if (want) refreshAudioBarDownload();
  if (want === !bar.hidden) {
    if (want) paintAudioBar();
    return;
  }
  bar.hidden = !want;
  if (!want) closeAudioBarSpeedMenu();
  if (!want && typeof placeSwitchBackChip === 'function') placeSwitchBackChip();
  document.body.classList.toggle('audio-bar-up', want);
  if (want) {
    const shiur = state.mdyShiur;
    $('audioBarPicture').src = (shiur && mdyPictureUrl(shiur, 160)) || '';
    $('audioBarPicture').hidden = !$('audioBarPicture').src;
    $('audioBarTitle').textContent = state.videoSource?.label || $('lectureTitle')?.textContent || 'Shiur';
    $('audioBarClose').hidden = !state.browseMode;
    refreshSwitchShiur();
    // R' Bornstein's shiur has no video to go back to.
    $('audioBarVideo').hidden = isLakewoodShiur(shiur);
    // Split view and Daf on video have nothing to show without the picture.
    if (state.viewerMode === 'split' || state.viewerMode === 'daf-on-video') {
      audioBarPrevMode = state.viewerMode;
      setViewerMode(state.browseMode ? 'video-on-daf' : 'standard');
    }
    placeAudioBar();
    paintAudioBar();
  } else {
    document.body.style.removeProperty('--audio-bar-room');
    if (audioBarPrevMode && state.mdyPlayback && (!state.browseMode || document.body.classList.contains('book-video-up'))) {
      setViewerMode(audioBarPrevMode);
    }
    audioBarPrevMode = null;
  }
}

// An MDY shiur's audio: listen to it alone (the same file MDY's own site plays
// as "Audio only"), or save its mp3. The download goes through dafsync.com
// (netlify.toml's /mdy-audio/ rule): a browser only saves a link under its
// download name for a file on the page's own site.
function mdyDownloadName(shiur) {
  const { parsed, options } = shiur;
  const lakewood = isLakewoodShiur(shiur);
  const daf = (!lakewood && MDY?.dafFromTitle(options.title)) || parsed.daf;
  // The masechta as MDY and dafsync.com spell it ("Bechoros", not Sefaria's "Bekhorot").
  const slug = MDY?.MASECHTA_SLUGS[parsed.tractate];
  const masechta = slug ? slug.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ') : parsed.tractate;
  const parts = [
    `${masechta} ${daf}`,
    parsed.variant === 'chazarah' ? 'Chazarah' : '',
    parsed.language === 'he' ? 'Hebrew' : '',
    lakewood ? "R' Sruly Bornstein" : "R' Eli Stefansky",
  ].filter(Boolean);
  return `${parts.join(' - ')}.mp3`.replace(/[\\/:*?"<>|]+/g, ' ');
}

// Where the shiur's mp3 is saved from: always through dafsync.com, which sends it
// as a download (netlify.toml's /mdy-audio/ and /lakewood-audio/ rules) -- a
// browser saves a link under its download name only for a file on the page's own
// site. { href, name }, or null when the shiur has no mp3.
function ownDownload(shiur) {
  const mp3 = ownFileUrl(shiur, 'audio');
  if (!mp3) return null;
  if (isLakewoodShiur(shiur)) {
    // Their feed's link redirects to their file store under the same file name.
    const file = mp3.split('/').pop();
    return file ? { href: `/lakewood-audio/${file}`, name: mdyDownloadName(shiur) } : null;
  }
  return { href: `/mdy-audio${mp3.slice(MDY.HOST.length)}`, name: mdyDownloadName(shiur) };
}

// The two controls live in two places: the Split view drop-down (the
// divider's), and the top bar's More menu everywhere else (player-chrome.js
// builds that one; styles.css shows each copy only where it belongs).
const MDY_LISTEN_IDS = ['splitListenButton', 'moreListenButton'];
const MDY_DOWNLOAD_IDS = ['splitDownloadLink', 'moreDownloadLink'];
function refreshMdyAudioControl() {
  const shiur = state.mdyShiur;
  const lakewood = isLakewoodShiur(shiur);
  const showing = Boolean((MDY || lakewood) && shiur && state.videoSource?.videoId === shiur.videoId);
  const listening = Boolean(state.mdyPlayback && state.mdyPlayback.quality === 'audio');
  const download = showing ? ownDownload(shiur) : null;
  for (const id of MDY_LISTEN_IDS) {
    const button = $(id);
    if (!button) continue;
    // R' Bornstein's shiur is audio only: nothing to switch to.
    button.hidden = !showing || lakewood;
    const label = listening ? 'Back to video' : 'Listen to audio only';
    button.setAttribute('aria-pressed', String(listening));
    button.setAttribute('aria-label', label);
    button.title = label;
    const text = button.querySelector('.mdy-control-text');
    if (text) text.textContent = listening ? 'Video' : 'Audio only';
    else button.textContent = label;
  }
  for (const id of MDY_DOWNLOAD_IDS) {
    const link = $(id);
    if (!link) continue;
    link.hidden = !download;
    if (download) {
      link.href = download.href;
      link.setAttribute('download', download.name);
    }
  }
  // The More button itself, on a page with nothing else in that menu.
  const more = $('playerMoreMenu');
  if (more && $('playerMoreButton')) {
    const anything = [...more.children].some((item) => !item.hidden && !item.classList.contains('player-more-mdy'))
      || (showing && !document.body.classList.contains('split-view-active'));
    $('playerMoreButton').hidden = !anything;
  }
}

// The video quality to go back to from audio only: the one playing before,
// else this device's usual one (never audio).
function mdyVideoQuality() {
  if (state.mdyVideoQuality && state.mdyVideoQuality !== 'audio') return state.mdyVideoQuality;
  const connection = navigator.connection || {};
  return MDY.defaultQuality({
    narrowScreen: Boolean(window.matchMedia?.('(max-width: 760px)')?.matches),
    saveData: Boolean(connection.saveData),
    slowConnection: /(^|-)2g$/.test(connection.effectiveType || ''),
  });
}

function toggleMdyListen() {
  const shiur = state.mdyShiur;
  if (!MDY || !shiur || isLakewoodShiur(shiur) || state.videoSource?.videoId !== shiur.videoId) return;
  if (state.mdyPlayback?.quality === 'audio') {
    changeMdyQuality(mdyVideoQuality());
  } else if (state.mdyPlayback) {
    state.mdyVideoQuality = state.mdyPlayback.quality;
    changeMdyQuality('audio');
  } else {
    // Playing from YouTube: MDY's mp3, in place.
    const at = getCurrentTime();
    const wasPlaying = !isPaused();
    if (state.playerType === 'youtube' && state.youtubeReady) state.youtubePlayer.pauseVideo();
    state.mdyTurnedAway.delete(shiur.videoId);
    playMdyFile({ quality: 'audio', resumeAt: at, resume: wasPlaying });
    setSourceBadge('MDY');
  }
  refreshMdyAudioControl();
}

async function loadYouTubeVideo(url, videoId = extractYouTubeId(url), saveRefs = null, label = null, locked = false, extras = null) {
  if (!validateYouTubeId(videoId)) throw new Error('A valid YouTube video link is required.');
  cleanupObjectUrl();
  // The daf this recording is being loaded for: loadDaf passes it explicitly
  // (state.dafRef still holds the previous daf at that point).
  const shiurRef = (Array.isArray(saveRefs) && saveRefs[0]) || state.dafRef;
  const mdyShiur = mdyShiurFor(shiurRef, label, extras);
  state.mdyShiur = mdyShiur ? { ...mdyShiur, ref: shiurRef, videoId } : null;
  const lakewood = isLakewoodShiur(mdyShiur);
  const fromMdy = !lakewood && Boolean(mdyShiur) && preferredPlaybackSource() === 'mdy' && !state.mdyTurnedAway.has(videoId);
  let lakewoodMissing = false;
  if (lakewood) {
    // Never YouTube: their own server's mp3, or nothing.
    if (state.playerType === 'youtube' && state.youtubeReady) state.youtubePlayer.pauseVideo?.();
    const found = await lakewoodAudioFor(mdyShiur.parsed);
    if (state.mdyShiur?.videoId !== videoId) return; // another shiur was chosen meanwhile
    state.mdyShiur.lakewood = found;
    if (found) {
      playMdyFile({ quality: 'audio' });
    } else {
      lakewoodMissing = true;
      switchPlayerType('html5');
      htmlVideo.removeAttribute('src');
      htmlVideo.load();
      state.mdyPlayback = null;
    }
  } else if (fromMdy) {
    playMdyFile();
  } else {
    if (state.mdyPlayback) {
      htmlVideo.removeAttribute('src');
      htmlVideo.removeAttribute('poster');
      htmlVideo.load();
      state.mdyPlayback = null;
    }
    await ensureYouTubePlayer(videoId);
  }
  const liveBroadcast = Boolean(extras?.liveBroadcast);
  state.videoSource = {
    type: 'youtube',
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    label: label || 'YouTube',
    locked,
    ...(liveBroadcast ? {
      liveBroadcast: true,
      liveStatus: extras.liveStatus || 'finished',
      durationSeconds: Number(extras.durationSeconds) || null,
    } : {}),
  };
  state.currentProjectId = null;
  $('videoUrl').value = state.videoSource.url;
  showShiurTitle(label, `YouTube lecture · ${videoId}`);
  setSourceBadge(liveBroadcast ? 'Live' : (lakewood ? 'Lakewood Daf Yomi' : (fromMdy ? 'MDY' : 'YouTube')));
  setSourcePanel('linkSourcePanel');
  refreshMdyChrome();
  // Seeking to 0 on a broadcast that is on the air leaves the live edge
  // and lands in the waiting room. The iframe already opens at live.
  if (state.videoSource.liveStatus !== 'live') seek(0);
  if (!extras?.noSave) saveProjectForRef(state.dafRef, { videoSource: state.videoSource });
  // The live publisher owns this link. Re-saving it from the player would
  // dispatch save-video-link and drop liveBroadcast (that endpoint only
  // stores a manual link).
  if (!liveBroadcast && !extras?.noSave) saveVideoLinkForCoveredRefs(state.videoSource, saveRefs);
  scheduleNonEssential(() => refreshTestRuns(videoId));
  if (liveBroadcast) {
    showToast(state.videoSource.liveStatus === 'live'
      ? 'Live shiur. The daf is below. Words are not highlighted yet.'
      : 'Live recording. Words are not highlighted until the edited shiur is posted.');
  } else if (lakewoodMissing) {
    showToast("This shiur isn't on Lakewood Daf Yomi's server (it keeps about the last 250 shiurim).", 'error');
  } else if (lakewood) {
    showToast("Playing from Lakewood Daf Yomi's server.");
  } else if (fromMdy) {
    showToast("Playing from MDY's server.");
  } else {
    showToast('YouTube video connected to the synchronized timeline.');
  }
}

// R' Sruly Bornstein's shiur, from Lakewood Daf Yomi's own feed (a video-link of
// type 'lakewood', tools/lakewood-import.mjs): their mp3, in the audio bar.
// Nothing here touches YouTube -- no YouTube player is made, no YouTube address
// is used. source: { videoId (Lakewood's "L…" id), url (the mp3), label, locked }.
async function loadLakewoodShiur(source, saveRefs = null) {
  const shiurRef = (Array.isArray(saveRefs) && saveRefs[0]) || state.dafRef;
  const parsed = parseDafRef(shiurRef);
  if (!parsed) throw new Error('No daf to play this shiur for.');
  cleanupObjectUrl();
  const videoId = source.videoId;
  const shiur = {
    parsed, options: { title: source.label || '' }, provider: 'lakewood', ref: shiurRef, videoId,
    lakewood: source.url ? { url: source.url, seconds: Number(source.seconds) || null } : undefined,
  };
  state.mdyShiur = shiur;
  if (state.playerType === 'youtube' && state.youtubeReady) state.youtubePlayer.pauseVideo?.();
  // A link written before the feed knew its address: ask the feed.
  if (!shiur.lakewood) shiur.lakewood = await lakewoodAudioFor(parsed);
  if (state.mdyShiur !== shiur) return; // another shiur was chosen meanwhile
  const found = Boolean(shiur.lakewood);
  if (found) {
    playMdyFile({ quality: 'audio' });
  } else {
    switchPlayerType('html5');
    htmlVideo.removeAttribute('src');
    htmlVideo.load();
    state.mdyPlayback = null;
  }
  const label = source.label || 'Lakewood Daf Yomi';
  state.videoSource = { type: 'lakewood', videoId, url: shiur.lakewood?.url || source.url || '', label, locked: source.locked === true };
  state.currentProjectId = null;
  showShiurTitle(label);
  setSourceBadge('Lakewood Daf Yomi');
  setSourcePanel('linkSourcePanel');
  refreshMdyChrome();
  seek(0);
  scheduleNonEssential(() => refreshTestRuns(videoId));
  if (found) showToast("Playing from Lakewood Daf Yomi's server.");
  else showToast("This shiur isn't on Lakewood Daf Yomi's server.", 'error');
}

function titleFromUrl(url) {
  try {
    const parsed = new URL(url);
    const raw = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).at(-1) || parsed.hostname);
    return raw.replace(/\.(mp4|webm|ogg|mov|m4v|mp3|m4a)$/i, '') || 'Linked lecture video';
  } catch {
    return 'Linked lecture video';
  }
}

function loadDirectVideoUrl(url, saveRefs = null, locked = false) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Enter a complete video URL beginning with https:// or http://.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http and https video links are supported.');

  cleanupObjectUrl();
  switchPlayerType('html5');
  state.mdyPlayback = null;
  state.mdyShiur = null;
  refreshMdyChrome();
  state.videoSource = { type: 'direct', url: parsed.href, label: 'Direct link', locked };
  htmlVideo.src = parsed.href;
  htmlVideo.load();
  // Re-syncs the real rate after .load() resets it to 1 -- see the matching
  // comment in handleVideoFile above.
  setPlaybackRate(Number($('speedSelect').value));
  applyCaptionsPreference();
  $('lectureTitle').textContent = titleFromUrl(parsed.href);
  setSourceBadge('Direct link');
  setSourcePanel('linkSourcePanel');
  $('largePlay').hidden = false;
  showVideoControls();
  saveProjectForRef(state.dafRef, { videoSource: state.videoSource });
  saveVideoLinkForCoveredRefs(state.videoSource, saveRefs);
  refreshTestRuns(null); // no test runs for a direct link: hides the panel of any earlier video
  showToast('Direct video link loaded. Playback depends on the host and browser format support.');
}

async function loadVideoFromUrl() {
  const input = $('videoUrl').value.trim();
  if (!input) return showToast('Paste a YouTube or direct video link first.', 'error');
  const button = $('loadVideoUrlButton');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Loading…';
  try {
    const locked = $('lockVideoCheckbox')?.checked === true;
    const youtubeId = extractYouTubeId(input);
    if (youtubeId) await loadYouTubeVideo(input, youtubeId, null, null, locked);
    else loadDirectVideoUrl(input, null, locked);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Could not load this video link.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function setSourcePanel(panelId) {
  document.querySelectorAll('.source-panel').forEach((panel) => { panel.hidden = panel.id !== panelId; });
  document.querySelectorAll('.source-tab').forEach((tab) => {
    const active = tab.dataset.sourcePanel === panelId;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
}

// Shared by exportAlignment (downloads a file) and publishAlignment (pushes
// straight to the results branch) -- both need the same snapshot of the
// current work, just delivered differently. wordTimeline is included (export
// alone never carried it before) since it's what word highlighting/tap-to-
// seek actually key off (see loadAlignmentData) -- publishing without it
// would silently ship a daf with no word-level sync at all.
function buildAlignmentPayload() {
  const duration = getDuration() || Number(scrubber.max) || 0;
  return {
    schema: 'dafsync-alignment-v2',
    title: $('lectureTitle').textContent,
    dafRef: state.dafRef,
    duration: Number(duration.toFixed(3)),
    videoSource: state.videoSource,
    projectId: state.currentProjectId,
    alignmentStatus: state.alignmentStatus,
    generatedAt: new Date().toISOString(),
    segments: state.segments,
    wordTimeline: state.wordTimeline
  };
}

function exportAlignment() {
  downloadJson(buildAlignmentPayload(), `${slugify(state.dafRef)}-alignment.json`);
  showToast('Synchronization JSON exported with its video source.');
}

// Pushes the current alignment straight to the results branch via
// publish-alignment.mjs -- previously only reachable through the desktop
// app's own "Sync" button, requiring an export-then-reimport round trip to
// get web-made corrections (e.g. from Mark words) actually live for other
// readers. That endpoint has no notion of the voice-recognition engine's
// separate key space (see refKey's Voice- prefix, used only by
// trigger-voice-job.mjs/voice-job.yml) -- it always writes under the
// caption-OCR keys, so publishing a voice-sourced alignment through it would
// silently mislabel/overwrite the wrong thing.
async function publishAlignment() {
  if (!state.segments.length) {
    showToast('Nothing to publish yet.', 'error');
    return;
  }
  if (state.activeSyncMethod === 'voice') {
    showToast('Publishing isn’t available for voice-recognition alignments yet -- export and use the desktop app instead.', 'error');
    return;
  }
  // A single video/sync can cover more than one daf (see refKey()'s own
  // comment) -- publish under every one its segments actually reference, the
  // same way the desktop app's publish already does, so any of them resolves
  // it.
  const refSet = new Set();
  for (const segment of state.segments) {
    const parsed = parseDafRef(segment.ref);
    if (parsed) refSet.add(`${parsed.tractate} ${parsed.daf}${parsed.amud}`);
  }
  if (!refSet.size) {
    showToast('Could not tell which daf(s) this alignment covers.', 'error');
    return;
  }
  const refs = [...refSet];
  const parsedDafRef = parseDafRef(state.dafRef);
  const variant = parsedDafRef?.variant === 'chazarah' ? 'chazarah' : 'regular';
  const language = parsedDafRef?.language === 'he' ? 'he' : 'en';
  if (!confirm(`Publish this alignment live for ${refs.join(', ')}? This replaces whatever's currently synced there for every reader.`)) return;

  const button = $('publishAlignmentButton');
  const original = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Publishing…'; }
  try {
    const response = await fetch('/api/publish-alignment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refs, variant, language, alignment: buildAlignmentPayload() }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Server returned ${response.status}`);
    showToast(`Published live for ${refs.join(', ')}.`);
  } catch (error) {
    console.error(error);
    showToast(`Could not publish: ${error.message}`, 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = original || 'Publish live'; }
  }
}

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function slugify(text) {
  return (text || 'daf-sync').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

async function restoreVideoSource(source, saveRefs = null) {
  if (!source || !source.type) return;
  try {
    if (source.type === 'youtube' && source.videoId) {
      // A server-published video-link's label is the real YouTube title
      // (captured off the channel feed) -- worth showing verbatim instead of
      // the generic placeholder below. A locally-saved source's label is
      // just that same generic 'YouTube' sentinel (see loadYouTubeVideo), so
      // it's excluded rather than shown as if it meant something.
      const realLabel = source.label && source.label !== 'YouTube' ? source.label : null;
      await loadYouTubeVideo(source.url || source.videoId, source.videoId, saveRefs, realLabel, source.locked === true, source);
    } else if (source.type === 'lakewood' && source.videoId) {
      await loadLakewoodShiur(source, saveRefs);
    } else if (source.type === 'direct' && source.url) {
      $('videoUrl').value = source.url;
      loadDirectVideoUrl(source.url, saveRefs, source.locked === true);
    } else if (source.type === 'local') {
      setSourcePanel('fileSourcePanel');
      showToast(`Choose the exact video file that was analyzed: ${source.fileName || source.url || 'lecture video'}.`);
    }
  } catch (error) {
    // Confirmed directly: most callers here (loadDaf's server-alignment
    // restore, switchSyncMethod, every "apply a finished sync job" path)
    // had NO try/catch of their own around this call -- a genuine YouTube
    // API load failure (see loadYouTubeApiWithRetry) used to propagate all
    // the way up as an unhandled rejection, aborting the REST of
    // loadAlignmentData/loadDaf along with it (the daf text and segments
    // never rendered either, even though nothing about them actually
    // failed) and surfacing only the generic global error banner instead of
    // a specific, actionable message. Caught here, once, so every caller
    // gets "the video didn't load, but the rest of the daf still will" for
    // free instead of needing its own duplicate handling.
    console.error(error);
    showToast(`Could not load this daf's video (${error.message || 'unknown error'}). `
      + 'The daf text is still available below.', 'error');
  }
}

// dafRefOverride: the OCR engine's own output always carries the real,
// variant-less Sefaria ref (a "Chazarah Daf" reading's canonical text is
// identical to the regular shiur's -- see realDafRef), so callers that know
// which shiur variant they actually asked for pass it back in here rather
// than letting data.dafRef silently drop the "(Chazarah Daf)" marker.
async function loadAlignmentData(data, { restoreSource = true, dafRefOverride = null, seekToStart = true } = {}) {
  if (!Array.isArray(data.segments) || !data.segments.length) throw new Error('No segments found.');
  state.segments = data.segments.map((segment, index) => ({
    id: segment.id || `segment-${index + 1}`,
    // caption_ocr_align.py/voice_align.py publish segment refs with a colon
    // ("Chullin 86a:2"), but normalizePageWordBoxes puts every Vilna-page/
    // scan word box's own ref through normalizeDafParagraphRef, which
    // converts that same suffix to a dot ("Chullin 86a.2") to match
    // Sefaria's own convention. Left un-normalized here, every word-box
    // ref (dot) silently never equaled any segment/wordTimeline ref (colon)
    // in the exact-string comparisons updateVilnaOverlay/updateScanOverlay/
    // seekToVilnaWord all do -- breaking word highlighting and tap-to-seek
    // for every synced daf on the Vilna page and scan photo alike (a fresh,
    // never-synced daf's segments come from Sefaria directly instead, via
    // loadDaf()'s own fallback below, already dot-formatted -- this is a
    // no-op there).
    ref: normalizeDafParagraphRef(segment.ref) || data.dafRef || 'Unknown',
    start: Number(segment.start) || 0,
    end: Number(segment.end) || (Number(segment.start) || 0) + 1,
    he: String(segment.he || segment.text || ''),
    en: String(segment.en || segment.translation || ''),
    estimated: Boolean(segment.estimated),
    // A ref (one Sefaria paragraph) can now span several shorter phrase
    // segments -- see caption_ocr_align.py's _split_word_ranges -- so w0/w1
    // (word-index bounds within that ref, null on older alignments that
    // predate the split) are what the overlays use to highlight just this
    // phrase's words instead of the whole paragraph's.
    w0: Number.isFinite(Number(segment.w0)) ? Number(segment.w0) : null,
    w1: Number.isFinite(Number(segment.w1)) ? Number(segment.w1) : null
  })).sort((a, b) => a.start - b.start);
  state.segments = stabilizeEstimatedSegments(state.segments);
  state.wordTimeline = Array.isArray(data.wordTimeline)
    ? data.wordTimeline
        .filter((entry) => entry && entry.ref != null && Number.isFinite(Number(entry.start)))
        .map((entry) => ({
          start: Number(entry.start),
          end: Number(entry.end) || Number(entry.start),
          ref: normalizeDafParagraphRef(entry.ref),
          w0: Number(entry.w0) || 0,
          w1: Number(entry.w1) || 0,
          heardText: typeof entry.heardText === 'string' ? entry.heardText : ''
        }))
        .sort((a, b) => a.start - b.start)
    : [];
  // A test run is the engine's own sync, which was never edited by hand.
  if (!data.testRun) state.handSync = data.manualSync ? data : null;
  state.alignmentDuration = Number(data.duration) || 0;
  state.dafRef = dafRefOverride || data.dafRef || state.dafRef;
  // An alignment that arrives after MDY's file (switching sync method keeps
  // the video) is checked against it too.
  if (state.mdyPlayback && refKey(state.dafRef) === refKey(state.mdyPlayback.ref)
      && state.mdyPlayback.expected !== state.alignmentDuration) {
    state.mdyPlayback.expected = state.alignmentDuration;
    state.mdyPlayback.checked = false;
    if (htmlVideo.readyState >= 1) turnAwayMismatchedMdyFile();
  }
  resetVilnaFollow(state.dafRef);
  // A voice-recognition-sourced alignment's segments are the engine's own
  // rough guess (see voice_align.py) -- retaining a copy of exactly what it
  // guessed, before any admin edits touch state.segments, is what lets
  // saveDraft() later bank (guess, correction) pairs as training data.
  // Anything else (an OCR sync, a manual import) has no such baseline to
  // diff against, so this stays null for those.
  state.straightPathSync = data.generator === 'voice_align.py' && Boolean(data.matchStats?.straightPath);
  state.voiceCorrectionBaseline = data.generator === 'voice_align.py'
    ? { ref: state.dafRef, segments: state.segments.map((s) => ({ ref: s.ref, start: s.start, end: s.end, he: s.he, w0: s.w0, w1: s.w1 })) }
    : null;
  state.currentProjectId = data.projectId || null;
  state.alignmentStatus = data.alignmentStatus || 'in-progress';
  state.editingIndex = Math.min(Number(data.editingIndex) || 0, state.segments.length - 1);
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  updateAlignmentStatus();
  const deferPage = Boolean(restoreSource && data.videoSource?.type === 'youtube');
  if (deferPage) state.deferVilnaRaster = true;
  $('dafRef').value = state.dafRef;
  syncDafPickerFromRef(state.dafRef);
  // The Interactive Daf page names the amud on its page, not the shiur that is up.
  $('dafTitle').textContent = displayRef(state.browseMode && state.browsePageRef ? realDafRef(state.browsePageRef) : state.dafRef);
  if (Number(data.duration) > 0) applyDuration(Number(data.duration), false);
  renderDaf();
  saveProjectForRef(state.dafRef, {
    segments: state.segments,
    wordTimeline: state.wordTimeline,
    alignmentStatus: state.alignmentStatus,
    duration: state.alignmentDuration || undefined,
    // Deliberately NOT data.title -- see the applyRealVideoTitle call below
    // for why that internal job title must never reach the reader; saving
    // it here would just put it back on screen on the next local restore.
    title: $('lectureTitle').textContent,
    videoSource: data.videoSource || null
  });
  if (restoreSource && data.videoSource) {
    // Scope the video-link save to just the daf(s) this recording is
    // actually about (data.primaryRefs, see publish_alignment.py) instead
    // of every ref this alignment happens to cover -- without this, the
    // fallback below (dafRefsCoveredByCurrentAlignment(), driven by
    // state.segments, which at this point holds the WHOLE published batch
    // including lead-in context) would save this same link onto the
    // previous daf's own ref too, silently overwriting its real link with
    // this recording's. That's exactly how video-links/Chullin-100b.json
    // and video-links/Chullin-103b.json ended up pointing at the NEXT
    // daf's video after a sync there -- confirmed directly against
    // published data. Falls back to the old segment-derived behavior for
    // alignments published before primaryRefs existed.
    const primaryRefs = Array.isArray(data.primaryRefs) && data.primaryRefs.length
      ? reattachVariantLanguage(data.primaryRefs, state.dafRef)
      : null;
    await restoreVideoSource(data.videoSource, primaryRefs);
  }
  if (deferPage) {
    state.deferVilnaRaster = false;
    scheduleNonEssential(() => renderVilnaPage());
  }
  // The video's heading gets the video's own real YouTube title, never
  // data.title -- that's the alignment job's internal label ("Caption OCR
  // alignment -- Chullin 102b, Chullin 103a, Chullin 103b"), useful to an
  // admin reviewing a sync and meaningless to a reader. It used to be
  // assigned here, AFTER restoreVideoSource had already put the real
  // channel title up, so it clobbered the right answer with the wrong one
  // on every load -- which is why the video heading read as OCR jargon
  // starting with the lead-in daf's number rather than the actual title.
  //
  // Passed state.dafRef (the daf the reader navigated to, fixed for this
  // load) and not the playing segment's ref, so this heading stays put:
  // only the daf card's own heading tracks where the alignment is holding
  // (see updateActiveSegment).
  applyRealVideoTitle(state.dafRef);
  // Switching between two sync methods for the same daf/video (see
  // switchSyncMethod()) should leave playback right where the reader was,
  // not yank them back to the start -- everything else about this function
  // still needs to run (segments, word timeline, daf text) since the two
  // methods' alignments differ.
  if (seekToStart) seek(0);
}

// Shows/hides the "Caption sync / Voice sync" toggle and reflects which one
// is active -- hidden entirely unless *both* methods actually have a
// published result for the daf on screen, matching how every other
// situational control on this page (fast-forward, overlay, etc.) only
// appears when it'd actually do something.
function updateSyncMethodSwitchUi(refOverride = null) {
  const wrap = $('syncMethodSwitch');
  const defaultWrap = $('syncMethodDefaultWrap');
  const defaultToggle = $('syncMethodDefaultToggle');
  const bothAvailable = Boolean(state.availableSyncMethods.ocr) && Boolean(state.availableSyncMethods.voice);
  if (wrap) wrap.hidden = !bothAvailable;
  if (defaultWrap) defaultWrap.hidden = !bothAvailable;
  if (!bothAvailable) return;
  if (wrap) {
    for (const button of wrap.querySelectorAll('button[data-method]')) {
      button.classList.toggle('active', button.dataset.method === state.activeSyncMethod);
    }
  }
  // Checked exactly when the currently-active method is ALSO the saved
  // default for this ref -- not just "is voice active", since an admin
  // previewing voice sync via the switch above without having saved it as
  // the default shouldn't make this look already set. refOverride lets
  // loadDaf()'s own initial call pass the ref it's actually loading --
  // state.dafRef there still holds the *previous* daf's ref at this point
  // (see its own comment a bit further down), so defaulting to it here
  // would check the box against the wrong daf's saved preference for one
  // render until something else happened to call this again.
  if (defaultToggle) {
    defaultToggle.checked = state.syncMethodSettings[refOverride || state.dafRef] === state.activeSyncMethod;
  }
}

// Reloads the daf-text/highlighting side of things from the *other*
// already-fetched alignment (see refreshSyncMethodAvailability -- both are
// fetched together, so this never needs a new network round-trip) without
// touching the video at all -- it's the same video either way, only which
// engine's guess at the timing is driving the sync changes. Keeps playback
// exactly where the reader was (seekToStart: false) rather than jumping
// back to the start, since the whole point is comparing the two methods at
// the same moment.
async function switchSyncMethod(method) {
  const data = state.availableSyncMethods[method];
  if (!data || method === state.activeSyncMethod) return;
  const resumeTime = getCurrentTime();
  await loadAlignmentData(data, { restoreSource: false, dafRefOverride: state.dafRef, seekToStart: false });
  state.activeSyncMethod = method;
  updateSyncMethodSwitchUi();
  // Same reasoning as loadDaf()'s server-alignment branch -- the method
  // just switched to can be just as incomplete as the one switched away
  // from, independently.
  if (await fillMissingDafText(realDafRef(state.dafRef))) renderDaf();
  seek(resumeTime);
  showToast(method === 'voice' ? 'Switched to the voice-recognition sync.' : 'Switched to the caption-OCR sync.');
}

// ---- Test shiur: numbered alignments of the same video, one dropdown per engine ----
// A test shiur is a video the maintainers tune the voice models on. Every run of
// either engine is kept as its own numbered alignment (test-runs/<videoId>/ on the
// results branch, written by tools/caption-sync/test_runs.py) instead of replacing
// the last. Every reader is shown one of them: the run that matched the most of
// the daf's words to the audio (the newest, of runs that are all but level; see
// shownTestRun), unless an admin has chosen another for everyone
// (settings.json's shownTestRun, saved by save-settings.mjs). The box that lists
// them is for admins only (styles.css, body.is-admin): "Regular engine" lists the
// regular voice engine's runs, "Live engine" the live engine's. Picking one there
// swaps the highlighting over to it at the same moment of the video, for that
// admin alone, so two runs can be compared; "Show this one to everyone" makes it
// the one every reader sees.
const TEST_RUN_ENGINES = { regular: 'testRunRegularSelect', live: 'testRunLiveSelect' };

// How many of the daf's words a run matched to the audio (older runs' summaries
// only say how many it placed).
function testRunMatchedWords(run) {
  const summary = run?.summary || {};
  return Number(summary.matchedWords ?? summary.placedWords ?? 0) || 0;
}

// The run every reader sees: an admin's choice when it is still one of the runs,
// else the newest of the runs that matched the most daf words. "The most" takes
// in any run within TEST_RUN_NEAR_TIE of the top count: an engine that gives up
// a few words to be right is not passed over for the run it replaced. (November
// 2026: placed on one straight path, R' Bornstein's Eruchin 2 matched 492 words
// where the older run, straightened after the fact, kept 496 -- and the older
// one was shown.)
//
// Words synced by hand are in the published sync, not in the run it came from. So
// with a hand sync (`hand`) the shown run is the one it was made on, and
// refreshTestRuns has the published sync stand in for that run; when it was made
// on none of them, the published sync stays up.
const TEST_RUN_NEAR_TIE = 0.02;
function shownTestRun(runs, chosenId, hand = null) {
  const chosen = runs.find((run) => run.id === chosenId);
  if (chosen) return { id: chosen.id, why: 'admin' };
  if (!runs.length) return { id: null, why: null };
  if (hand) return { id: handSyncedRun(runs, hand)?.id ?? null, why: 'hand' };
  const most = Math.max(...runs.map(testRunMatchedWords));
  const best = runs.filter((run) => testRunMatchedWords(run) >= most * (1 - TEST_RUN_NEAR_TIE))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || (b.number || 0) - (a.number || 0)
      || testRunMatchedWords(b) - testRunMatchedWords(a))[0];
  return { id: best.id, why: testRunMatchedWords(best) < most ? 'newest' : 'best' };
}

const handSyncedRun = (runs, hand) => (hand?.jobId ? runs.find((run) => run.jobId === hand.jobId) : null) || null;

// Every page that plays a shiur shows the chosen run; only the player page has
// the box to compare them.
async function refreshTestRuns(videoId) {
  const panel = $('testRuns');
  state.testRuns = null;
  if (panel) panel.hidden = true;
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) return;
  const readJson = (url) => fetch(url).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  // No test runs for this video is the usual case; settings.json may not exist.
  const [index, settings] = await Promise.all([
    readJson(resultsFileUrl(`test-runs/${videoId}/index.json`, true)),
    readJson(resultsFileUrl('settings.json', true)),
  ]);
  // A different video may have been loaded while this was in flight.
  if (state.videoSource?.videoId !== videoId) return;
  const runs = Array.isArray(index?.runs) ? index.runs : [];
  if (!runs.length) return;
  const hand = state.handSync?.videoId === videoId ? state.handSync : null;
  const shown = shownTestRun(runs, settings?.shownTestRun?.[videoId], hand);
  const cache = new Map();
  const edited = handSyncedRun(runs, hand);
  if (edited) cache.set(edited.id, hand);
  state.testRuns = { videoId, runs, hand, activeId: null, cache, everyoneId: shown.id, everyoneWhy: shown.why };
  renderTestRunSelects();
  if (panel) panel.hidden = false;
  if (shown.id) await applyTestRun(shown.id, { quiet: true });
}

function testRunOptionLabel(run) {
  const matched = run.summary?.matchedWords;
  if (matched != null) return `${run.name} — ${matched} daf words matched`;
  const placed = run.summary?.placedWords;
  return placed != null ? `${run.name} — ${placed} words placed` : run.name;
}

function testRunNoteText(testRuns) {
  const active = testRuns.runs.find((run) => run.id === testRuns.activeId);
  const everyone = testRuns.runs.find((run) => run.id === testRuns.everyoneId);
  if (!everyone && testRuns.everyoneWhy === 'hand' && !active) return 'Everyone sees the published alignment, with the words synced by hand.';
  if (!everyone) return active ? `Showing ${active.name}.` : 'Showing the default alignment. Pick a run to compare.';
  const matched = testRunMatchedWords(everyone);
  const why = { admin: 'chosen by an admin', newest: `the newest of the runs that matched the most daf words (${matched})`, hand: 'with the words synced by hand' }[testRuns.everyoneWhy]
    || `the most daf words matched (${matched})`;
  if (!active || active.id === everyone.id) return `Everyone sees ${everyone.name}: ${why}.`;
  return `You are previewing ${active.name}. Everyone sees ${everyone.name}: ${why}.`;
}

function renderTestRunSelects() {
  const testRuns = state.testRuns;
  if (!testRuns) return;
  for (const [engine, selectId] of Object.entries(TEST_RUN_ENGINES)) {
    const select = $(selectId);
    if (!select) continue;
    const runs = testRuns.runs.filter((run) => run.engine === engine).sort((a, b) => b.number - a.number);
    const label = engine === 'regular' ? 'regular engine' : 'live engine';
    select.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = runs.length ? `Choose a ${label} alignment…` : `No ${label} runs yet`;
    select.append(placeholder);
    for (const run of runs) {
      const option = document.createElement('option');
      option.value = run.id;
      option.textContent = testRunOptionLabel(run);
      select.append(option);
    }
    select.disabled = !runs.length;
    select.value = runs.some((run) => run.id === testRuns.activeId) ? testRuns.activeId : '';
  }
  const note = $('testRunNote');
  if (note) note.textContent = testRunNoteText(testRuns);
  const showAll = $('testRunShowEveryone');
  if (showAll) showAll.hidden = !testRuns.activeId || testRuns.activeId === testRuns.everyoneId;
  const automatic = $('testRunAutomatic');
  if (automatic) automatic.hidden = testRuns.everyoneWhy !== 'admin';
}

// An admin makes a run the one every reader sees (runId), or goes back to the
// run with the most daf words matched (null).
async function saveShownTestRun(runId) {
  const testRuns = state.testRuns;
  if (!testRuns) return;
  try {
    const response = await fetch('/api/save-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shownTestRunVideoId: testRuns.videoId, shownTestRun: runId }),
    });
    if (!response.ok) throw new Error(`the server returned ${response.status}`);
  } catch (error) {
    showToast(`Could not save that (${error.message}).`, 'error');
    return;
  }
  if (state.testRuns !== testRuns) return;
  const shown = shownTestRun(testRuns.runs, runId, testRuns.hand);
  testRuns.everyoneId = shown.id;
  testRuns.everyoneWhy = shown.why;
  const everyone = testRuns.runs.find((run) => run.id === shown.id);
  if (shown.id && shown.id !== testRuns.activeId) await applyTestRun(shown.id, { quiet: true });
  else renderTestRunSelects();
  showToast(runId ? `Everyone now sees ${everyone?.name || 'this run'}.`
    : `Everyone now sees ${shown.why === 'hand' ? 'the alignment with the words synced by hand' : 'the run with the most daf words matched'}${everyone ? ` (${everyone.name})` : ''}.`);
}

async function applyTestRun(runId, { quiet = false } = {}) {
  const testRuns = state.testRuns;
  const run = testRuns?.runs.find((r) => r.id === runId);
  if (!run) return;
  try {
    let data = testRuns.cache.get(run.id);
    if (!data) {
      const response = await fetch(`/api/get-results-file?path=${encodeURIComponent(`test-runs/${testRuns.videoId}/${run.file}`)}`);
      if (!response.ok) throw new Error(`the server returned ${response.status}`);
      data = await response.json();
      testRuns.cache.set(run.id, data);
    }
    const resumeTime = getCurrentTime();
    // Same as switching between the caption and voice syncs: the video stays
    // where it is, only the alignment driving the highlighting changes.
    await loadAlignmentData(data, { restoreSource: false, dafRefOverride: state.dafRef, seekToStart: false });
    testRuns.activeId = run.id;
    renderTestRunSelects();
    if (await fillMissingDafText(realDafRef(state.dafRef))) renderDaf();
    seek(resumeTime);
    if (!quiet) showToast(`Showing ${run.name}.`);
  } catch (error) {
    if (!quiet) showToast(`Could not load that alignment (${error.message}).`, 'error');
    renderTestRunSelects();
  }
}

$('testRunShowEveryone')?.addEventListener('click', () => {
  if (state.testRuns?.activeId) saveShownTestRun(state.testRuns.activeId);
});
$('testRunAutomatic')?.addEventListener('click', () => saveShownTestRun(null));

for (const selectId of Object.values(TEST_RUN_ENGINES)) {
  $(selectId)?.addEventListener('change', (event) => {
    if (event.target.value) applyTestRun(event.target.value);
  });
}

// Checks whether the *other* method (whichever didn't just load/sync) also
// has a published result for this ref, so the switch UI can offer it --
// called after both loadDaf()'s own initial dual-fetch and after a sync job
// finishes via the dialog, which only knows about the one method it just
// ran.
async function refreshOtherSyncMethod(ref, knownMethod) {
  const otherMethod = knownMethod === 'ocr' ? 'voice' : 'ocr';
  state.availableSyncMethods[otherMethod] = await fetchServerAlignment(ref, { voice: otherMethod === 'voice' });
  // Explicit ref, not the state.dafRef default -- same reasoning as
  // loadDaf()'s own call: this can run before state.dafRef has caught up
  // to the ref it was just called with, depending on the caller.
  updateSyncMethodSwitchUi(ref);
}

async function importAlignment(file) {
  try {
    const data = JSON.parse(await file.text());
    await loadAlignmentData(data);
    showToast(`Imported ${state.segments.length} synchronized segments.`);
  } catch (error) {
    showToast(`Invalid alignment file: ${error.message}`, 'error');
  }
}

async function importTranscript(file) {
  try {
    const data = JSON.parse(await file.text());
    const transcriptSegments = Array.isArray(data) ? data : data.segments;
    if (!Array.isArray(transcriptSegments) || !transcriptSegments.length) throw new Error('Expected a segments array.');
    const normalizedTranscript = transcriptSegments.map((segment) => ({
      start: Number(segment.start) || 0,
      end: Number(segment.end) || Number(segment.start) + 1,
      text: String(segment.text || '')
    }));
    autoAlignTranscript(normalizedTranscript);
    showToast('Transcript imported and matched using Hebrew phrase overlap.');
  } catch (error) {
    showToast(`Invalid transcript file: ${error.message}`, 'error');
  }
}

function autoAlignTranscript(transcript) {
  let cursor = 0;
  const matches = [];
  for (const segment of state.segments) {
    const targetTokens = new Set(normalizeHebrew(segment.he).split(' ').filter(Boolean));
    let best = { score: 0, index: cursor };
    const limit = Math.min(transcript.length, cursor + 18);
    for (let index = cursor; index < limit; index += 1) {
      const words = normalizeHebrew(transcript[index].text).split(' ').filter(Boolean);
      const overlap = words.filter((word) => targetTokens.has(word)).length;
      const score = targetTokens.size ? overlap / targetTokens.size : 0;
      if (score > best.score) best = { score, index };
    }
    if (best.score >= 0.16) cursor = best.index;
    matches.push(transcript[cursor]);
  }
  state.segments = state.segments.map((segment, index) => {
    const match = matches[index];
    const next = matches[index + 1];
    return {
      ...segment,
      start: Number((match?.start ?? segment.start).toFixed(2)),
      end: Number((next?.start ?? match?.end ?? segment.end).toFixed(2))
    };
  });
  state.usingDefaultAlignment = false;
  state.unsyncedDaf = false;
  state.alignmentStatus = 'in-progress';
  updateAlignmentStatus();
  renderDaf();
  saveDraft(true);
  seek(0);
}

function hideScrubPreview() {
  const preview = $('scrubPreview');
  if (preview) preview.hidden = true;
}
function handleScrubPointer(event) {
  const dragging = event.buttons > 0 || state.seeking;
  if (event.pointerType && event.pointerType !== 'mouse' && !dragging) {
    hideScrubPreview();
    return;
  }
  const rect = scrubber.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const time = ratio * Number(scrubber.max || 0);
  const index = findSegmentAt(time);
  const segment = state.segments[index];
  const preview = $('scrubPreview');
  if (!preview) return;
  preview.hidden = false;
  preview.style.left = `${ratio * 100}%`;
  $('previewTime').textContent = formatTime(time);
  $('previewText').textContent = segment?.he || 'No mapped text';
}

htmlVideo.addEventListener('loadedmetadata', () => {
  if (turnAwayMismatchedMdyFile()) return;
  applyDuration(htmlVideo.duration);
  syncVolumeUi();
});
htmlVideo.addEventListener('timeupdate', updateTimeline);
// 'progress' (native, fires as bytes actually download) rather than relying
// on 'timeupdate' alone -- timeupdate only fires during playback, so the
// buffered fill would otherwise sit frozen at 0 while a reader has a video
// paused and loading for the first time.
htmlVideo.addEventListener('progress', updateScrubberFill);
htmlVideo.addEventListener('play', updatePlayUi);
htmlVideo.addEventListener('pause', updatePlayUi);
htmlVideo.addEventListener('ended', updatePlayUi);

// --- The lock screen, the notification shade and headphone buttons ----------
// A shiur playing from its own file (MDY's server, Lakewood Daf Yomi's) is the
// page's own <video>, so the phone can show it on the lock screen and in the
// notification shade, with the picture, the daf and the maggid, and send the
// buttons there -- and on headphones, a car's steering wheel, a watch -- back
// to the page: play and pause, back and forward, and "next track" for Vaater,
// the next line read. A YouTube video plays inside YouTube's own frame, which
// answers those buttons itself, so nothing is said for it here.
const MEDIA_SKIP_SECONDS = 10;
const MEDIA_POSITION_EVERY_MS = 5000;
let mediaSessionKey = '';
let mediaPositionAt = 0;

function mediaSessionShiur() {
  if (state.playerType !== 'html5' || !htmlVideo.getAttribute('src')) return null;
  const shiur = state.mdyShiur;
  const parsed = shiur?.parsed || parseDafRef(state.dafRef || '');
  const lakewood = isLakewoodShiur(shiur);
  const daf = parsed ? `${displayTractate(parsed.tractate)} ${parsed.daf}` : '';
  const kind = [parsed?.variant === 'chazarah' ? T('Chazarah') : '', parsed?.language === 'he' ? T('Hebrew') : ''].filter(Boolean).join(', ');
  const picture = shiur ? mdyPictureUrl(shiur, 512) : null;
  return {
    key: `${htmlVideo.getAttribute('src')}|${daf}|${kind}`,
    title: [daf || $('lectureTitle')?.textContent || 'Shiur', kind].filter(Boolean).join(' · '),
    artist: shiur ? T(lakewood ? "R' Sruly Bornstein" : "R' Eli Stefansky") : '',
    album: 'DafSync',
    artwork: picture
      ? [{ src: new URL(picture, location.href).href, type: picture.endsWith('.jpg') ? 'image/jpeg' : 'image/webp' }]
      : [{ src: new URL('/assets/app/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }],
  };
}

function updateMediaSession(force = false) {
  const session = navigator.mediaSession;
  if (!session) return;
  const shiur = mediaSessionShiur();
  if (!shiur) {
    if (mediaSessionKey) {
      session.metadata = null;
      session.playbackState = 'none';
      mediaSessionKey = '';
    }
    return;
  }
  if (force || shiur.key !== mediaSessionKey) {
    mediaSessionKey = shiur.key;
    try {
      session.metadata = new MediaMetadata({ title: shiur.title, artist: shiur.artist, album: shiur.album, artwork: shiur.artwork });
    } catch (error) {
      console.warn('The lock screen could not be told about this shiur.', error);
    }
  }
  session.playbackState = htmlVideo.paused ? 'paused' : 'playing';
  updateMediaPosition(true);
}

function updateMediaPosition(now = false) {
  const session = navigator.mediaSession;
  if (!session?.setPositionState || !mediaSessionKey) return;
  if (!now && performance.now() - mediaPositionAt < MEDIA_POSITION_EVERY_MS) return;
  const duration = Number(htmlVideo.duration);
  if (!Number.isFinite(duration) || duration <= 0) return;
  mediaPositionAt = performance.now();
  try {
    session.setPositionState({
      duration,
      playbackRate: htmlVideo.playbackRate || 1,
      position: Math.min(duration, Math.max(0, Number(htmlVideo.currentTime) || 0)),
    });
  } catch {
    // A position the browser will not take (the file still loading): the next update says it.
  }
}

function mediaSessionSeek(time) {
  if (state.playerType !== 'html5') return;
  const duration = getDuration();
  seek(Math.max(0, duration ? Math.min(duration - 0.5, time) : time), true);
  updateMediaPosition(true);
}

function setUpMediaSession() {
  const session = navigator.mediaSession;
  if (!session) return;
  const handlers = {
    play: () => { if (state.playerType === 'html5' && htmlVideo.paused) togglePlay(); },
    pause: () => { if (state.playerType === 'html5' && !htmlVideo.paused) togglePlay(); },
    seekbackward: (details) => mediaSessionSeek(getCurrentTime() - (Number(details?.seekOffset) || MEDIA_SKIP_SECONDS)),
    seekforward: (details) => mediaSessionSeek(getCurrentTime() + (Number(details?.seekOffset) || MEDIA_SKIP_SECONDS)),
    seekto: (details) => { if (Number.isFinite(Number(details?.seekTime))) mediaSessionSeek(Number(details.seekTime)); },
    // A headphone's "next" button, and the lock screen's: Vaater, the next line he reads.
    nexttrack: () => { if (state.playerType === 'html5') skipToNextReading(); },
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // This browser has no such button.
    }
  }
}

setUpMediaSession();
for (const type of ['play', 'pause', 'ended', 'loadedmetadata', 'ratechange', 'seeked', 'emptied']) {
  htmlVideo.addEventListener(type, () => updateMediaSession());
}
htmlVideo.addEventListener('timeupdate', () => updateMediaPosition());
// A direct video file follows the same rule as the picture surfaces: a mouse
// click plays or pauses, a finger tap shows or hides the controls.
let htmlVideoPointerType = '';
htmlVideo.addEventListener('pointerdown', (event) => { htmlVideoPointerType = event.pointerType || ''; });
htmlVideo.addEventListener('click', () => {
  handleVideoPictureTap({
    pointerType: htmlVideoPointerType,
    controlsHidden: $('videoFrame')?.classList.contains('controls-hidden'),
  });
});
htmlVideo.addEventListener('error', () => {
  // Only an error for the file MDY's server was asked for: removing the src
  // when switching away fires one too.
  if (state.mdyPlayback && htmlVideo.getAttribute('src') === state.mdyPlayback.url) {
    if (isLakewoodShiur(state.mdyShiur)) {
      showToast("This shiur didn't load from Lakewood Daf Yomi's server. Try again in a little while.", 'error');
      return;
    }
    playFromYouTubeInstead('missing');
    return;
  }
  if (state.videoSource?.type === 'direct') {
    showToast('This direct link could not be played. Use a direct MP4/WebM file URL or a YouTube link.', 'error');
  }
});

$('markerBackButton')?.addEventListener('click', () => selectEditingIndex(state.editingIndex - 1));
$('markerForwardButton')?.addEventListener('click', () => selectEditingIndex(state.editingIndex + 1));
$('markHereButton')?.addEventListener('click', markHereAndAdvance);
$('saveDraftButton')?.addEventListener('click', () => { saveDraft(false); bankVoiceCorrection(); bankManualPhraseSync(); });

$('playButton').addEventListener('click', togglePlay);
$('largePlay').addEventListener('click', togglePlay);
$('backButton').addEventListener('click', () => seek(getCurrentTime() - 10));
$('forwardButton').addEventListener('click', () => seek(getCurrentTime() + 10));
$('speedSelect').addEventListener('change', (event) => setPlaybackRate(Number(event.target.value)));
$('qualitySelect')?.addEventListener('change', (event) => {
  if (state.mdyPlayback) changeMdyQuality(event.target.value);
  else state.youtubePlayer?.setPlaybackQuality?.(event.target.value);
});
$('fullscreenButton')?.addEventListener('click', toggleVideoFullscreen);
document.addEventListener('fullscreenchange', () => updateVideoOverlay(getCurrentTime()));
$('videoVilnaCanvas')?.addEventListener('click', handleVideoOverlayClick);
$('videoVilnaCanvas')?.addEventListener('pointerdown', handleOverlayPointerDown);
$('videoVilnaCanvas')?.addEventListener('pointermove', handleOverlayPointerMove);
$('videoVilnaCanvas')?.addEventListener('pointerup', handleOverlayPointerUp);
$('videoVilnaCanvas')?.addEventListener('pointercancel', handleOverlayPointerUp);
$('videoVilnaCanvas')?.addEventListener('wheel', handleOverlayWheel, { passive: false });
// /player/ carries two copies of the overlay (Vilna-page-on-video) display
// settings -- the canonical one in normal page flow, and a compact floating
// one inside .video-frame itself, draggable, for adjusting them without
// leaving fullscreen. Each "...InVideo"-suffixed id is that same control's
// second instance, kept in sync by running the one real handler for
// whichever one the reader actually touched and mirroring its value onto
// the other. On pages without the floating copy (studio/watch), the
// InVideo lookup is just null and drops out of the group. (Playback
// controls -- scrubber, play, volume, speed, quality, fullscreen -- don't
// need this: they now live directly inside .video-frame on every page, so
// there's only ever the one copy of each.)
function overlayControlGroup(id) {
  return [$(id), $(`${id}InVideo`)].filter(Boolean);
}
function syncGroupValue(group, event, prop = 'value') {
  for (const el of group) if (el !== event.target) el[prop] = event.target[prop];
}
const overlayToggleEls = overlayControlGroup('overlayToggle');
const overlayModeSelectEls = overlayControlGroup('overlayModeSelect');
const overlayOpacitySliderEls = overlayControlGroup('overlayOpacitySlider');
const overlayOpacityTargetSelectEls = overlayControlGroup('overlayOpacityTargetSelect');
const overlayIdleSelectEls = overlayControlGroup('overlayIdleSelect');
const overlayZoomSliderEls = overlayControlGroup('overlayZoomSlider');
const overlayResetPositionButtonEls = overlayControlGroup('overlayResetPositionButton');

// On a phone the whole printed page over the video is too small to read:
// Daf on video starts with just the lines being read, as a band across the
// picture, nearly opaque. The overlay settings can still change both.
if (window.matchMedia('(max-width: 760px), (pointer: coarse)').matches) {
  state.videoOverlayMode = 'strip';
  state.videoOverlayOpacity = 0.9;
  for (const el of overlayModeSelectEls) el.value = 'strip';
  for (const el of overlayOpacitySliderEls) el.value = '90';
}

let overlayCheckboxPressed = false;
document.addEventListener('pointerdown', (event) => {
  const el = event.target instanceof Element ? event.target : null;
  const label = el?.closest?.('label');
  overlayCheckboxPressed = Boolean(
    el && (el.id === 'overlayToggle' || el.id === 'overlayToggleInVideo'
      || label?.querySelector?.('#overlayToggle, #overlayToggleInVideo'))
  );
}, true);
for (const el of overlayToggleEls) el.addEventListener('change', (event) => {
  // The box used to be the saved "open in Daf on video" setting. A phone
  // also restores a checked box by itself. Only a finger on this box counts.
  if (!event.isTrusted || !overlayCheckboxPressed) return;
  overlayCheckboxPressed = false;
  syncGroupValue(overlayToggleEls, event, 'checked');
  setViewerMode(event.target.checked ? 'daf-on-video' : 'split', { persist: true });
  // The rest of the overlay's own display settings (style/opacity/zoom/etc)
  // live tucked away in a <details> dropdown so they don't clutter the
  // video by default -- open (and close) the canonical, always-in-page-flow
  // copy in step with the feature itself, since there's nothing to tune
  // once it's off. The floating in-video copy stays collapsed regardless
  // (reader opens it with the gear icon) -- it sits over the video itself,
  // so auto-expanding it every time the overlay turns on would be exactly
  // the kind of intrusive default it's meant to avoid.
});
for (const el of overlayModeSelectEls) el.addEventListener('change', (event) => {
  syncGroupValue(overlayModeSelectEls, event);
  state.videoOverlayMode = event.target.value;
  updateVideoOverlay(getCurrentTime());
});
for (const el of overlayOpacitySliderEls) el.addEventListener('input', (event) => {
  syncGroupValue(overlayOpacitySliderEls, event);
  state.videoOverlayOpacity = Number(event.target.value) / 100;
  updateVideoOverlay(getCurrentTime());
});
for (const el of overlayOpacityTargetSelectEls) el.addEventListener('change', (event) => {
  syncGroupValue(overlayOpacityTargetSelectEls, event);
  state.videoOverlayOpacityTarget = event.target.value;
  updateVideoOverlay(getCurrentTime());
});
for (const el of overlayIdleSelectEls) el.addEventListener('change', (event) => {
  syncGroupValue(overlayIdleSelectEls, event);
  state.videoOverlayIdleMode = event.target.value;
  updateVideoOverlay(getCurrentTime());
});
for (const el of overlayZoomSliderEls) el.addEventListener('input', (event) => {
  syncGroupValue(overlayZoomSliderEls, event);
  state.videoOverlayZoom = Number(event.target.value) / 100;
  updateVideoOverlay(getCurrentTime());
});
for (const el of overlayResetPositionButtonEls) el.addEventListener('click', () => {
  state.videoOverlayZoom = 1;
  state.videoOverlayPanX = 0;
  state.videoOverlayPanY = 0;
  syncOverlayZoomSlider();
  updateVideoOverlay(getCurrentTime());
});

// Lets a reader drag the floating in-video overlay-controls widget (grip
// handle only, so it doesn't fight with clicking the toggle/gear) anywhere
// within the video frame, since a fixed corner can just as easily land on
// top of whatever they're actually watching. Position is stored as a
// percentage of the frame, not px, so it stays put proportionally across
// window resizes and native fullscreen; persisted across reloads too.
(function initOverlayControlsDrag() {
  const widget = $('overlayControlsInVideo');
  const handle = $('overlayControlsDragHandle');
  const frame = $('videoFrame');
  if (!widget || !handle || !frame) return;
  const STORAGE_KEY = 'dafsync-overlay-widget-pos';

  function place(xPercent, yPercent) {
    widget.style.left = `${xPercent}%`;
    widget.style.top = `${yPercent}%`;
    widget.style.right = 'auto';
    widget.style.bottom = 'auto';
  }

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(saved.x, saved.y);
  } catch { /* ignore a corrupted saved position */ }

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  handle.addEventListener('pointerdown', (event) => {
    dragging = true;
    const frameRect = frame.getBoundingClientRect();
    const widgetRect = widget.getBoundingClientRect();
    startX = event.clientX;
    startY = event.clientY;
    startLeft = widgetRect.left - frameRect.left;
    startTop = widgetRect.top - frameRect.top;
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const frameRect = frame.getBoundingClientRect();
    const widgetRect = widget.getBoundingClientRect();
    const maxLeft = Math.max(0, frameRect.width - widgetRect.width);
    const maxTop = Math.max(0, frameRect.height - widgetRect.height);
    const left = Math.min(Math.max(startLeft + (event.clientX - startX), 0), maxLeft);
    const top = Math.min(Math.max(startTop + (event.clientY - startY), 0), maxTop);
    place((left / frameRect.width) * 100, (top / frameRect.height) * 100);
  });
  function endDrag() {
    if (!dragging) return;
    dragging = false;
    const x = parseFloat(widget.style.left);
    const y = parseFloat(widget.style.top);
    if (Number.isFinite(x) && Number.isFinite(y)) localStorage.setItem(STORAGE_KEY, JSON.stringify({ x, y }));
  }
  handle.addEventListener('pointerup', () => { endDrag(); positionOverlaySettingsInVideo(); });
  handle.addEventListener('pointercancel', endDrag);
})();

// The in-video overlay-settings dropdown (unlike the canonical below-page
// copy, which just opens downward into the normal page flow) floats over a
// video frame it can be dragged anywhere within, so a fixed "always open
// upward" (its old default, back when the widget itself always started in
// the bottom-left corner) can just as easily run it off the top of the
// frame now that the default start position is top-left, or after a drag
// puts it somewhere else entirely. Opens whichever of up/down actually has
// more room, and clamps its own height to that room either way so it's
// never cut off by the frame's own edge.
function positionOverlaySettingsInVideo() {
  const details = $('overlaySettingsInVideo');
  const body = details?.querySelector('.overlay-settings-body');
  const summary = details?.querySelector('summary');
  const frame = $('videoFrame');
  if (!details?.open || !body || !summary || !frame) return;
  const frameRect = frame.getBoundingClientRect();
  const summaryRect = summary.getBoundingClientRect();
  const spaceBelow = frameRect.bottom - summaryRect.bottom - 6;
  const spaceAbove = summaryRect.top - frameRect.top - 6;
  const openDownward = spaceBelow >= spaceAbove;
  body.style.top = openDownward ? 'calc(100% + 6px)' : 'auto';
  body.style.bottom = openDownward ? 'auto' : 'calc(100% + 6px)';
  body.style.maxHeight = `${Math.max(120, openDownward ? spaceBelow : spaceAbove)}px`;
}
$('overlaySettingsInVideo')?.addEventListener('toggle', positionOverlaySettingsInVideo);
window.addEventListener('resize', positionOverlaySettingsInVideo);
document.addEventListener('fullscreenchange', positionOverlaySettingsInVideo);
document.addEventListener('webkitfullscreenchange', positionOverlaySettingsInVideo);

$('vilnaZoomInButton')?.addEventListener('click', () => setVilnaPageZoom(state.vilnaPageZoom + VILNA_ZOOM_STEP));
$('vilnaZoomOutButton')?.addEventListener('click', () => setVilnaPageZoom(state.vilnaPageZoom - VILNA_ZOOM_STEP));
$('vilnaZoomResetButton')?.addEventListener('click', () => {
  setVilnaPageZoom(1);
  const scroller = $('dafScroll');
  if (scroller) scroller.scrollLeft = 0;
});
$('vilnaFullscreenButton')?.addEventListener('click', toggleVilnaFullscreen);
// ctrlKey is how browsers deliver a trackpad/touchscreen pinch gesture as a
// wheel event -- only intercepted with that modifier so plain two-finger
// scrolling still scrolls .daf-scroll normally instead of always zooming.
$('vilnaPageWrap')?.addEventListener('click', (event) => {
  if (state.vilnaSelectTextMode || state.vilnaMarkMode || state.browseMode) return;
  if (event.target.closest?.('.vilna-phrase-box, button, a, .vilna-note-marker, .vilna-zoom-controls')) return;
  const canvas = $('vilnaPageCanvas');
  if (!canvas || canvas.hidden) return;
  const rect = event.currentTarget.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  if (x < 0 || y < 0 || x > 1 || y > 1) return;
  const block = state.vilnaPageMap?.textBlock;
  const inGemara = block
    ? x >= block.left && x <= block.right && y >= block.top && y <= block.bottom
    : x >= 0.15 && x <= 0.855;
  if (state.unsyncedDaf) { sayNotSynced(); return; }
  // No word map for this page picture (pages/<amud>.json was never made, e.g.
  // all of Eruchin, whose pages could not be read while Google Cloud Vision's
  // billing was off): its words cannot be found on the picture at all.
  if (!state.vilnaPageMap && inGemara) {
    showToast("This page's words can't be tapped yet: its word map hasn't been made. The text view is synced.");
    return;
  }
  showToast(inGemara ? 'No timing for this word' : 'Only the Gemara text is synced');
});
// The mouse wheel zooms with Ctrl (or ⌘) held anywhere on the page, and
// with no key over the zoom bar itself; the plain wheel on the page still
// scrolls the daf. It zooms toward the pointer.
function wheelZoomVilnaPage(event) {
  event.preventDefault();
  const scroller = $('dafScroll');
  const wrap = $('vilnaPageWrap');
  const before = state.vilnaPageZoom;
  const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
  const factor = Math.exp(-Math.max(-300, Math.min(300, event.deltaY * unit)) * 0.0022);
  const pointerOnPage = Boolean(wrap && event.currentTarget === wrap);
  const rect = scroller?.getBoundingClientRect();
  const px = rect ? event.clientX - rect.left : 0;
  const py = rect ? event.clientY - rect.top : 0;
  const top = wrap ? wrap.offsetTop : 0;
  const x0 = scroller ? scroller.scrollLeft + px : 0;
  const y0 = scroller ? scroller.scrollTop + py - top : 0;
  setVilnaPageZoom(before * factor, { align: !pointerOnPage });
  if (!pointerOnPage || !scroller) return;
  const ratio = state.vilnaPageZoom / before;
  if (state.vilnaPageZoom > 1) scroller.scrollLeft = Math.round(x0 * ratio - px);
  scroller.scrollTop = Math.round(y0 * ratio + top - py);
}
$('vilnaPageWrap')?.addEventListener('wheel', (event) => {
  if (!event.ctrlKey && !event.metaKey) return;
  wheelZoomVilnaPage(event);
}, { passive: false });
$('vilnaZoomControls')?.addEventListener('wheel', (event) => {
  if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return; // a sideways scroll of the bar itself
  wheelZoomVilnaPage(event);
}, { passive: false });

// The extra zoom controls, after Fit width: Fit page, set sizes, where the
// page sits across the pane, and back to the top of the page.
(function buildVilnaZoomExtras() {
  const reset = $('vilnaZoomResetButton');
  if (!reset || $('vilnaFitPageButton')) return;
  reset.textContent = 'Fit width';
  reset.title = 'The page as wide as the pane';
  const make = (tag, props) => Object.assign(document.createElement(tag), props);
  const fitPage = make('button', { type: 'button', id: 'vilnaFitPageButton', className: 'vilna-zoom-reset', textContent: 'Fit page', title: 'The whole page in view' });
  fitPage.setAttribute('aria-pressed', 'false');
  fitPage.addEventListener('click', () => {
    state.vilnaZoomFit = 'page';
    setVilnaPageZoom(vilnaFitPageZoom(), { keepFit: true });
    const scroller = $('dafScroll');
    if (scroller) scroller.scrollTop = 0;
  });
  const size = make('select', { id: 'vilnaZoomSizeSelect', className: 'vilna-zoom-size', title: 'Zoom to a set size' });
  size.setAttribute('aria-label', 'Zoom size');
  size.append(make('option', { value: '', textContent: 'Size' }));
  for (const value of [50, 75, 100, 125, 150, 200, 300, 400]) size.append(make('option', { value: String(value / 100), textContent: `${value}%` }));
  size.addEventListener('change', () => {
    if (size.value) setVilnaPageZoom(Number(size.value));
    size.value = '';
  });
  const group = make('span', { className: 'vilna-align-group' });
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Where the page sits');
  const icons = {
    left: '<path d="M4 5v14M8 8h11M8 12h7M8 16h11"/>',
    center: '<path d="M12 4v16M5 8h14M7 12h10M5 16h14"/>',
    right: '<path d="M20 5v14M5 8h11M9 12h7M5 16h11"/>',
  };
  for (const [align, label] of [['left', 'Page to the left'], ['center', 'Page in the centre'], ['right', 'Page to the right']]) {
    const button = make('button', { type: 'button', className: 'vilna-zoom-btn vilna-align-btn', title: label });
    button.dataset.dafAlign = align;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', 'false');
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">${icons[align]}</g></svg>`;
    button.addEventListener('click', () => {
      state.vilnaPageAlign = align;
      applyVilnaPageZoom();
      alignVilnaPageScroll();
      saveVilnaView();
    });
    group.append(button);
  }
  const toTop = make('button', { type: 'button', id: 'vilnaPageTopButton', className: 'vilna-zoom-btn vilna-align-btn', title: 'Back to the top of the page' });
  toTop.setAttribute('aria-label', 'Top of the page');
  toTop.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14M12 20V9M7 13l5-5 5 5"/></g></svg>';
  toTop.addEventListener('click', () => {
    const scroller = $('dafScroll');
    if (scroller) scroller.scrollTo({ top: 0, behavior: 'smooth' });
  });
  group.append(toTop);
  reset.after(fitPage, size, group);
  const hint = $('vilnaZoomControls');
  if (hint) hint.title = 'Ctrl + mouse wheel zooms the page (or the wheel over this bar)';
})();

// The remembered zoom and position, once the page is laid out; Fit page
// fits again whenever the page or the pane changes size.
loadVilnaView();
function refitVilnaPage() {
  if (state.vilnaZoomFit === 'page') setVilnaPageZoom(vilnaFitPageZoom(), { keepFit: true });
  else applyVilnaPageZoom();
}
window.addEventListener('dafsync:vilna-page', (event) => {
  if (event.detail?.reason === 'map' || event.detail?.reason === 'status') requestAnimationFrame(refitVilnaPage);
});
window.addEventListener('resize', () => {
  clearTimeout(state.vilnaRefitTimer);
  state.vilnaRefitTimer = setTimeout(refitVilnaPage, 150);
});
addDafPageCredit();
applyVilnaPageZoom();

// Native two-finger pinch zoom for the standalone Vilna daf.  A single
// finger remains ordinary scrolling/panning; only a genuine two-touch
// gesture is intercepted.  Keep the point between the reader's fingers in
// the same place while scaling so the page zooms toward what they are
// looking at instead of pulling toward its top-left transform origin.
let vilnaPinchGesture = null;

function vilnaTouchDistance(touches) {
  const dx = touches[1].clientX - touches[0].clientX;
  const dy = touches[1].clientY - touches[0].clientY;
  return Math.hypot(dx, dy);
}

function vilnaTouchMidpoint(touches, rect) {
  return {
    x: (touches[0].clientX + touches[1].clientX) / 2 - rect.left,
    y: (touches[0].clientY + touches[1].clientY) / 2 - rect.top,
  };
}

const vilnaScroll = $('dafScroll');
vilnaScroll?.addEventListener('touchstart', (event) => {
  if (event.touches.length !== 2 || $('vilnaPlaceholder')?.hidden) return;
  const rect = vilnaScroll.getBoundingClientRect();
  const midpoint = vilnaTouchMidpoint(event.touches, rect);
  const startZoom = state.vilnaPageZoom;
  vilnaPinchGesture = {
    distance: Math.max(1, vilnaTouchDistance(event.touches)),
    zoom: startZoom,
    contentX: (vilnaScroll.scrollLeft + midpoint.x) / startZoom,
    contentY: (vilnaScroll.scrollTop + midpoint.y) / startZoom,
  };
  event.preventDefault();
}, { passive: false });

// touchmove can fire far more often than the display can repaint (many
// mobile browsers dispatch it every few milliseconds during a real
// two-finger drag) -- and each one here forces a synchronous layout read
// (getBoundingClientRect) plus a scroll-position write, the textbook
// layout-thrashing pattern. Reported as the whole page locking up while
// pinch-zooming the daf specifically inside Split View, whose daf pane is
// the full viewport rather than the small embedded card this same
// pre-existing handler had only ever run against before -- the identical
// per-event cost now repaints and re-composites a much larger surface, on
// mobile hardware, however many times a millisecond touchmove fires.
// Coalescing to at most once per animation frame (only the latest touch
// positions matter -- an intermediate frame's positions are never seen
// once a newer one has landed) bounds that cost to the display's own
// refresh rate regardless of how fast raw touch events arrive.
let vilnaPinchRafPending = false;
let vilnaPinchLatestTouches = null;
vilnaScroll?.addEventListener('touchmove', (event) => {
  if (!vilnaPinchGesture || event.touches.length !== 2) return;
  event.preventDefault();
  vilnaPinchLatestTouches = [
    { clientX: event.touches[0].clientX, clientY: event.touches[0].clientY },
    { clientX: event.touches[1].clientX, clientY: event.touches[1].clientY },
  ];
  if (vilnaPinchRafPending) return;
  vilnaPinchRafPending = true;
  requestAnimationFrame(() => {
    vilnaPinchRafPending = false;
    if (!vilnaPinchGesture || !vilnaPinchLatestTouches) return;
    const touches = vilnaPinchLatestTouches;
    const rect = vilnaScroll.getBoundingClientRect();
    const midpoint = vilnaTouchMidpoint(touches, rect);
    const ratio = vilnaTouchDistance(touches) / vilnaPinchGesture.distance;
    const nextZoom = Math.max(VILNA_ZOOM_MIN, Math.min(VILNA_ZOOM_MAX, vilnaPinchGesture.zoom * ratio));
    setVilnaPageZoom(nextZoom, { align: false });
    vilnaScroll.scrollLeft = vilnaPinchGesture.contentX * nextZoom - midpoint.x;
    vilnaScroll.scrollTop = vilnaPinchGesture.contentY * nextZoom - midpoint.y;
  });
}, { passive: false });

function finishVilnaPinch(event) {
  if (event.touches.length < 2) vilnaPinchGesture = null;
}
vilnaScroll?.addEventListener('touchend', finishVilnaPinch, { passive: true });
vilnaScroll?.addEventListener('touchcancel', finishVilnaPinch, { passive: true });
$('videoInput').addEventListener('change', (event) => handleVideoFile(event.target.files?.[0]));
$('loadVideoUrlButton').addEventListener('click', loadVideoFromUrl);
$('videoUrl').addEventListener('keydown', (event) => { if (event.key === 'Enter') loadVideoFromUrl(); });
$('loadDafButton').addEventListener('click', () => loadDaf());
$('dafRef').addEventListener('keydown', (event) => { if (event.key === 'Enter') loadDaf(); });
$('alignmentInput').addEventListener('change', (event) => importAlignment(event.target.files?.[0]));
$('transcriptInput').addEventListener('change', (event) => importTranscript(event.target.files?.[0]));
$('exportButton').addEventListener('click', exportAlignment);
$('publishAlignmentButton')?.addEventListener('click', publishAlignment);
$('evenSpacingButton').addEventListener('click', () => resetEvenSpacing(false));
// Optional chaining: this button only exists on pages with the alignment
// editor's phrase-splitting UI (player/studio) -- not watch/index.html or
// browse/index.html, which otherwise share this same top-level script.
$('phraseEditModeButton')?.addEventListener('click', togglePhraseEditMode);
$('vilnaMarkModeButton')?.addEventListener('click', toggleVilnaMarkMode);
$('vilnaUnmatchedToggleButton')?.addEventListener('click', () => {
  state.showUnmatchedWords = !state.showUnmatchedWords;
  const button = $('vilnaUnmatchedToggleButton');
  button?.classList.toggle('active', state.showUnmatchedWords);
  button?.setAttribute('aria-pressed', String(state.showUnmatchedWords));
  renderVilnaUnmatchedWords();
});
$('vilnaMarkSaveButton')?.addEventListener('click', saveVilnaMarkChanges);
$('vilnaMarkDiscardButton')?.addEventListener('click', discardVilnaMarkChanges);
$('vilnaSelectTextModeButton')?.addEventListener('click', toggleVilnaSelectTextMode);
$('vilnaSelectTextClearButton')?.addEventListener('click', clearTextSelection);
$('vilnaSelectTextAddNoteButton')?.addEventListener('click', () => {
  const selection = state.textSelection;
  if (selection?.runs?.length) window.DafNotesComposer?.openForSelection(selection.runs);
});
// The editor sits in the same grid column as the daf card (see the HTML
// comment above #editor) so correcting the sync stays parallel with the
// video instead of scrolling to a full-width section below it -- the two
// are mutually exclusive in that column, not stacked. Below 1120px that
// grid collapses to one column (no room for side-by-side on a phone), so
// the "editing" class instead pins the video to the top of the screen
// while editing (see player/index.html's inline <style>), keeping it in
// view as the phrase list scrolls beneath it -- parallel via sticky
// positioning rather than columns, on screens too narrow for columns.
//
// Below 1120px, the full player card (video, playback controls, the
// "Mark here & advance" bar, and the "now discussing" text) is taller
// than a phone screen on its own -- sticking the whole thing while
// editing would leave no room to see the editor at all. So on those
// narrow widths only, the marking bar and now-learning block move into
// the editor itself while editing (they scroll with the phrase list
// instead), leaving just the compact video + basic playback controls in
// the sticky card. The M key still marks the current phrase regardless of
// where these elements are rendered. Above 1120px the side-by-side column
// layout already has room for the full card next to the editor, so
// nothing moves there -- this only applies where a plain 2-column view
// isn't an option in the first place.
const markingBar = document.querySelector('.marking-bar');
const nowLearning = document.querySelector('.now-learning');
const playerCard = document.querySelector('.player-card');
const narrowLayoutQuery = window.matchMedia('(max-width: 1120px)');
$('editModeButton').addEventListener('click', () => {
  $('dafCard').hidden = true;
  editor.hidden = false;
  document.querySelector('.watch-layout')?.classList.add('editing');
  if (narrowLayoutQuery.matches) {
    const editorList = editor.querySelector('.editor-list');
    editor.insertBefore(markingBar, editorList);
    editor.insertBefore(nowLearning, editorList);
  }
});
$('closeEditorButton').addEventListener('click', () => {
  editor.hidden = true;
  $('dafCard').hidden = false;
  document.querySelector('.watch-layout')?.classList.remove('editing');
  playerCard.appendChild(markingBar);
  playerCard.appendChild(nowLearning);
  renderVilnaPage();
});

document.querySelectorAll('.source-tab').forEach((tab) => {
  tab.addEventListener('click', () => setSourcePanel(tab.dataset.sourcePanel));
});

// Auto-scroll should defer to the reader: a manual wheel/touch scroll inside the
// daf pane suspends the follow-the-video auto-scroll for a few seconds so it
// doesn't yank the view back down mid-gesture. It resumes on its own after
// the cooldown, or immediately once the reader clicks a phrase to seek.
const markManualScroll = () => { state.lastManualScrollAt = Date.now(); };
const dafScrollEl = $('dafScroll');
dafScrollEl?.addEventListener('wheel', markManualScroll, { passive: true });
dafScrollEl?.addEventListener('touchmove', markManualScroll, { passive: true });
// Scrollbar drags and keyboard scrolling never fire wheel/touchmove. Ignore
// the bursts that follow our own scrollIntoView.
dafScrollEl?.addEventListener('scroll', () => {
  if (performance.now() < (state.programmaticScrollUntil || 0)) return;
  markManualScroll();
}, { passive: true });
dafScrollEl?.addEventListener('keydown', (event) => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markManualScroll();
});

// Auto-hides the custom control bar (scrubber + play/volume/settings row)
// after a few seconds of inactivity, rather than leaving it permanently
// docked over the bottom of the video. Shown again briefly when the video
// first cues, and after that only while the reader's pointer is actually
// over the video frame -- touch has no hover, so a tap does the same job
// there. Never hides mid-drag on the scrubber (state.seeking), while the
// speed/quality gear is open (#videoSettings), or while Reading Mode's own
// floating mini-player is being dragged/resized (#readingVideoFloat's
// is-dragging/is-resizing) -- each means the reader's attention is on the
// controls (or the player itself), not idly away from the video.
// controlsShouldStayVisible below holds the full set; a mouse resting on
// the bar, focus-visible inside it, and the speed control's own listbox
// being open are what stop the bar disappearing out from under a reader
// mid-press or behind a menu they're still choosing from, and carry their
// own explanation there.
const CONTROLS_AUTO_HIDE_MS = 2800;
let controlsHideTimer = null;
// True only while a MOUSE is resting somewhere on the bar or the timeline.
// See the pointerover/pointerout listeners below for why touch never sets it.
let pointerRestingOnControls = false;
const CONTROLS_HOVER_SELECTOR = '.player-controls, .scrubber-wrap';

// The bar used to fade out from under a pointer that was still sitting on it.
// A stationary mouse generates no mousemove, and mousemove is the only thing
// that re-armed the timeout -- so aiming at a control for longer than
// CONTROLS_AUTO_HIDE_MS left .player-controls at opacity:0/pointer-events:none
// with the reader's pointer parked right on top of it. The press then landed
// on .player-wake-layer (which is pointer-events:auto exactly while the
// controls are hidden) and did nothing but bring the bar back; the control
// underneath never saw it.
//
// Reported three times over as "the 1x button does nothing." Every control
// has the same dead first press, but the speed pill is where it actually
// gets noticed: reading what the rate currently says is what costs the 2.8
// seconds, and unlike a play or fullscreen button -- which the second press
// then works, indistinguishably from the first having been slow -- a menu
// that never opened reads unambiguously as a broken button. It also survived
// two attempted fixes (#124's playbackRate resync, #126's hit area) because
// both were about a bar that was on screen: neither could see a bar that had
// already gone.
//
// The fade also killed the menu once it HAD opened. A native <select> popup
// takes the pointer for as long as it is up, so no mousemove reaches the
// page while the reader is choosing a speed; 2.8s later the bar hid and the
// browser dismissed the popup out from under them. Focus stays on the select
// the whole time its popup is open, which is what the focus guard covers --
// :focus-visible rather than plain focus because Chrome leaves an ordinary
// mouse-clicked <button> focused but NOT focus-visible, so guarding on bare
// activeElement would pin the bar open for good after any click on it, while
// a <select> (and anything reached by keyboard) is focus-visible and does
// need the bar to stay.
function controlsShouldStayVisible() {
  const readingFloat = $('readingVideoFloat');
  if ($('videoSettings')?.open || state.seeking
      || readingFloat?.classList.contains('is-dragging')
      || readingFloat?.classList.contains('is-resizing')) return true;
  if (pointerRestingOnControls) return true;
  // The speed control's own listbox (player-chrome.js) is a plain button
  // plus a menu this file draws itself, not a native popup the browser
  // could silently dismiss -- but it still must not be hidden BEHIND a bar
  // that fades out from underneath it while it's open, the same reason the
  // gear's own settings panel is covered by the videoSettings check above.
  // This used to instead special-case document.activeElement.tagName ===
  // 'SELECT', back when that control really was a native <select>; reading
  // its own aria-expanded is what replaced it when the <select> did.
  if ($('speedSelect')?.getAttribute('aria-expanded') === 'true') return true;
  const active = document.activeElement;
  return !!(active && active.closest?.(CONTROLS_HOVER_SELECTOR) && active.matches(':focus-visible'));
}

// A finger tap on the picture while the controls are up puts them away at
// once, unless something is holding them open (a menu, a scrub).
function hideVideoControls() {
  const frame = $('videoFrame');
  if (!frame || controlsShouldStayVisible()) return;
  if (controlsHideTimer) clearTimeout(controlsHideTimer);
  frame.classList.add('controls-hidden');
  hideScrubPreview();
  if (state.splitViewEnabled && !splitChromeShouldStayVisible()) {
    document.body.classList.add('split-chrome-hidden');
  }
}

// True for the mouse events a browser makes up after a touch (see the frame
// listeners below): they arrive within a few hundred milliseconds of it.
let lastTouchAt = -Infinity;
for (const type of ['touchstart', 'touchend']) {
  document.addEventListener(type, () => { lastTouchAt = performance.now(); }, { capture: true, passive: true });
}
function mouseEventFromTouch() {
  return performance.now() - lastTouchAt < 800;
}

function showVideoControls() {
  const frame = $('videoFrame');
  if (!frame) return;
  frame.classList.remove('controls-hidden');
  if (state.splitViewEnabled) showSplitChrome();
  if (controlsHideTimer) clearTimeout(controlsHideTimer);
  // Re-arm rather than abandon the timer while something is holding the bar
  // open. Every one of those conditions ends without necessarily producing
  // another mousemove over the frame -- closing the gear menu, finishing a
  // scrub, dismissing the speed menu, moving off the bar and out of the
  // window -- and simply returning left the bar docked until one happened to
  // come along, which on a YouTube shiur (whose iframe swallows them) could
  // be never.
  const tick = () => {
    if (controlsShouldStayVisible()) { controlsHideTimer = setTimeout(tick, CONTROLS_AUTO_HIDE_MS); return; }
    frame.classList.add('controls-hidden');
    hideScrubPreview();
    // The Split mode row covers the top of a short phone video. It leaves
    // with the player chrome instead of staying parked on the picture.
    if (state.splitViewEnabled && !splitChromeShouldStayVisible()) {
      document.body.classList.add('split-chrome-hidden');
    }
  };
  controlsHideTimer = setTimeout(tick, CONTROLS_AUTO_HIDE_MS);
}

(() => {
  const frame = $('videoFrame');
  if (!frame) return;
  // After a finger tap the browser also fires imitation mouse events
  // (mouseenter, mousemove) at the same spot. Taken as a real mouse, they
  // showed the controls again right after a tap had put them away.
  frame.addEventListener('mousemove', () => { if (!mouseEventFromTouch()) showVideoControls(); });
  frame.addEventListener('mouseenter', () => { if (!mouseEventFromTouch()) showVideoControls(); });
  frame.addEventListener('touchstart', showVideoControls, { passive: true });
  // Delegated on the frame (which is in every page's markup) rather than
  // bound to .player-controls itself, because player-chrome.js builds that
  // bar from a separate deferred script and may not have run yet. pointerover
  // fires on each element the pointer crosses, so moving between controls
  // keeps this true and moving onto the video clears it.
  //
  // Mouse only: on a touchscreen the hover/pointerover state sticks wherever
  // the last tap landed, so honouring touch here would pin the bar open for
  // good after any tap on it. Touch keeps the unchanged timeout behaviour --
  // it has no resting pointer to be robbed of a press in the first place.
  frame.addEventListener('pointerover', (event) => {
    if (event.pointerType !== 'mouse') return;
    pointerRestingOnControls = !!event.target?.closest?.(CONTROLS_HOVER_SELECTOR);
  });
  frame.addEventListener('pointerout', (event) => {
    if (event.pointerType !== 'mouse') return;
    if (!event.relatedTarget || !frame.contains(event.relatedTarget)) pointerRestingOnControls = false;
  });
})();

let scrubSeekTimer = 0;
function applyScrubSeek(time, allowSeekAhead) {
  armPendingSeek(time);
  if (state.playerType === 'youtube') {
    coverYouTubeSeek();
    if (state.youtubeReady && state.youtubePlayer?.seekTo) seekYouTubePlayer(time, allowSeekAhead);
    else state.queuedSeek = { time, allowSeekAhead };
  } else if (htmlVideo.readyState >= 1) {
    cancelHtmlSeekCheck();
    htmlVideo.currentTime = time;
  }
}
function handleScrubInput(event) {
  state.seeking = true;
  const time = Number(event.target.value);
  armPendingSeek(time);
  scrubberEls.forEach((el) => { if (el !== event.target) el.value = event.target.value; });
  $('currentTime').textContent = formatTime(time);
  updateScrubberFill();
  updateActiveSegment(true, time);
  window.clearTimeout(scrubSeekTimer);
  scrubSeekTimer = window.setTimeout(() => applyScrubSeek(time, false), 150);
}
function handleScrubChange(event) {
  const time = Number(event.target.value);
  window.clearTimeout(scrubSeekTimer);
  state.seeking = false;
  seek(time, true);
}
for (const el of scrubberEls) {
  el.addEventListener('input', handleScrubInput);
  el.addEventListener('change', handleScrubChange);
}
// The thumb is drawn outside the input's old 4px box, so a touch drag that
// starts on the thumb never hits the range and never seeks. A captured
// pointer drag seeks from the finger's x for touch and pen. Mouse keeps
// the native range behavior.
// The native range centres its thumb between thumb/2 and width - thumb/2,
// and mouse input uses that mapping. Touch uses the same one, and the red
// fill in styles.css ends at the same point, so the place pressed is where
// the thumb lands and where the played portion ends, on every input.
function scrubThumbPx(el) {
  const value = parseFloat(getComputedStyle(el).getPropertyValue('--scrub-thumb'));
  return Number.isFinite(value) ? value : 15;
}
function scrubTimeFromClientX(el, clientX) {
  const rect = el.getBoundingClientRect();
  const inset = Math.min(rect.width / 4, scrubThumbPx(el) / 2);
  const span = Math.max(1, rect.width - inset * 2);
  const fraction = Math.min(1, Math.max(0, (clientX - rect.left - inset) / span));
  const min = Number(el.min) || 0;
  const max = Number(el.max) || 0;
  const step = Number(el.step) > 0 ? Number(el.step) : 0.01;
  const stepped = Math.round((min + (max - min) * fraction) / step) * step;
  return Math.min(max, Math.max(min, stepped));
}
// The track thickens and the thumb grows while a drag is in progress, the
// way YouTube's does, for mouse and touch alike.
for (const el of scrubberEls) {
  el.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    el.classList.add('is-scrubbing');
    const done = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      el.classList.remove('is-scrubbing');
      document.removeEventListener('pointerup', done, true);
      document.removeEventListener('pointercancel', done, true);
    };
    document.addEventListener('pointerup', done, true);
    document.addEventListener('pointercancel', done, true);
  });
  // Arrow keys on a native range move one `step` (0.01s here), which did
  // nothing a reader could see. Seek in steps a listener can use instead.
  el.addEventListener('keydown', (event) => {
    const steps = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 10, PageDown: -10 };
    const max = Number(el.max) || 0;
    let time;
    if (event.key in steps) time = (Number(el.value) || 0) + steps[event.key] * (event.shiftKey ? 2 : 1);
    else if (event.key === 'Home') time = 0;
    else if (event.key === 'End') time = Math.max(0, max - 1);
    else return;
    event.preventDefault();
    showVideoControls();
    el.value = String(Math.min(max, Math.max(0, time)));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
for (const el of scrubberEls) {
  el.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    el.setPointerCapture?.(event.pointerId);
    const seekAt = (clientX, commit) => {
      const time = scrubTimeFromClientX(el, clientX);
      el.value = String(time);
      el.dispatchEvent(new Event(commit ? 'change' : 'input', { bubbles: true }));
    };
    seekAt(event.clientX, false);
    const move = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      seekAt(ev.clientX, false);
      ev.preventDefault();
    };
    const end = (ev) => {
      if (ev.pointerId !== event.pointerId) return;
      seekAt(ev.clientX, true);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    event.preventDefault();
  });
}
scrubber.addEventListener('pointermove', handleScrubPointer);
scrubber.addEventListener('pointerenter', handleScrubPointer);
scrubber.addEventListener('pointerleave', hideScrubPreview);
scrubber.addEventListener('pointerup', hideScrubPreview);
scrubber.addEventListener('pointercancel', hideScrubPreview);
scrubber.addEventListener('blur', hideScrubPreview);
for (const el of scrubberEls) {
  el.addEventListener('change', hideScrubPreview);
}
for (const el of volumeSliderEls) el.addEventListener('input', (event) => setVolume(Number(event.target.value)));
for (const button of muteButtonEls) button.addEventListener('click', () => setMuted(!state.muted));
for (const button of vaaterButtonEls) button.addEventListener('click', skipToNextReading);
updateVaaterButtonUi(0);

function switchDafView(mode) {
  // Not every page that loads app.js has all three views -- watch/index.html
  // and browse/index.html only have Text/Vilna page, no Scan -- so each
  // target element is optional here, unlike dafPage (present everywhere).
  document.querySelectorAll('.view-switch button').forEach((item) => item.classList.toggle('active', item.dataset.view === mode));
  document.querySelector('.daf-card')?.setAttribute('data-daf-view', mode);
  dafPage.hidden = mode !== 'text';
  const vilnaPlaceholder = $('vilnaPlaceholder');
  if (vilnaPlaceholder) vilnaPlaceholder.hidden = mode !== 'page';
  if (document.body.classList.contains('split-tools-open')) mountPhoneSplitOverlay();
  const scanPlaceholder = $('scanPlaceholder');
  if (scanPlaceholder) scanPlaceholder.hidden = mode !== 'scan';
  if (mode === 'page') renderVilnaPage();
  // Only reset to a fresh entry screen the first time the reader lands on
  // Scan with nothing captured yet -- once a photo's been scanned (matched
  // or still mid-align) via the legacy flow, switching away to Text/Vilna
  // page and back (see the Sefaria/scanned-photo toggle) must not throw
  // that work away. The live scanner (see scan-live.js) is the default
  // entry point; scanUseLegacyFlow is set only by its own "Use photo scan
  // instead" link, and only for the rest of this page's session.
  if (mode === 'scan') {
    if (!state.scanPhotoDataUrl) {
      if (state.scanUseLegacyFlow || !window.ScanLive) resetScanUi();
      else window.ScanLive.start();
    }
    if (scanPlaceholder) prewarmScanDetection();
  } else {
    stopScanCamera(); // don't leave the camera light on if the reader navigates away mid-frame
    window.ScanLive?.stop();
  }
}

for (const button of document.querySelectorAll('.view-switch button')) {
  button.addEventListener('click', () => switchDafView(button.dataset.view));
}

for (const button of document.querySelectorAll('.sync-method-switch button[data-method]')) {
  button.addEventListener('click', () => switchSyncMethod(button.dataset.method));
}

$('scanCameraOpenButton')?.addEventListener('click', openScanCamera);
$('scanCameraCancelButton')?.addEventListener('click', () => {
  stopScanCamera();
  $('scanIntro').hidden = false;
});
// Drives the visual header-band guide's height from state.scanHeaderBandFraction
// (see its own comment) -- the CSS rule's own height:5% is just a static
// fallback for the instant before this first runs. Also called by the debug
// slider below on every drag, so the guide always reflects whatever value
// confirmScan() would actually send.
function applyScanHeaderBandHeight() {
  const band = $('scanCameraHeaderBand');
  if (band) band.style.height = `${state.scanHeaderBandFraction * 100}%`;
}
applyScanHeaderBandHeight();

// Wires up the ?debugScan=1-only header-band slider (see its markup's own
// comment for why this isn't a normal user-facing control). Reads the flag
// once at load -- there's no legitimate reason it would change mid-session,
// so no need to re-check on every scan.
const SCAN_DEBUG = new URLSearchParams(location.search).get('debugScan') === '1';
function initScanDebugControls() {
  const wrap = $('scanCameraDebugControls');
  const slider = $('scanHeaderBandSlider');
  if (!wrap || !slider || !SCAN_DEBUG) return; // stays hidden -- nothing to wire up
  wrap.hidden = false;
  slider.min = String(SCAN_HEADER_BAND_FRACTION_MIN);
  slider.max = String(SCAN_HEADER_BAND_FRACTION_MAX);
  slider.value = String(state.scanHeaderBandFraction);
  const label = $('scanHeaderBandSliderValue');
  const updateLabel = () => { label.textContent = `${Math.round(state.scanHeaderBandFraction * 100)}%`; };
  updateLabel();
  slider.addEventListener('input', () => {
    state.scanHeaderBandFraction = Number(slider.value);
    applyScanHeaderBandHeight();
    updateLabel();
  });
}
initScanDebugControls();
$('scanCameraShutterButton')?.addEventListener('click', handleScanCameraCapture);
$('scanCameraConfirmCropButton')?.addEventListener('click', handleScanCameraConfirmCrop);
$('scanCameraLibraryButton')?.addEventListener('click', () => $('scanLibraryInput').click());
$('scanCameraInput')?.addEventListener('change', (event) => handleScanFileSelected(event.target.files?.[0]));
$('scanLibraryInput')?.addEventListener('change', (event) => handleLibraryPhotoSelected(event.target.files?.[0]));
$('scanCameraPhotoWrap')?.addEventListener('pointerdown', handleScanCropPointerDown);
$('scanCameraPhotoWrap')?.addEventListener('pointermove', handleScanCropPointerMove);
$('scanCameraPhotoWrap')?.addEventListener('pointerup', handleScanCropPointerUp);
$('scanCameraPhotoWrap')?.addEventListener('pointercancel', handleScanCropPointerUp);
$('scanRetakeButton')?.addEventListener('click', resetScanUi);
$('scanAgainButton')?.addEventListener('click', resetScanUi);
$('scanConfirmButton')?.addEventListener('click', confirmScan);
$('scanRepositionButton')?.addEventListener('click', handleScanRepositionButton);
for (const handle of document.querySelectorAll('.scan-corner-handle')) {
  handle.addEventListener('pointerdown', handleScanCornerPointerDown);
}
document.addEventListener('pointermove', handleScanCornerPointerMove);
document.addEventListener('pointerup', handleScanCornerPointerUp);
$('scanResultWrap')?.addEventListener('pointerdown', handleScanResultPointerDown);
$('scanResultWrap')?.addEventListener('pointermove', handleScanResultPointerMove);
$('scanResultWrap')?.addEventListener('pointerup', handleScanResultPointerUp);
$('scanResultWrap')?.addEventListener('pointercancel', handleScanResultPointerUp);
$('scanResultWrap')?.addEventListener('wheel', handleScanResultWheel, { passive: false });
$('scanResultWrap')?.addEventListener('click', suppressScanResultClickAfterDrag, { capture: true });
document.querySelectorAll('#scanShiurToggle .shiur-variant-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    setActiveShiurVariant('scanShiurToggle', button.dataset.variant);
    switchScanVideo();
  });
});
document.querySelectorAll('#scanLanguageToggle .language-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    setActiveLanguage('scanLanguageToggle', button.dataset.language);
    switchScanVideo();
  });
});
// Standard (tesseract) vs Google Vision -- just sets which option is
// .active; confirmScan reads it (via activeShiurVariant) at scan time, no
// immediate side effect the way the two toggles above have (switchScanVideo
// re-renders an already-scanned result; this only matters for the NEXT
// scan).
document.querySelectorAll('#scanEngineToggle .shiur-variant-option').forEach((button) => {
  button.addEventListener('click', () => {
    setActiveShiurVariant('scanEngineToggle', button.dataset.variant);
  });
});
$('scanUseTesseractButton')?.addEventListener('click', () => confirmScan('tesseract'));
$('scanUseVisionButton')?.addEventListener('click', () => confirmScan('google-vision'));
document.querySelectorAll('#scanAmudToggle .amud-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    switchScanAmud(button.dataset.side);
  });
});

$('helpButton').addEventListener('click', () => $('helpDialog').showModal());
$('closeHelp').addEventListener('click', () => $('helpDialog').close());
$('helpDialog').addEventListener('click', (event) => {
  const rect = event.currentTarget.getBoundingClientRect();
  const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  if (outside) event.currentTarget.close();
});

function keyboardTargetBlocksPlayback(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true') return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    // Buttons are not typing. Checkboxes, radios and sliders keep their
    // own keys. Space/k still play when a player <button> is focused.
    return !['button', 'submit', 'reset', 'file'].includes(type);
  }
  const role = el.getAttribute?.('role');
  return role === 'slider' || role === 'separator';
}

function keyFocusIsInteractive(event) {
  const el = event.target;
  if (!el || el === document.body || el === document.documentElement) return false;
  return Boolean(el.closest?.('input, textarea, select, button, a, [role="button"], [role="slider"], [role="tab"], [contenteditable="true"], #dafScroll, .daf-scroll'));
}

function canMarkTimestamps() {
  return document.body.classList.contains('is-admin') || location.pathname.includes('/studio');
}

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (keyboardTargetBlocksPlayback(event.target)) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : '';
  if (event.code === 'Space' || key === 'k') {
    event.preventDefault();
    event.stopPropagation();
    togglePlay();
    return;
  }
  if (key === 'j' || key === 'l') {
    event.preventDefault();
    event.stopPropagation();
    seek(getCurrentTime() + (key === 'j' ? -10 : 10));
    return;
  }
  if (keyFocusIsInteractive(event)) return;
  if (event.code === 'ArrowLeft') { event.preventDefault(); seek(getCurrentTime() - 5); }
  if (event.code === 'ArrowRight') { event.preventDefault(); seek(getCurrentTime() + 5); }
  if (!canMarkTimestamps()) return;
  if (key === 'm') { event.preventDefault(); markHereAndAdvance(); }
  if (event.key === '[') selectEditingIndex(state.editingIndex - 1);
  if (event.key === ']') selectEditingIndex(state.editingIndex + 1);
}, true);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopYouTubePoll();
  else if (state.playerType === 'youtube' && !isPaused()) startYouTubePoll();
});

renderDaf();
ensureReaderNotes();
updateAlignmentStatus();
updateScrubberFill();
updatePlayUi();

// ---------------------------------------------------------------------------
// Sync-from-video dialog: pick a tractate/daf/amud reading list, then process
// a caption-box video either locally (via the DafSync desktop app's
// companion server on 127.0.0.1) or on our server (Google Drive + GitHub
// Actions, via a Netlify Function relay that holds the trigger token).
// ---------------------------------------------------------------------------

const LOCAL_SERVER_BASE = 'http://127.0.0.1:8765';
const TRIGGER_ENDPOINT = '/api/trigger-ocr-job';
const TRIGGER_VOICE_ENDPOINT = '/api/trigger-voice-job';

const syncState = {
  talmudByName: {},
  tractateNames: [],
  readings: [],
  localVideoFile: null,
  pollTimer: null,
  appReady: false
};

function amudimForDaf(entry, daf) {
  const sides = [];
  for (const side of ['a', 'b']) {
    if (daf === entry.endDaf && side === 'b' && entry.endSide === 'a') continue;
    if (entry.skipAmudim.includes(`${daf}${side}`)) continue;
    sides.push(side);
  }
  return sides;
}

function dafOptionsFor(entry) {
  const options = [];
  for (let d = entry.startDaf; d <= entry.endDaf; d++) {
    if (amudimForDaf(entry, d).length) options.push(d);
  }
  return options;
}

// Fetches list-synced-dapim.mjs's { "<Tractate>": { "<daf><amud>":
// ["regularEn",...] } } map once and caches it on state -- shared by the
// Daf browser's own picker (loadTalmudIndex, gated to browseMode) and the
// scan feature's video-variant picker (showScanResult), which needs the
// exact same "which combos are actually synced for this daf" answer but on
// pages where browseMode is false. state.syncedDapim starts null and
// becomes {} even on failure, so that alone is the "already tried" memo --
// callers never need their own separate loaded-flag.
async function ensureSyncedDapimLoaded() {
  if (state.syncedDapim) return state.syncedDapim;
  try {
    const response = await fetch('/api/list-synced-dapim');
    state.syncedDapim = response.ok ? await response.json() : {};
  } catch {
    state.syncedDapim = {};
  }
  return state.syncedDapim;
}

// The dapim with at least one video linked (the library's catalog), as
// { "<Tractate>": Set(daf) } -- so the picker can tell "a video exists but its
// sync hasn't finished" (nothing to tap-to-play yet) from "no video at all".
// Memoised on state; a failed fetch just means no dapim are marked.
async function ensureVideoCatalogLoaded() {
  if (state.videoDapim) return state.videoDapim;
  state.videoDapim = {};
  try {
    const response = await fetch('/api/get-catalog');
    const data = response.ok ? await response.json() : {};
    state.videoCatalog = data;
    for (const [tractate, rows] of Object.entries(data.tractates || {})) {
      state.videoDapim[tractate] = new Set((Array.isArray(rows) ? rows : []).map((row) => Number(row.daf)));
    }
  } catch { /* the picker simply marks fewer dapim */ }
  return state.videoDapim;
}

async function loadTalmudIndex() {
  if (!syncState.tractateNames.length) {
    const response = await fetch('/talmud_index.json');
    const data = await response.json();
    for (const t of data.tractates) syncState.talmudByName[t.name] = t;
    syncState.tractateNames = data.tractates.map((t) => t.name);
  }
  // The Daf browser only wants dapim that already have both a synced
  // alignment and page word-position data (see list-synced-dapim.mjs and
  // amudimForDaf's own check below) -- fetched here (browseMode) and lazily
  // by the scan feature's own video-variant picker (see
  // ensureSyncedDapimLoaded/showScanResult), gated so every other page's
  // picker (which is for picking *any* daf, including ones still needing a
  // sync) is unaffected.
  if (state.browseMode) await Promise.all([ensureSyncedDapimLoaded(), ensureVideoCatalogLoaded()]);
  // Every tractate picker (the reader-facing daf reference picker, the
  // admin sync dialog, the studio catalog grid) now offers the full Daf
  // Yomi cycle -- all 36 tractates in talmud_index.json -- not just a
  // single pilot tractate. A tractate with nothing synced yet just shows
  // an empty picker/grid for that selection, same as any other unsynced
  // daf.
  const activeTractateNames = syncState.tractateNames;
  const optionsHtml = activeTractateNames
    .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
  $('syncTractateSelect').innerHTML = optionsHtml;
  $('syncTractateSelect').disabled = activeTractateNames.length <= 1;
  onSyncTractateChange();
  if ($('dafTractateSelect') && !$('dafTractateSelect').options.length) {
    // Every masechta: the printed daf is there for all of Shas. Which dapim
    // have a shiur to bring up is the word menu's business (bookShiurimFor).
    const dafPickerTractateNames = activeTractateNames;
    $('dafTractateSelect').innerHTML = dafPickerTractateNames
      .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(displayTractate(name))}</option>`).join('');
    $('dafTractateSelect').disabled = dafPickerTractateNames.length <= 1;
    refreshDafPickerOptions();
  }
}

// Shared by both the sync dialog's tractate/daf/amud picker and the main
// "daf reference" picker -- same talmud_index.json data, same daf-existence
// and amud-availability rules, just different element IDs.
function populateAmudToggle(toggleId, sides) {
  const buttons = document.querySelectorAll(`#${toggleId} .amud-option`);
  buttons.forEach((button) => {
    const available = sides.includes(button.dataset.side);
    button.disabled = !available;
    button.classList.toggle('active', available && button.classList.contains('active'));
  });
  if (![...buttons].some((button) => button.classList.contains('active') && !button.disabled)) {
    buttons.forEach((button) => button.classList.toggle('active', button.dataset.side === sides[0]));
  }
}

function activeAmud(toggleId) {
  const active = document.querySelector(`#${toggleId} .amud-option.active`);
  return active ? active.dataset.side : 'a';
}

// "Regular" vs "Chazarah Daf" -- unlike the amud toggle, both options are
// always valid regardless of which daf is selected, so there's no
// availability/disabling logic to mirror here.
function activeShiurVariant(toggleId) {
  const active = document.querySelector(`#${toggleId} .shiur-variant-option.active`);
  return active ? active.dataset.variant : 'regular';
}

function setActiveShiurVariant(toggleId, variant) {
  document.querySelectorAll(`#${toggleId} .shiur-variant-option`).forEach((button) => {
    button.classList.toggle('active', button.dataset.variant === variant);
  });
}

// "English" vs "Hebrew" -- the channel this site tracks publishes both as
// separate recordings (different speaker pace, not a translation of one
// another), so like the shiur-variant toggle above, both options are always
// valid regardless of which daf is selected.
function activeLanguage(toggleId) {
  const active = document.querySelector(`#${toggleId} .language-option.active`);
  return active ? active.dataset.language : 'en';
}

function setActiveLanguage(toggleId, language) {
  document.querySelectorAll(`#${toggleId} .language-option`).forEach((button) => {
    button.classList.toggle('active', button.dataset.language === language);
  });
}

function onSyncTractateChange() {
  const entry = syncState.talmudByName[$('syncTractateSelect').value];
  const options = dafOptionsFor(entry);
  $('syncDafSelect').innerHTML = options.map((d) => `<option value="${d}">${d}</option>`).join('');
  onSyncDafChange();
}

function onSyncDafChange() {
  const entry = syncState.talmudByName[$('syncTractateSelect').value];
  const daf = Number($('syncDafSelect').value);
  const sides = daf ? (amudimForDaf(entry, daf).length ? amudimForDaf(entry, daf) : ['a']) : ['a'];
  populateAmudToggle('syncAmudToggle', sides);
}

function currentSyncAmud() {
  return activeAmud('syncAmudToggle');
}

// --- Main "daf reference" picker (tractate / daf / amud dropdowns) --------
// Replaces free-text ref typing. #dafRef stays in the DOM (hidden) as the
// plain-string source of truth every other loadDaf()/loadAlignmentData()
// code path already reads and writes -- the picker just keeps it in sync.

function refreshDafPickerOptions() {
  const entry = syncState.talmudByName[$('dafTractateSelect').value];
  if (!entry) return;
  // Every daf of the tractate, not only the ones with a synced recording: the
  // page itself (the printed daf, and Live Follow) works for any daf, and a
  // list that stops at the last synced daf looked like a list that stops.
  // A daf with nothing synced says so, and stays page-only when picked.
  const options = dafOptionsFor(entry);
  const synced = state.browseMode && state.syncedDapim ? state.syncedDapim[entry.name] || {} : null;
  const hasRecording = (d) => !synced || ['a', 'b'].some((side) => (synced[`${d}${side}`] || []).length);
  const hasVideo = (d) => Boolean(state.videoDapim?.[entry.name]?.has(d));
  // A daf can have videos linked (they are in the library) and still nothing
  // to tap-to-play: a recording only counts once its sync has finished.
  const labelFor = (d) => {
    if (hasRecording(d)) return String(d);
    return `${d} · ${hasVideo(d) ? 'video not synced yet' : 'no recording yet'}`;
  };
  // The list opens on the first daf that has a synced recording (as it always
  // did, when it listed only those), not on the tractate's first daf.
  const firstRecorded = options.find(hasRecording);
  $('dafDafSelect').innerHTML = options
    .map((d) => `<option value="${d}"${d === firstRecorded ? ' selected' : ''}>${escapeHtml(labelFor(d))}</option>`).join('');
  refreshDafPickerAmud();
}

function refreshDafPickerAmud() {
  const entry = syncState.talmudByName[$('dafTractateSelect').value];
  // Mirrors refreshDafPickerOptions' own guard just above -- #dafTractateSelect's
  // value can legitimately have no matching entry here (a select's value
  // setter silently clears to "" for a value with no matching <option>,
  // which syncDafPickerFromRef can trigger for any ref whose tractate isn't
  // one of #dafTractateSelect's own options -- e.g. a stray/misspelled
  // tractate name, or this function running before loadTalmudIndex's own
  // fetch has populated the picker at all), and this function is called
  // unconditionally from syncDafPickerFromRef regardless of whether
  // refreshDafPickerOptions itself just returned early for exactly that
  // reason. Every other reader of syncState.talmudByName in this file
  // already guards the same way; this one didn't, and crashed the whole
  // page outright (reported directly, "Cannot read properties of undefined
  // (reading 'endDaf')" inside amudimForDaf).
  if (!entry) return;
  const daf = Number($('dafDafSelect').value);
  const sides = daf ? (amudimForDaf(entry, daf).length ? amudimForDaf(entry, daf) : ['a']) : ['a'];
  populateAmudToggle('dafAmudToggle', sides);
  refreshDafPickerVariantLanguage();
}

// Same naming scheme as youtube-channel-sync.mjs's/list-synced-dapim.mjs's
// own comboKeyFor -- kept in sync by hand (no shared-module loader for
// this project's plain, non-.mjs frontend script).
function comboKeyFor(variant, language) {
  return `${variant === 'chazarah' ? 'chazarah' : 'regular'}${language === 'he' ? 'He' : 'En'}`;
}

// Daf browser only: narrows which shiur-variant/language combos are
// offered to whatever's actually synced for the selected daf+amud (see
// list-synced-dapim.mjs) -- unlike the amud toggle, these two were
// previously always both valid regardless of which daf was picked (see
// activeShiurVariant's own comment above), which no longer holds once the
// picker itself is limited to already-synced dapim.
function refreshDafPickerVariantLanguage() {
  if (!state.browseMode || !state.syncedDapim) return;
  const tractate = $('dafTractateSelect')?.value;
  const daf = $('dafDafSelect')?.value;
  const amud = activeAmud('dafAmudToggle');
  const combos = state.syncedDapim[tractate]?.[`${daf}${amud}`] || [];
  if (!combos.length) return;

  document.querySelectorAll('#dafShiurToggle .shiur-variant-option').forEach((button) => {
    button.disabled = !combos.some((c) => c.startsWith(button.dataset.variant === 'chazarah' ? 'chazarah' : 'regular'));
  });
  document.querySelectorAll('#dafLanguageToggle .language-option').forEach((button) => {
    button.disabled = !combos.some((c) => c.endsWith(button.dataset.language === 'he' ? 'He' : 'En'));
  });

  // If the currently active variant+language combination together isn't
  // actually synced for this daf/amud, fall back to whichever combo is --
  // the same "don't leave the picker on an invalid selection" rule
  // populateAmudToggle already follows for amud.
  if (!combos.includes(comboKeyFor(activeShiurVariant('dafShiurToggle'), activeLanguage('dafLanguageToggle')))) {
    const fallback = combos[0];
    setActiveShiurVariant('dafShiurToggle', fallback.startsWith('chazarah') ? 'chazarah' : 'regular');
    setActiveLanguage('dafLanguageToggle', fallback.endsWith('He') ? 'he' : 'en');
  }
}

function dafPickerRef() {
  const tractate = $('dafTractateSelect').value;
  const daf = $('dafDafSelect').value;
  if (!tractate || !daf) return '';
  const variantSuffix = activeShiurVariant('dafShiurToggle') === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (activeLanguage('dafLanguageToggle') === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(state.maggid);
  return `${tractate} ${daf}${activeAmud('dafAmudToggle')}${variantSuffix}${languageSuffix}`;
}

// Shows a daf's printed page (and names it in the heading) without touching
// whatever video is loaded or playing -- the page on screen is its own state
// (state.browsePageRef), so this is also all that stepping to the next or
// previous amud does.
function showBrowsePage(ref) {
  state.browsePageRef = ref;
  const titleEl = $('dafTitle');
  // The book's own name: the amud, whichever shiur was last brought up.
  if (titleEl) titleEl.textContent = realDafRef(ref);
  renderVilnaPage();
  renderVideoChoice();
}

// The shiurim on the site for one daf: the default maggid's (regular / Chazarah,
// English / Hebrew) and every other maggid's, each a different video, from the
// catalog the Daf browser already loads. Distinct videos only.
const VIDEO_CHOICE_KINDS = [
  { key: 'regularEn', variant: 'regular', language: 'en', label: 'English' },
  { key: 'regularHe', variant: 'regular', language: 'he', label: 'Hebrew' },
  { key: 'chazarahEn', variant: 'chazarah', language: 'en', label: 'Chazarah Daf, English' },
  { key: 'chazarahHe', variant: 'chazarah', language: 'he', label: 'Chazarah Daf, Hebrew' },
];
const VIDEO_CHOICE_MAGGID_NAMES = {
  default: "R' Eli Stefansky · Mercaz Daf Yomi",
  bornstein: "R' Sruly Bornstein · Lakewood Daf Yomi",
};
function videoChoicesFor(tractate, daf) {
  const catalog = state.videoCatalog;
  if (!catalog || !tractate || !daf) return [];
  const sources = [
    { maggid: null, tractates: catalog.tractates },
    ...Object.entries(catalog.maggidim || {}).map(([id, entry]) => ({ maggid: id, tractates: entry?.tractates })),
  ];
  const seen = new Set();
  const choices = [];
  for (const source of sources) {
    const rows = Array.isArray(source.tractates?.[tractate]) ? source.tractates[tractate] : [];
    const row = rows.find((r) => Number(r.daf) === Number(daf));
    if (!row) continue;
    for (const kind of VIDEO_CHOICE_KINDS) {
      const entry = row[kind.key];
      if (!entry?.videoId || seen.has(entry.videoId)) continue;
      seen.add(entry.videoId);
      choices.push({
        maggid: source.maggid,
        variant: kind.variant,
        language: kind.language,
        videoId: entry.videoId,
        who: VIDEO_CHOICE_MAGGID_NAMES[source.maggid || 'default'] || source.maggid || 'Other',
        kind: kind.label,
        title: entry.label || '',
        liveBroadcast: Boolean(entry.liveBroadcast),
        ...(entry.source === 'lakewood' ? { source: 'lakewood', url: entry.url || '' } : {}),
      });
    }
  }
  // A livestream is not offered when the daf also has a finished upload.
  // The only recording being a livestream (already linked, left for the
  // owner to decide) still plays -- there is nothing else to select.
  const finished = choices.filter((choice) => !choice.liveBroadcast);
  return finished.length ? finished : choices;
}

// Lists them above the player when there is more than one; with one (or none) the
// page loads it on its own, as before, and the list stays hidden.
function renderVideoChoice() {
  const panel = $('videoChoice');
  if (!panel) return;
  const parsed = parseDafRef(state.browsePageRef || dafPickerRef());
  const choices = parsed ? videoChoicesFor(parsed.tractate, parsed.daf) : [];
  state.videoChoices = choices;
  panel.hidden = choices.length < 2;
  if (choices.length < 2) return;
  const loaded = state.videoSource?.videoId || null;
  $('videoChoiceTitle').textContent = `${choices.length} shiurim for ${parsed.tractate} ${parsed.daf} — choose one to load`;
  const list = $('videoChoiceList');
  list.textContent = '';
  choices.forEach((choice, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'video-choice-option';
    button.dataset.index = String(index);
    button.setAttribute('aria-pressed', String(loaded === choice.videoId));
    const who = document.createElement('strong');
    who.textContent = `${choice.who} · ${choice.kind}`;
    const title = document.createElement('span');
    title.textContent = choice.title;
    button.append(who, title);
    button.addEventListener('click', () => loadVideoChoice(choice));
    list.append(button);
  });
}

// Loads the chosen shiur for the amud on screen: the picker's toggles and the other
// maggid's marker are set to match it, then it goes through loadDaf like any pick.
async function loadVideoChoice(choice) {
  state.maggid = choice.maggid;
  setActiveShiurVariant('dafShiurToggle', choice.variant);
  setActiveLanguage('dafLanguageToggle', choice.language);
  const ref = dafPickerRef();
  if (!ref) return;
  showBrowsePage(ref);
  await loadDaf(ref);
  renderVideoChoice();
}

// --- Interactive Daf: a shiur is brought up from a word's menu ---------------
// The page is the book alone until then: no player, no list of shiurim. The
// menu lists the shiurim that are synced for the word's amud; choosing one
// loads it, floats the video over the daf (Video on daf -- or the mode last
// used there: Split view and Daf on video are one tap away), and starts it at
// that word. Leaving every mode, or the Close button, puts it away again.
const BOOK_VIDEO_MODE_KEY = 'dafsync-book-video-mode';

// Every shiur linked to this daf, synced or not (videoChoicesFor: a
// livestream only where there is nothing finished).
function bookShiurimFor(ref) {
  if (!state.browseMode) return [];
  const parsed = parseDafRef(ref);
  return parsed ? videoChoicesFor(parsed.tractate, parsed.daf) : [];
}

// MDY's own sync list covers MDY's shiurim; another maggid's is found out
// when it loads (null: not known yet).
function bookShiurSynced(choice, ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return false;
  const synced = state.syncedDapim?.[parsed.tractate]?.[`${parsed.daf}${parsed.amud}`] || [];
  // Another maggid's is listed as "<id>:<combo>" (list-synced-dapim.mjs). Not
  // finding it there is not proof it has none: found out when it loads.
  if (choice.maggid) return synced.includes(shiurSyncKey(choice)) ? true : null;
  return synced.includes(shiurSyncKey(choice));
}

function shiurSyncKey(choice) {
  return `${choice.maggid ? `${choice.maggid}:` : ''}${comboKeyFor(choice.variant, choice.language)}`;
}

// "R' Eli Stefansky · English", in the reader's language.
function shiurChoiceLabel(choice) {
  return `${T(String(choice.who || '').split(' · ')[0])} · ${T(choice.kind)}`;
}

function bookShiurRef(choice, ref) {
  const parsed = parseDafRef(ref);
  if (!parsed) return '';
  const variantSuffix = choice.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (choice.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(choice.maggid);
  return `${parsed.tractate} ${parsed.daf}${parsed.amud}${variantSuffix}${languageSuffix}`;
}

// MDY's server has an mp3 of each of its own shiurim (not of a livestream,
// not of another maggid's).
function bookShiurHasAudio(choice, ref) {
  return Boolean(mdyShiurFor(bookShiurRef(choice, ref), choice.title, { liveBroadcast: choice.liveBroadcast }));
}

// R' Bornstein's shiurim are audio only (from Lakewood Daf Yomi's server).
function bookShiurAudioOnly(choice, ref) {
  return isLakewoodShiur(mdyShiurFor(bookShiurRef(choice, ref), choice.title, { liveBroadcast: choice.liveBroadcast }));
}

function bookShiurPicture(choice, ref) {
  const mdy = mdyShiurFor(bookShiurRef(choice, ref), choice.title, { liveBroadcast: choice.liveBroadcast });
  if (isLakewoodShiur(mdy)) return { src: mdyPictureUrl(mdy, 320), fallback: '' };
  const youtube = choice.videoId ? `https://i.ytimg.com/vi/${choice.videoId}/mqdefault.jpg` : '';
  return { src: (mdy && mdyPictureUrl(mdy, 320)) || youtube, fallback: mdy ? youtube : '' };
}

function showBookVideo() {
  if (!state.browseMode) return;
  document.body.classList.add('book-video-up');
  if (state.viewerMode !== 'standard') return;
  let mode = 'video-on-daf';
  try {
    const saved = localStorage.getItem(BOOK_VIDEO_MODE_KEY);
    if (VIEWER_MODES.includes(saved) && saved !== 'standard') mode = saved;
  } catch { /* private mode */ }
  setViewerMode(mode);
}

function closeBookVideo() {
  if (!state.browseMode || !document.body.classList.contains('book-video-up')) return;
  document.body.classList.remove('book-video-up');
  try { if (!isPaused()) togglePlay(); } catch { /* nothing playing */ }
  const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
  if (fullscreen) {
    try { (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch { /* already out */ }
  }
  if (state.viewerMode !== 'standard') setViewerMode('standard');
  updateAudioBar();
  state.switchBack = null;
  refreshSwitchShiur();
  scheduleVilnaPageLayoutRefresh(60);
}

// Audio or video of the MDY file on screen, without making either the
// default for the player pages (changeMdyQuality would remember it).
function setBookShiurListening(audio) {
  if (!state.mdyShiur) return;
  if (isLakewoodShiur(state.mdyShiur)) audio = true; // R' Bornstein's shiur is audio only
  const resumeAt = Number(htmlVideo.currentTime) || 0;
  const resume = !htmlVideo.paused;
  if (audio && state.mdyPlayback?.quality !== 'audio') {
    if (state.mdyPlayback) state.mdyVideoQuality = state.mdyPlayback.quality;
    playMdyFile({ quality: 'audio', resumeAt, resume });
  } else if (!audio && state.mdyPlayback?.quality === 'audio') {
    playMdyFile({ quality: mdyVideoQuality(), resumeAt, resume });
  }
  document.body.classList.toggle('book-audio', Boolean(state.browseMode && audio && state.mdyPlayback?.quality === 'audio'));
  updateAudioBar();
}

// Brings a shiur up over the daf. A synced one starts at the word; one with
// no sync yet plays from its beginning, with nothing highlighted (there is no
// timing to highlight by) -- and is played from the catalog, never saved as
// the daf's video.
async function watchShiurFromWord(choice, ref, wordIndex, { audio = false, startAt = null } = {}) {
  const full = bookShiurRef(choice, ref);
  if (!full) return;
  state.maggid = choice.maggid;
  setActiveShiurVariant('dafShiurToggle', choice.variant);
  setActiveLanguage('dafLanguageToggle', choice.language);
  showBookVideo();
  const knownSynced = bookShiurSynced(choice, ref);
  const same = state.bookVideo?.ref === full && state.videoSource?.videoId === choice.videoId;
  try {
    if (!same && knownSynced !== false) {
      await loadDaf(full, { silent: true });
    } else if (!same) {
      state.segments = [];
      state.activeIndex = -1;
      state.dafRef = full;
      if (choice.source === 'lakewood' || choice.maggid === 'bornstein') {
        await loadLakewoodShiur({ videoId: choice.videoId, url: choice.url, label: choice.title }, [full]);
      } else {
        await loadYouTubeVideo(`https://www.youtube.com/watch?v=${choice.videoId}`, choice.videoId, [full], choice.title,
          false, { liveBroadcast: choice.liveBroadcast, noSave: true });
      }
    }
  } catch (error) {
    console.error(error);
    showToast(`Could not load ${full}: ${error.message}`, 'error');
    return;
  }
  // A maggid's shiur that turned out to have no sync is one played from the start.
  const synced = same ? state.bookVideo.synced : (knownSynced !== false && state.alignmentStatus !== 'placeholder');
  state.bookVideo = { choice, ref: full, synced };
  state.bookVideoRef = full;
  if (!synced) {
    state.livePlainDaf = true;
    state.activeIndex = -1;
    $('vilnaActiveOverlay').innerHTML = '';
  }
  setBookShiurListening(audio);
  refreshSwitchShiur();
  // startAt: a switch from another shiur says where this one picks up.
  if (synced && startAt) await startAt();
  else if (synced) await seekToVilnaWord(ref, wordIndex);
  else if (!same) seek(0);
  if (isPaused()) await togglePlay();
  if (!synced && !same) showToast('This shiur is not synced with the daf yet: it plays from the start.');
}

// While a synced shiur is up, a tap on a word sends it there. Another amud
// of the same shiur loads first; a word it cannot reach (an amud that shiur
// has no sync for) is left to the word's menu. Returns whether it seeked.
async function bookTapWord(word) {
  const up = state.bookVideo;
  if (!state.browseMode || !up?.synced || !document.body.classList.contains('book-video-up') || !word) return false;
  const full = bookShiurRef(up.choice, word.ref);
  if (full !== up.ref) {
    if (bookShiurSynced(up.choice, word.ref) === false) return false;
    try {
      await loadDaf(full, { silent: true });
    } catch (error) {
      console.error(error);
      return false;
    }
    if (state.alignmentStatus === 'placeholder') return false;
    state.bookVideo = { ...up, ref: full };
    state.bookVideoRef = full;
    setBookShiurListening(document.body.classList.contains('book-audio'));
  }
  await seekToVilnaWord(word.ref, word.wordIndex);
  if (isPaused()) await togglePlay();
  return true;
}

// The window "Watch from here" opens: each shiur linked to the daf, with its
// picture, whether it starts at the word or from the beginning, and Video /
// Audio where MDY's server has both.
function ensureBookShiurDialog() {
  let dialog = $('bookShiurDialog');
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.id = 'bookShiurDialog';
  dialog.className = 'book-shiur-dialog';
  dialog.innerHTML = `
    <button class="dialog-close" type="button" aria-label="Close">×</button>
    <div class="eyebrow">Watch from here</div>
    <h2 id="bookShiurDialogTitle"></h2>
    <div class="book-shiur-list" id="bookShiurList"></div>`;
  dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.appendChild(dialog);
  return dialog;
}

function openBookShiurWindow(ref, wordIndex) {
  const parsed = parseDafRef(ref);
  const choices = bookShiurimFor(ref);
  if (!parsed || !choices.length) return;
  const dialog = ensureBookShiurDialog();
  $('bookShiurDialogTitle').textContent = `${displayTractate(parsed.tractate)} ${parsed.daf}${parsed.amud}`;
  const list = $('bookShiurList');
  list.textContent = '';
  for (const choice of choices) {
    const synced = bookShiurSynced(choice, ref);
    const audio = bookShiurHasAudio(choice, ref);
    const row = document.createElement('div');
    row.className = 'book-shiur-row';
    const picture = bookShiurPicture(choice, ref);
    const frame = document.createElement('div');
    frame.className = 'book-shiur-thumb';
    if (picture.src) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = picture.src;
      img.addEventListener('error', () => {
        if (picture.fallback && img.src !== picture.fallback) img.src = picture.fallback;
        else img.remove();
      });
      frame.appendChild(img);
    }
    const info = document.createElement('div');
    info.className = 'book-shiur-info';
    const who = document.createElement('strong');
    who.textContent = shiurChoiceLabel(choice);
    who.setAttribute('translate', 'no');
    const title = document.createElement('span');
    title.className = 'book-shiur-title';
    title.setAttribute('translate', 'no');
    title.dir = 'auto';
    title.textContent = choice.title;
    const status = document.createElement('span');
    status.className = `book-shiur-status${synced === false ? ' is-unsynced' : ''}`;
    status.textContent = synced === false ? 'Not synced yet · plays from the start' : (synced ? 'Synced · starts at this word' : 'Starts at this word where synced');
    info.append(who, title, status);
    const actions = document.createElement('div');
    actions.className = 'book-shiur-actions';
    const play = (asAudio) => {
      dialog.close();
      watchShiurFromWord(choice, ref, wordIndex, { audio: asAudio });
    };
    const audioOnly = bookShiurAudioOnly(choice, ref);
    if (!audioOnly) {
      const videoButton = document.createElement('button');
      videoButton.type = 'button';
      videoButton.className = 'button primary small';
      videoButton.textContent = 'Video';
      videoButton.addEventListener('click', () => play(false));
      actions.appendChild(videoButton);
    }
    if (audio) {
      const audioButton = document.createElement('button');
      audioButton.type = 'button';
      audioButton.className = audioOnly ? 'button primary small' : 'button secondary small';
      audioButton.textContent = 'Audio';
      audioButton.addEventListener('click', () => play(true));
      actions.appendChild(audioButton);
    }
    row.append(frame, info, actions);
    list.appendChild(row);
  }
  if (!dialog.open) dialog.showModal();
}

// --- Switching to another shiur of the daf, where this one is ---------------
// While a synced shiur plays, "Switch shiur" lists the daf's other synced
// shiurim (another maggid's, the same maggid's Hebrew shiur or chazarah).
// Choosing one loads it in place and starts it at the line the first one was
// reading: every sync times the same words of the same daf, so a line in one
// shiur is a moment in another. A chip then offers the way back, to the very
// second the first shiur was left at.

const isRealSegment = (segment) => Boolean(segment) && !segment.estimated && Number.isFinite(Number(segment.start));

// The last line this shiur has read, by its clock: the one the maggid is
// reading or explaining. Null before he has read anything (the introduction).
function currentReadLine(segments = state.segments, time = readPlayerTime()) {
  let best = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!isRealSegment(segment) || Number(segment.start) > time + 0.001) continue;
    if (best < 0 || Number(segment.start) >= Number(segments[best].start)) best = i;
  }
  if (best < 0) return null;
  return { ref: normalizeDafParagraphRef(segments[best].ref), wordIndex: Number.isInteger(segments[best].w0) ? segments[best].w0 : 0 };
}

// A line's place in the daf as one number: amud, then paragraph, then word.
function dafLineOrder(ref, wordIndex) {
  const match = /(\d+)([ab])\.(\d+)$/i.exec(normalizeDafParagraphRef(ref));
  if (!match) return null;
  const amud = Number(match[1]) * 2 + (match[2].toLowerCase() === 'b' ? 1 : 0);
  return (amud * 1000 + Number(match[3])) * 1000 + (Number(wordIndex) || 0);
}

// Where a shiur reads that line: the first time it reads those words
// (exact), or, when it never reads them, the nearest earlier line of the daf
// it did read. index -1: it read nothing up to there.
function switchTarget(segments, line) {
  if (!line) return { index: -1, exact: false };
  const ref = normalizeDafParagraphRef(line.ref);
  let exact = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!isRealSegment(segment) || normalizeDafParagraphRef(segment.ref) !== ref) continue;
    const ranged = segment.w0 != null && segment.w1 != null;
    if (ranged && (line.wordIndex < segment.w0 || line.wordIndex > segment.w1)) continue;
    if (exact < 0 || Number(segment.start) < Number(segments[exact].start)) exact = i;
  }
  if (exact >= 0) return { index: exact, exact: true };
  const want = dafLineOrder(ref, line.wordIndex);
  let best = -1;
  let bestOrder = -Infinity;
  if (want != null) {
    for (let i = 0; i < segments.length; i += 1) {
      if (!isRealSegment(segments[i])) continue;
      const order = dafLineOrder(segments[i].ref, segments[i].w0);
      if (order == null || order > want || order < bestOrder) continue;
      if (order > bestOrder || Number(segments[i].start) < Number(segments[best].start)) { best = i; bestOrder = order; }
    }
  }
  return { index: best, exact: false };
}

// The player page proper. A shiur's own page is served as it, its address
// moved to the player's before anything runs (seo-pages.mjs).
function onPlayerPage() {
  return !state.browseMode && /^\/player\/?(?:index\.html)?$/.test(location.pathname);
}

// The shiur playing can be switched from: it is up, and synced (an unsynced
// one has no line to pick up from). On the Interactive Daf it is the shiur
// brought up over the daf; on the player page, the shiur the page plays.
function switchShiurAvailable() {
  if (!state.videoSource?.videoId || state.livePlainDaf || state.unsyncedDaf || state.liveFollow?.active) return false;
  if (state.alignmentStatus === 'placeholder' || state.videoSource.liveBroadcast) return false;
  if (state.browseMode) return document.body.classList.contains('book-video-up') && Boolean(state.bookVideo?.synced);
  return onPlayerPage() && state.segments.some(isRealSegment);
}

// The player page learns which shiurim the daf has (the library's catalog and
// the list of syncs) only once a shiur is playing: neither holds up the page.
let switchShiurDataAsked = false;
function loadSwitchShiurData() {
  if (switchShiurDataAsked || !onPlayerPage() || !state.videoSource?.videoId) return;
  switchShiurDataAsked = true;
  Promise.all([ensureSyncedDapimLoaded(), ensureVideoCatalogLoaded()]).then(refreshSwitchShiur);
}

function switchShiurRef() {
  return (state.browseMode && state.bookVideo?.ref) || state.dafRef || '';
}

// The daf's other synced shiurim: [{ choice, amud }], the amud being one that
// shiur is synced for (the one on screen where it can be).
function switchShiurChoices() {
  if (!switchShiurAvailable()) return [];
  const parsed = parseDafRef(switchShiurRef());
  if (!parsed) return [];
  const amudim = parsed.amud === 'b' ? ['b', 'a'] : ['a', 'b'];
  const out = [];
  for (const choice of videoChoicesFor(parsed.tractate, parsed.daf)) {
    if (choice.videoId === state.videoSource.videoId || choice.liveBroadcast) continue;
    const key = shiurSyncKey(choice);
    const amud = amudim.find((side) => (state.syncedDapim?.[parsed.tractate]?.[`${parsed.daf}${side}`] || []).includes(key));
    if (amud) out.push({ choice, amud });
  }
  return out;
}

function currentShiurChoice() {
  const parsed = parseDafRef(switchShiurRef());
  if (!parsed) return null;
  return videoChoicesFor(parsed.tractate, parsed.daf).find((choice) => choice.videoId === state.videoSource?.videoId) || null;
}

// Starts the shiur now loaded at `line`, and says so when it is not the very
// same line.
function startAtSwitchLine(line) {
  const target = switchTarget(state.segments, line);
  if (target.index < 0) {
    state.phrasePin = null;
    seek(0, true);
    showToast('This shiur starts from its beginning.');
    return target;
  }
  const at = Math.max(0, Number(state.segments[target.index].start) - PHRASE_SEEK_LEAD);
  state.phrasePin = { index: target.index, until: pinReleaseTime(target.index), seekTarget: at };
  state.lastManualScrollAt = 0;
  flashSeekPending();
  seek(at, true);
  if (!target.exact) showToast('This shiur does not read that line. It starts at the nearest earlier one.');
  return target;
}

let switchingShiur = false;

// Loads another shiur of the daf in place. `back`: { time, audio } returns to
// a shiur left earlier, at the second it was left; otherwise the new shiur
// picks up at the line this one is on, and this one becomes the way back.
async function switchToShiur(entry, back = null) {
  if (switchingShiur || !entry?.choice) return;
  const parsed = parseDafRef(switchShiurRef());
  if (!parsed) return;
  switchingShiur = true;
  const from = currentShiurChoice();
  // Audio only is a choice with MDY's shiurim; R' Bornstein's have nothing
  // else, so leaving one of his says nothing about how the reader listens.
  if (!isLakewoodShiur(state.mdyShiur)) state.switchListening = state.mdyPlayback?.quality === 'audio';
  const left = { time: readPlayerTime(), audio: Boolean(state.switchListening) };
  const line = back ? null : currentReadLine();
  const ref = `${parsed.tractate} ${parsed.daf}${entry.amud || parsed.amud}`;
  const audio = back ? back.audio : left.audio;
  // Once the new shiur is loaded and sent to its place: the way back is set
  // and the next switch allowed, without waiting for it to start playing (a
  // slow connection can keep play() pending for a long while).
  const arrived = () => {
    switchingShiur = false;
    const there = state.videoSource?.videoId === entry.choice.videoId;
    state.switchBack = !back && there && from
      ? { choice: from, amud: parsed.amud, time: left.time, audio: left.audio, to: entry.choice.videoId }
      : null;
    refreshSwitchShiur();
  };
  try {
    await (state.browseMode ? watchShiurFromWord : loadShiurInPlace)(entry.choice, ref, 0, {
      audio,
      startAt: () => {
        if (back) {
          state.phrasePin = null;
          seek(Math.max(0, back.time), true);
        } else {
          startAtSwitchLine(line);
        }
        arrived();
      },
    });
  } finally {
    // It did not load, or turned out to have no sync: nothing to go back from.
    if (switchingShiur) {
      switchingShiur = false;
      if (state.videoSource?.videoId !== from?.videoId) state.switchBack = null;
      refreshSwitchShiur();
    }
  }
}

// The player page: the shiur loads where the first one was, and the address
// and the tab's name follow it, so a reload or a shared link opens the shiur
// now playing.
async function loadShiurInPlace(choice, ref, _wordIndex, { audio = false, startAt = null } = {}) {
  const full = bookShiurRef(choice, ref);
  if (!full) return;
  try {
    await loadDaf(full, { silent: true });
  } catch (error) {
    console.error(error);
    showToast(`Could not load ${full}: ${error.message}`, 'error');
    return;
  }
  if (state.videoSource?.videoId !== choice.videoId) return;
  setPlayerAddress(choice, ref);
  setBookShiurListening(audio);
  const synced = state.alignmentStatus !== 'placeholder' && state.segments.some(isRealSegment);
  if (synced && startAt) await startAt();
  if (isPaused()) await togglePlay();
}

// The player's address for a shiur, as seo-pages.mjs writes it (playerUrl).
// What the page was opened with stays (its language, say), but not a moment
// in the shiur that was left.
function setPlayerAddress(choice, ref) {
  const parsed = parseDafRef(ref);
  if (!parsed || !onPlayerPage()) return;
  const url = new URL(window.location.href);
  for (const key of ['variant', 'language', 'maggid', 't', 'seekWord']) url.searchParams.delete(key);
  url.searchParams.set('ref', `${parsed.tractate} ${parsed.daf}${parsed.amud}`);
  if (choice.variant === 'chazarah') url.searchParams.set('variant', 'chazarah');
  if (choice.language === 'he') url.searchParams.set('language', 'hebrew');
  if (choice.maggid) url.searchParams.set('maggid', choice.maggid);
  const path = url.pathname + url.search;
  state.switchAddress = { videoId: choice.videoId, path };
  try { history.replaceState(history.state, '', path + url.hash); } catch { /* keep the address */ }
  const daf = (READER_HE && I18N.dafHebrew(parsed.tractate, parsed.daf, '')) || `${displayTractate(parsed.tractate)} ${parsed.daf}`;
  document.title = `${daf} · ${shiurChoiceLabel(choice)} | DafSync`;
}

// Leaving Split view steps back through the browser's history, to the entry
// from before Split -- whose address is still the first shiur's (an audio-only
// shiur leaves Split by itself, right after a switch). The shiur now playing
// is named there too.
window.addEventListener('popstate', () => {
  const wanted = state.switchAddress;
  if (!wanted || state.videoSource?.videoId !== wanted.videoId || !onPlayerPage()) return;
  if (location.pathname + location.search === wanted.path) return;
  try { history.replaceState(history.state, '', wanted.path + location.hash); } catch { /* keep the address */ }
});

// The list of shiurim opens as a menu by the button that was pressed: up from
// a button at the bottom of the player, down from one at its top. The page
// around it stays as it is -- no window over it, nothing dimmed -- and a tap
// anywhere else puts the menu away.
let switchMenuAnchor = null;

function ensureSwitchShiurMenu() {
  let menu = $('switchShiurMenu');
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = 'switchShiurMenu';
  menu.className = 'switch-shiur-menu';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', 'Switch shiur');
  menu.hidden = true;
  menu.innerHTML = `
    <div class="switch-shiur-head">
      <span class="switch-shiur-eyebrow">Switch shiur</span>
      <strong id="switchShiurMenuTitle"></strong>
    </div>
    <p class="switch-shiur-note">Picks up at the line being read.</p>
    <div class="switch-shiur-list" id="switchShiurList"></div>`;
  document.body.appendChild(menu);
  // A press anywhere but the menu, or the button it opened from (that one
  // closes it itself), puts it away.
  document.addEventListener('pointerdown', (event) => {
    if (menu.hidden || menu.contains(event.target) || switchMenuAnchor?.contains(event.target)) return;
    closeSwitchShiurMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || menu.hidden) return;
    const anchor = switchMenuAnchor;
    closeSwitchShiurMenu();
    anchor?.focus?.();
  });
  // It stays by its button as the page is scrolled or resized (the list's own
  // scrolling is not the page's).
  window.addEventListener('resize', () => { if (!menu.hidden) placeSwitchShiurMenu(); });
  document.addEventListener('scroll', (event) => {
    if (!menu.hidden && !menu.contains(event.target)) placeSwitchShiurMenu();
  }, { capture: true, passive: true });
  document.addEventListener('fullscreenchange', closeSwitchShiurMenu);
  document.addEventListener('webkitfullscreenchange', closeSwitchShiurMenu);
  return menu;
}

function closeSwitchShiurMenu() {
  const menu = $('switchShiurMenu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  switchMenuAnchor?.setAttribute?.('aria-expanded', 'false');
  switchMenuAnchor = null;
}

// The Switch button on screen, for a menu opened without being told which.
function visibleSwitchButton() {
  return ['barSwitchButton', 'playerSwitchButton', 'audioBarSwitch'].map((id) => $(id)).find((button) => button && button.offsetWidth > 0) || null;
}

// Above the button where there is more room above it, below it otherwise;
// as wide as a phone allows, and never past the edge of the screen. Inside
// the player while the player fills the screen (nothing else is drawn then).
function placeSwitchShiurMenu() {
  const menu = $('switchShiurMenu');
  if (!menu || menu.hidden) return;
  const full = document.fullscreenElement || document.webkitFullscreenElement || null;
  const host = full && !/^(VIDEO|IFRAME)$/.test(full.tagName) ? full : document.body;
  if (menu.parentElement !== host) host.appendChild(menu);
  const margin = 8;
  const viewWidth = window.innerWidth;
  const viewHeight = window.innerHeight;
  const width = Math.min(440, viewWidth - margin * 2);
  menu.style.width = `${width}px`;
  const anchor = switchMenuAnchor && switchMenuAnchor.isConnected && switchMenuAnchor.offsetWidth > 0 ? switchMenuAnchor : null;
  if (!anchor) {
    // The button has gone (it was in a tray that closed): bottom centre.
    menu.dataset.side = 'up';
    menu.style.left = `${Math.round((viewWidth - width) / 2)}px`;
    menu.style.top = 'auto';
    menu.style.bottom = '16px';
    menu.style.maxHeight = `${Math.round(viewHeight * 0.72)}px`;
    return;
  }
  const box = anchor.getBoundingClientRect();
  const up = box.top >= viewHeight - box.bottom;
  // Kept on the screen even when its button is partly off it (the mini player
  // can hang below the edge until the page is scrolled).
  const least = Math.min(220, viewHeight - margin * 2);
  const edge = Math.min(Math.max((up ? viewHeight - box.top : box.bottom) + 8, margin), viewHeight - margin - least);
  menu.dataset.side = up ? 'up' : 'down';
  menu.style.maxHeight = `${Math.round(Math.min(viewHeight - margin - edge, viewHeight * 0.72))}px`;
  const left = Math.min(Math.max(box.left + box.width / 2 - width / 2, margin), viewWidth - width - margin);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = up ? 'auto' : `${Math.round(edge)}px`;
  menu.style.bottom = up ? `${Math.round(edge)}px` : 'auto';
}

// `anchor`: the button pressed. Pressing it again closes the menu.
function openSwitchShiurMenu(anchor = null) {
  const menu = ensureSwitchShiurMenu();
  const from = anchor instanceof Element ? anchor : visibleSwitchButton();
  if (!menu.hidden) {
    const same = from === switchMenuAnchor;
    closeSwitchShiurMenu();
    if (same) return;
  }
  const choices = switchShiurChoices();
  const parsed = parseDafRef(switchShiurRef());
  if (!parsed || !choices.length) return;
  $('switchShiurMenuTitle').textContent = `${displayTractate(parsed.tractate)} ${parsed.daf}`;
  const list = $('switchShiurList');
  list.textContent = '';
  for (const entry of choices) {
    const { choice } = entry;
    const ref = `${parsed.tractate} ${parsed.daf}${entry.amud}`;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'switch-shiur-row';
    row.dataset.videoId = choice.videoId;
    const frame = document.createElement('span');
    frame.className = 'switch-shiur-thumb';
    const picture = bookShiurPicture(choice, ref);
    if (picture.src) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = picture.src;
      img.addEventListener('error', () => {
        if (picture.fallback && img.src !== picture.fallback) img.src = picture.fallback;
        else img.remove();
      });
      frame.appendChild(img);
    }
    const info = document.createElement('span');
    info.className = 'switch-shiur-info';
    const who = document.createElement('strong');
    who.textContent = shiurChoiceLabel(choice);
    who.setAttribute('translate', 'no');
    const title = document.createElement('span');
    title.className = 'switch-shiur-title';
    title.textContent = choice.title;
    title.setAttribute('translate', 'no');
    title.dir = 'auto';
    info.append(who, title);
    if (bookShiurAudioOnly(choice, ref)) {
      const kind = document.createElement('span');
      kind.className = 'switch-shiur-kind';
      kind.textContent = 'Audio';
      info.appendChild(kind);
    }
    row.append(frame, info);
    row.addEventListener('click', () => {
      closeSwitchShiurMenu();
      switchToShiur(entry);
    });
    list.appendChild(row);
  }
  switchMenuAnchor = from;
  from?.setAttribute('aria-expanded', 'true');
  menu.hidden = false;
  list.scrollTop = 0;
  placeSwitchShiurMenu();
}

// "Back to R' Eli Stefansky · English", after a switch: one tap returns to
// the shiur that was left, at the second it was left.
function ensureSwitchBackChip() {
  let chip = $('switchBackChip');
  if (chip) return chip;
  chip = document.createElement('div');
  chip.id = 'switchBackChip';
  chip.className = 'switch-back-chip';
  chip.hidden = true;
  chip.innerHTML = `
    <button type="button" class="switch-back-go" id="switchBackGo">${SWITCH_ICON}<span id="switchBackLabel" translate="no"></span></button>
    <button type="button" class="switch-back-dismiss" id="switchBackDismiss" aria-label="Dismiss">×</button>`;
  chip.querySelector('#switchBackGo').addEventListener('click', () => {
    const back = state.switchBack;
    if (!back) return;
    switchToShiur({ choice: back.choice, amud: back.amud }, { time: back.time, audio: back.audio });
  });
  chip.querySelector('#switchBackDismiss').addEventListener('click', () => {
    state.switchBack = null;
    refreshSwitchShiur();
  });
  document.body.appendChild(chip);
  return chip;
}

// Above the phone's bottom navigation and the audio bar, whichever is up.
// While the player fills the screen the chip goes inside it (nothing outside
// a fullscreen element is drawn), above the player's own controls.
function placeSwitchBackChip() {
  const chip = $('switchBackChip');
  // A message (toast) shows above the chip, not under it.
  document.body.classList.toggle('switch-back-up', !!chip && !chip.hidden);
  if (!chip || chip.hidden) return;
  const full = document.fullscreenElement || document.webkitFullscreenElement || null;
  const host = full && !/^(VIDEO|IFRAME)$/.test(full.tagName) ? full : document.body;
  if (chip.parentElement !== host) host.appendChild(chip);
  chip.classList.toggle('in-fullscreen', host !== document.body);
  if (host !== document.body) {
    chip.style.removeProperty('bottom');
    return;
  }
  const nav = document.querySelector('.mobile-nav');
  const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : window.innerHeight;
  const bar = $('audioBar');
  const barTop = bar && !bar.hidden ? bar.getBoundingClientRect().top : window.innerHeight;
  let bottom = Math.round(window.innerHeight - Math.min(navTop, barTop) + 10);
  // Split view: clear of the player's controls where they run along the
  // bottom of the screen (side by side, or stacked with the video below).
  const body = document.body.classList;
  if (body.contains('split-view-active') && (!body.contains('split-layout-stacked') || body.contains('split-video-at-end'))) bottom = Math.max(bottom, 88);
  chip.style.bottom = `${bottom}px`;
  document.body.style.setProperty('--switch-back-top', `${bottom + Math.round(chip.getBoundingClientRect().height) + 8}px`);
}
window.addEventListener('resize', placeSwitchBackChip);
document.addEventListener('fullscreenchange', placeSwitchBackChip);
document.addEventListener('webkitfullscreenchange', placeSwitchBackChip);

// Shows the Switch buttons while there is a shiur to switch to, and the way
// back while there is one. Cheap: called whenever the shiur on screen changes.
function refreshSwitchShiur() {
  loadSwitchShiurData();
  const any = switchShiurChoices().length > 0;
  for (const id of ['playerSwitchButton', 'barSwitchButton', 'audioBarSwitch']) {
    const button = $(id);
    if (button) button.hidden = !any;
  }
  document.body.classList.toggle('can-switch-shiur', any);
  if (!any) closeSwitchShiurMenu();
  // The shiur left is the way back only while its replacement is still up.
  // (Another shiur opened some other way -- the daf picker, say -- has none.)
  if (state.switchBack && (!switchShiurAvailable() || state.switchBack.to !== state.videoSource?.videoId)) state.switchBack = null;
  const back = state.switchBack;
  if (!back && !$('switchBackChip')) return;
  const chip = ensureSwitchBackChip();
  chip.hidden = !back;
  if (back) $('switchBackLabel').textContent = T('Back to {shiur}').replace('{shiur}', shiurChoiceLabel(back.choice));
  placeSwitchBackChip();
}

window.dafSwitchShiur = {
  open: openSwitchShiurMenu,
  close: closeSwitchShiurMenu,
  choices: switchShiurChoices,
  refresh: refreshSwitchShiur,
  icon: SWITCH_ICON,
  // For tests: the pure parts.
  currentReadLine,
  switchTarget,
};

window.dafBookVideo = {
  shiurimFor: bookShiurimFor,
  open: openBookShiurWindow,
  watch: watchShiurFromWord,
  tapWord: bookTapWord,
  canSeek: () => Boolean(state.bookVideo?.synced) && document.body.classList.contains('book-video-up'),
  close: closeBookVideo,
};
$('bookVideoCloseButton')?.addEventListener('click', () => {
  if (state.viewerMode !== 'standard') setViewerMode('standard'); // closes it (see setViewerMode)
  else closeBookVideo();
});

function onDafPickerChanged() {
  // The picker has no control for another maggid's shiur (the list above the player
  // does), so a new pick starts from the default one unless a link named it.
  if (state.browseMode && !state.browseLoadExplicit) state.maggid = null;
  const ref = dafPickerRef();
  if (!ref) return;
  // Live follow takes the picked daf as the one to follow (it loads the text
  // itself; nothing here should load a recording over it).
  if (state.liveFollow?.active) return window.dafLiveFollow?.pickerChanged(ref);
  if (state.browseMode) {
    showBrowsePage(ref);
    // The book on its own: a shiur comes up when a word's menu asks for one.
    // Only a link that names a shiur itself (a variant, a language or a
    // maggid in the address) brings it up straight away.
    const pickedExplicitly = state.browseLoadExplicit;
    state.browseLoadExplicit = false;
    if (pickedExplicitly && state.dafRef !== ref) {
      showBookVideo();
      loadDaf(ref).then(() => {
        state.bookVideoRef = ref;
        state.bookVideo = {
          choice: {
            maggid: state.maggid || null,
            variant: activeShiurVariant('dafShiurToggle'),
            language: activeLanguage('dafLanguageToggle'),
            videoId: state.videoSource?.videoId || null,
          },
          ref,
          synced: state.alignmentStatus !== 'placeholder',
        };
      });
    }
    return;
  }
  loadDaf(ref);
}

// Steps the picker's own tractate/daf/amud selection by one amud in either
// direction (b -> the next daf's a, rolling into the next tractate the picker
// offers at a startDaf/endDaf boundary), through EVERY amud -- the page on
// screen doesn't need a recording -- using the same talmud_index.json helpers
// the picker's dropdowns use (amudimForDaf/dafOptionsFor), so there is no
// separate "is this a real daf" logic to keep correct in two places.
// Only present (and so only ever called) on browse/index.html.
//
// Stepping turns the printed page and nothing else: a video that is loaded or
// playing is left exactly as it is (picking a daf in the picker is what loads
// that daf's recording). Live follow is the exception, as it is for the
// picker: stepping then makes the new daf the one being followed.
function stepBrowseDaf(direction) {
  const tractates = [...$('dafTractateSelect').options].map((option) => option.value);
  const tractateIndex = tractates.indexOf($('dafTractateSelect').value);
  const entry = syncState.talmudByName[tractates[tractateIndex]];
  if (!entry) return;
  const daf = Number($('dafDafSelect').value);
  const amud = activeAmud('dafAmudToggle');
  const sides = amudimForDaf(entry, daf);
  const sideIndex = sides.indexOf(amud);
  const dafOptions = dafOptionsFor(entry);
  const dafIndex = dafOptions.indexOf(daf);
  const lastOf = (list) => list[list.length - 1];

  let nextTractate = tractates[tractateIndex];
  let nextDaf = daf;
  let nextSide;

  if (direction > 0) {
    if (sideIndex !== -1 && sideIndex + 1 < sides.length) {
      nextSide = sides[sideIndex + 1];
    } else if (dafIndex !== -1 && dafIndex + 1 < dafOptions.length) {
      nextDaf = dafOptions[dafIndex + 1];
      nextSide = amudimForDaf(entry, nextDaf)[0];
    } else {
      const next = syncState.talmudByName[tractates[tractateIndex + 1]];
      if (!next) return; // already at the last amud there is
      nextTractate = tractates[tractateIndex + 1];
      nextDaf = dafOptionsFor(next)[0];
      nextSide = amudimForDaf(next, nextDaf)[0];
    }
  } else {
    if (sideIndex > 0) {
      nextSide = sides[sideIndex - 1];
    } else if (dafIndex > 0) {
      nextDaf = dafOptions[dafIndex - 1];
      nextSide = lastOf(amudimForDaf(entry, nextDaf));
    } else {
      const previous = syncState.talmudByName[tractates[tractateIndex - 1]];
      if (!previous) return; // already at the first amud there is
      nextTractate = tractates[tractateIndex - 1];
      nextDaf = lastOf(dafOptionsFor(previous));
      nextSide = lastOf(amudimForDaf(previous, nextDaf));
    }
  }

  goToBrowseAmud(nextTractate, nextDaf, nextSide);
}

// Puts the picker on one amud and turns the printed page there, as stepping
// does: the page and nothing else (Live follow excepted). The page-as-a-book
// dial (daf-book.js) jumps with this.
function goToBrowseAmud(tractate, daf, side) {
  $('dafTractateSelect').value = tractate;
  refreshDafPickerOptions();
  $('dafDafSelect').value = String(daf);
  refreshDafPickerAmud();
  document.querySelectorAll('#dafAmudToggle .amud-option').forEach((button) => {
    if (!button.disabled) button.classList.toggle('active', button.dataset.side === side);
  });
  // refreshDafPickerAmud() above already calls this, but at that point the
  // active amud is still whatever it was before this step; the reassignment
  // to side happens right above, so this needs one more call now that the
  // real target amud is in place.
  refreshDafPickerVariantLanguage();
  const ref = dafPickerRef();
  if (!ref) return;
  if (state.liveFollow?.active) onDafPickerChanged();
  else showBrowsePage(ref);
}

// The next/previous amud buttons on the Interactive Daf page: the page turns
// like a page of a sefer (daf-book.js) where it can, and steps plainly where
// it can't (the text view, reduced motion, the page still loading).
function turnBrowseAmud(direction) {
  if (window.dafBook?.turn(direction)) return;
  stepBrowseDaf(direction);
}

// The amud before or after one, across dafim and tractates (the index's
// own order). Null at either end of Shas.
function neighborAmud(tractate, daf, amud, direction) {
  const names = Object.keys(syncState.talmudByName);
  let t = names.indexOf(tractate);
  if (t === -1) return null;
  let entry = syncState.talmudByName[names[t]];
  let sides = amudimForDaf(entry, daf);
  let side = sides.indexOf(amud);
  let dafs = dafOptionsFor(entry);
  let d = dafs.indexOf(daf);
  if (direction > 0) {
    if (side !== -1 && side + 1 < sides.length) return { tractate, daf, amud: sides[side + 1] };
    if (d !== -1 && d + 1 < dafs.length) return { tractate, daf: dafs[d + 1], amud: amudimForDaf(entry, dafs[d + 1])[0] };
    if (t + 1 >= names.length) return null;
    entry = syncState.talmudByName[names[t + 1]];
    dafs = dafOptionsFor(entry);
    return { tractate: names[t + 1], daf: dafs[0], amud: amudimForDaf(entry, dafs[0])[0] };
  }
  if (side > 0) return { tractate, daf, amud: sides[side - 1] };
  if (d > 0) {
    sides = amudimForDaf(entry, dafs[d - 1]);
    return { tractate, daf: dafs[d - 1], amud: sides[sides.length - 1] };
  }
  if (t === 0) return null;
  entry = syncState.talmudByName[names[t - 1]];
  dafs = dafOptionsFor(entry);
  const lastDaf = dafs[dafs.length - 1];
  sides = amudimForDaf(entry, lastDaf);
  return { tractate: names[t - 1], daf: lastDaf, amud: sides[sides.length - 1] };
}

// The phone Split drop-down's amud arrows. On the Interactive Daf page they
// step the picker, as its own arrows do. On a shiur's page they turn the
// printed page on its own -- an amud at a time, on into the next or previous
// daf -- while the video keeps playing; the page stays where it was turned
// until it is turned back to the shiur's own amud (or "Back to the shiur").
function stepViewedAmud(direction) {
  if (state.browseMode) {
    turnBrowseAmud(direction);
    return;
  }
  const { parsed } = currentVilnaPageKey();
  if (!parsed) return;
  const next = neighborAmud(parsed.tractate, Number(parsed.daf), parsed.amud, direction);
  if (!next) return;
  const followed = state.vilnaFollowKey || vilnaKeyFromRef(state.dafRef);
  const key = `${next.tractate}|${next.daf}|${next.amud}`;
  state.browsePageRef = key === followed ? null : `${next.tractate} ${next.daf}${next.amud}`;
  renderVilnaPage();
  updateAmudPinUi();
}

function returnToShiurAmud() {
  if (state.browseMode || !state.browsePageRef) return;
  state.browsePageRef = null;
  renderVilnaPage();
  updateAmudPinUi();
}

function updateAmudPinUi() {
  const back = $('splitAmudBackButton');
  if (back) back.hidden = state.browseMode || !state.browsePageRef;
}

// Reflects an externally-set ref (loaded via import, restored project,
// server sync, etc.) back into the picker -- does NOT trigger a load itself
// (this runs *from* loadDaf()/loadAlignmentData(), so re-triggering would
// recurse).
function syncDafPickerFromRef(ref) {
  const tractateSelect = $('dafTractateSelect');
  if (!tractateSelect || !tractateSelect.options.length) return;
  const parsed = parseDafRef(ref);
  if (!parsed || !syncState.talmudByName[parsed.tractate]) return;
  tractateSelect.value = parsed.tractate;
  refreshDafPickerOptions();
  const dafSelect = $('dafDafSelect');
  if ([...dafSelect.options].some((o) => Number(o.value) === parsed.daf)) {
    dafSelect.value = String(parsed.daf);
  }
  refreshDafPickerAmud();
  const buttons = document.querySelectorAll('#dafAmudToggle .amud-option');
  buttons.forEach((b) => {
    if (!b.disabled) b.classList.toggle('active', b.dataset.side === parsed.amud);
  });
  setActiveShiurVariant('dafShiurToggle', parsed.variant);
  setActiveLanguage('dafLanguageToggle', parsed.language);
}

function addSyncReading() {
  const tractate = $('syncTractateSelect').value;
  const daf = $('syncDafSelect').value;
  if (!tractate || !daf) return;
  const variantSuffix = activeShiurVariant('syncShiurToggle') === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (activeLanguage('syncLanguageToggle') === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(state.maggid);
  const ref = `${tractate} ${daf}${currentSyncAmud()}${variantSuffix}${languageSuffix}`;
  syncState.readings.push({ ref, display: ref });
  renderSyncReadings();
}

// Switching to the "YouTube link" tab with a daf already open on screen
// means the reader almost always wants to sync *this* video against *this*
// daf -- prefill both rather than making them re-pick everything the page
// already knows. Only fires with an empty slate (readings list empty, url
// input empty) so it never clobbers something already chosen by hand, e.g.
// after switching tabs back and forth.
function prefillYoutubeSyncTab() {
  // Voice recognition is also YouTube-only for now (see syncVoicePanel),
  // so it shares the same current-page-video prefill as the plain YouTube
  // tab.
  for (const id of ['syncYoutubeUrlInput', 'syncVoiceUrlInput']) {
    const urlInput = $(id);
    if (urlInput && !urlInput.value.trim() && state.videoSource?.type === 'youtube' && state.videoSource.url) {
      urlInput.value = state.videoSource.url;
    }
  }
  if (syncState.readings.length || !state.dafRef) return;
  const parsed = parseDafRef(state.dafRef);
  if (!parsed) return;
  const variantSuffix = parsed.variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = (parsed.language === 'he' ? ' (Hebrew)' : '') + maggidMarkerSuffix(parsed.maggid);
  // Both amudim of the current daf, not just whichever one happens to be on
  // screen -- a shiur almost always covers the whole daf, and the reader
  // can always remove the one it turns out not to.
  const entry = syncState.talmudByName[parsed.tractate];
  const sides = entry ? amudimForDaf(entry, parsed.daf) : ['a', 'b'];
  for (const side of sides) {
    const ref = `${parsed.tractate} ${parsed.daf}${side}${variantSuffix}${languageSuffix}`;
    if (!syncState.readings.some((r) => r.ref === ref)) syncState.readings.push({ ref, display: ref });
  }
  renderSyncReadings();
}

function removeSyncReading(index) {
  syncState.readings.splice(index, 1);
  renderSyncReadings();
}

function clearSyncReadings() {
  syncState.readings = [];
  renderSyncReadings();
}

function renderSyncReadings() {
  const list = $('syncReadingsList');
  if (!syncState.readings.length) {
    list.innerHTML = '<p class="field-note">No readings added yet.</p>';
  } else {
    list.innerHTML = syncState.readings.map((reading, index) => `
      <div class="sync-reading-row">
        <span>${index + 1}. <strong>${escapeHtml(reading.display)}</strong></span>
        <button type="button" class="sync-reading-remove" data-index="${index}" aria-label="Remove">✕</button>
      </div>`).join('');
    list.querySelectorAll('.sync-reading-remove').forEach((button) => {
      button.addEventListener('click', () => removeSyncReading(Number(button.dataset.index)));
    });
  }
  updateOpenAppLink();
}

function updateOpenAppLink() {
  const refs = syncState.readings.map((r) => r.ref);
  const url = refs.length
    ? `dafsync://open?refs=${encodeURIComponent(JSON.stringify(refs))}`
    : 'dafsync://open';
  $('syncOpenAppButton').href = url;
}

async function checkLocalAppStatus() {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const response = await fetch(`${LOCAL_SERVER_BASE}/dafsync/status`, { signal: controller.signal });
    clearTimeout(timeout);
    if (!response.ok) throw new Error('not ready');
    syncState.appReady = true;
    $('syncAppStatus').querySelector('.status-dot').className = 'status-dot ready';
    $('syncAppStatusText').textContent = 'DafSync desktop app detected — ready to sync.';
    $('syncOpenAppButton').hidden = true;
  } catch {
    syncState.appReady = false;
    $('syncAppStatus').querySelector('.status-dot').className = 'status-dot muted';
    $('syncAppStatusText').textContent = 'DafSync desktop app not detected on this computer.';
    $('syncOpenAppButton').hidden = false;
  }
}

function setSyncProgress(fraction, logLines) {
  $('syncProgressWrap').hidden = false;
  const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  $('syncProgressFill').style.width = `${pct}%`;
  $('syncProgressPct').textContent = `${pct}%`;
  if (logLines) {
    const log = $('syncLog');
    log.textContent = logLines.join('\n');
    log.scrollTop = log.scrollHeight;
  }
}

function stopSyncPolling() {
  if (syncState.pollTimer) {
    clearInterval(syncState.pollTimer);
    syncState.pollTimer = null;
  }
}

async function startLocalSync() {
  if (!syncState.readings.length) {
    showToast('Add at least one reading first.', 'error');
    return;
  }
  if (!syncState.localVideoFile) {
    showToast('Choose a video file first.', 'error');
    return;
  }
  await checkLocalAppStatus();
  if (!syncState.appReady) {
    showToast('Open the DafSync desktop app first, then try again.', 'error');
    return;
  }

  // The desktop app's own OCR engine fetches these from Sefaria directly,
  // same as the server-side job -- it needs the real ref, not the display
  // ref with the "(Chazarah Daf)" marker on it (see realDafRef).
  const formData = new FormData();
  formData.append('video', syncState.localVideoFile, syncState.localVideoFile.name);
  formData.append('refs', JSON.stringify(syncState.readings.map((r) => realDafRef(r.ref))));
  formData.append('variant', parseDafRef(syncState.readings[0].ref)?.variant || 'regular');
  formData.append('language', parseDafRef(syncState.readings[0].ref)?.language || 'en');

  setSyncProgress(0, ['Uploading to the desktop app on this computer…']);
  let jobId;
  try {
    const response = await fetch(`${LOCAL_SERVER_BASE}/dafsync/jobs`, { method: 'POST', body: formData });
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start the job.');
    ({ jobId } = await response.json());
  } catch (error) {
    showToast(`Could not start local sync: ${error.message}`, 'error');
    return;
  }

  stopSyncPolling();
  syncState.pollTimer = setInterval(async () => {
    try {
      const response = await fetch(`${LOCAL_SERVER_BASE}/dafsync/jobs/${jobId}`);
      const job = await response.json();
      setSyncProgress(job.progress || 0, job.log);
      if (job.status === 'done') {
        stopSyncPolling();
        handleVideoFile(syncState.localVideoFile);
        await loadAlignmentData(job.result.alignment, { restoreSource: false, dafRefOverride: syncState.readings[0].ref });
        showToast('Synced! The video and daf are ready.');
        $('syncDialog').close();
      } else if (job.status === 'error') {
        stopSyncPolling();
        showToast(`Sync failed: ${job.error}`, 'error');
      }
    } catch {
      stopSyncPolling();
      showToast('Lost connection to the desktop app.', 'error');
    }
  }, 1200);
}

// Shared by every server-side sync entry point (the dialog's Drive and
// YouTube tabs, and the daf page's one-click quick sync) once each has its
// own trigger-ocr-job response in hand -- everything past that point (poll
// results/by-ref/<ref>.json for a fresh match, time out, load the result)
// is identical regardless of which one the video came from.
//
// dafRefOverride is passed in rather than read from syncState.readings,
// because quick sync never populates the dialog's reading list -- it has
// only the daf on screen and the covered refs the video link carries.
// trigger-ocr-job.mjs/trigger-voice-job.mjs/trigger-page-ocr-job.mjs each
// return a resultUrl pointing straight at raw.githubusercontent.com --
// rewritten here to go through get-results-file.mjs instead before this
// function polls it every 6 seconds for up to 55 minutes. Unlike a one-shot
// fetch, that volume of unauthenticated per-IP-rate-limited requests from a
// single active sync would very plausibly exhaust the rate limit on its
// own, let alone stacked with everyone else's.
const RAW_RESULTS_PREFIX = 'https://raw.githubusercontent.com/mosesar9319/MDYsync/results/';
function proxiedResultsUrl(rawUrl) {
  return rawUrl.startsWith(RAW_RESULTS_PREFIX)
    ? `/api/get-results-file?path=${encodeURIComponent(rawUrl.slice(RAW_RESULTS_PREFIX.length))}`
    : rawUrl;
}

// voice_align.py embeds a matchStats breakdown (bySource word/run counts,
// plus every run nothing could place) straight into the published
// alignment when the LLM-rescue-capable voice engine ran it -- see that
// file's _build_match_stats/main(). Rendered into the sync dialog's own
// #syncLog area (already a scrollable monospace box, used during polling
// for progress lines) rather than a toast, since a toast auto-dismisses
// before an admin could actually read a rundown this size.
function formatVoiceMatchStats(stats, elapsed) {
  const pct = stats.totalWords ? Math.round((stats.matchedWords / stats.totalWords) * 100) : 0;
  const lines = [`Done after ${elapsed}s.`];
  // passes/llmCalls only show up once refine_matches has actually run --
  // older published alignments (from before that shipped) won't have them.
  if (stats.passes) {
    lines.push(`(${stats.passes} matching pass${stats.passes === 1 ? '' : 'es'}, `
      + `${stats.llmCalls || 0} LLM call${stats.llmCalls === 1 ? '' : 's'})`);
  }
  // The path aligner (path_align.py) counts the daf's own words that were heard,
  // from however many transcripts it was given, not transcribed words matched.
  if (stats.aligner === 'path') {
    // dafWordsBridged: words filled in between two placed phrases a moment apart
    // (absent on alignments made before that existed).
    const bridged = stats.dafWordsBridged || 0;
    // dafWordsPatched: placed by Claude from the transcript between two placed
    // phrases. dafWordsExplained: lines the maggid explains without reading them,
    // which are highlighted but never counted as matched (llm_patch.py).
    const patched = stats.dafWordsPatched || 0;
    const explained = stats.dafWordsExplained || 0;
    lines.push('', `Placed ${stats.matchedWords} of the daf's ${stats.dafWords} words (${pct}%) `
      + `from ${stats.witnesses} transcript${stats.witnesses === 1 ? '' : 's'}: `
      + `${stats.dafWordsHeard} heard${bridged ? `, ${bridged} filled in between them` : ''}`
      + `${patched ? `, ${patched} placed by Claude` : ''}.`);
    if (explained) {
      lines.push(`${explained} more word${explained === 1 ? ' is' : 's are'} explained without being read: `
        + 'highlighted, not counted.');
    }
    for (const source of Object.values(stats.bySource || {})) {
      lines.push(`  • ${source.label}: ${source.words} words (${source.runs} phrase${source.runs === 1 ? '' : 's'})`);
    }
    if (stats.unmatched?.length) {
      lines.push('', `Sounded like the daf but did not fit its order: ${stats.unmatched.length} `
        + `phrase${stats.unmatched.length === 1 ? '' : 's'}, for example:`);
      for (const u of stats.unmatched.slice(0, 10)) lines.push(`  ${formatTime(u.start)}  "${u.text}"`);
    }
    return lines;
  }
  lines.push('', `Matched ${stats.matchedWords} of ${stats.totalWords} transcribed words (${pct}%):`);
  for (const source of Object.values(stats.bySource || {})) {
    lines.push(`  • ${source.label}: ${source.words} words (${source.runs} phrase${source.runs === 1 ? '' : 's'})`);
  }
  if (stats.unmatched?.length) {
    lines.push('');
    lines.push(`Not matched — left for manual review: ${stats.unmatchedWords} words `
      + `(${stats.unmatched.length} phrase${stats.unmatched.length === 1 ? '' : 's'}):`);
    const shown = stats.unmatched.slice(0, 20);
    for (const u of shown) {
      // offeredToLlm (absent on older published alignments) distinguishes
      // "the model actually looked at this and declined" from "never got
      // a real shot" -- see voice_align.py's own offered_indices for why
      // that split exists and what it's meant to answer.
      const seenNote = u.offeredToLlm === true ? ' [seen by AI, declined]'
        : u.offeredToLlm === false ? ' [never offered to AI]' : '';
      lines.push(`  ${formatTime(u.start)}–${formatTime(u.end)}  "${u.text}"${seenNote}`);
    }
    if (stats.unmatched.length > shown.length) {
      lines.push(`  …and ${stats.unmatched.length - shown.length} more.`);
    }
  } else {
    lines.push('', 'Every transcribed phrase was matched.');
  }
  // Long runs voice_align.py judged too long to plausibly be a verbatim
  // daf-text quotation (see MAX_PLAUSIBLE_QUOTE_WORDS there) -- shown
  // separately, not mixed into the "needs correction" list above, since
  // these are the rabbi's own free explanation, not a real sync gap.
  // Absent entirely on older published alignments (from before this
  // existed), same as passes/llmCalls above.
  if (stats.excluded?.length) {
    lines.push('', `Excluded as likely free explanation, not daf text: ${stats.excludedWords} words `
      + `(${stats.excluded.length} phrase${stats.excluded.length === 1 ? '' : 's'}).`);
  }
  return lines;
}

function pollServerSyncResult(jobId, resultUrl, successMessage, dafRefOverride, method = 'ocr') {
  resultUrl = proxiedResultsUrl(resultUrl);
  const startedAt = Date.now();
  const MAX_WAIT_SECONDS = 55 * 60; // GitHub Actions job has its own 60-min cap
  // A single fetch() to the results proxy can fail at the network level (a
  // real "Failed to fetch" TypeError, not an HTTP error status) on any one
  // poll -- a Wi-Fi blip, a background-tab throttle, whatever -- with zero
  // relation to whether the server-side job itself is fine. It usually is:
  // the GitHub Actions job runs independently of this browser tab entirely.
  // Giving up on the very first such hiccup used to end the poll (and tell
  // the reader sync "failed") while the job kept right on running server-
  // side regardless -- so tolerate a short run of consecutive failures
  // before actually giving up.
  const MAX_CONSECUTIVE_FAILURES = 5;
  let consecutiveFailures = 0;
  stopSyncPolling();
  syncState.pollTimer = setInterval(async () => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    if (elapsed > MAX_WAIT_SECONDS) {
      stopSyncPolling();
      setSyncProgress(0.9, [
        `Still not done after ${elapsed}s — that's longer than expected.`,
        'The server job may have failed. Check the repository’s Actions tab, or try again.'
      ]);
      showToast('Server sync is taking much longer than expected — it may have failed.', 'error');
      return;
    }
    try {
      const response = await fetch(resultUrl);
      if (response.status === 404) {
        consecutiveFailures = 0;
        setSyncProgress(Math.min(0.9, elapsed / 300), [`Processing on the server… (${elapsed}s elapsed)`]);
        return;
      }
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const alignment = await response.json();
      if (alignment?.jobId !== jobId) {
        // A file already existed at this ref path from an earlier sync (e.g.
        // this job's first-listed ref was already synced before) -- that's
        // not this job's result, keep waiting for it to be overwritten.
        consecutiveFailures = 0;
        setSyncProgress(Math.min(0.9, elapsed / 300), [`Processing on the server… (${elapsed}s elapsed)`]);
        return;
      }
      stopSyncPolling();
      // A voice-recognition job's rundown (see formatVoiceMatchStats) is
      // worth actually reading, so it stays in #syncLog and the dialog is
      // left open (the admin dismisses it themselves via the existing ×
      // button) instead of auto-closing the instant the job's done.
      const matchStats = method === 'voice' ? alignment?.matchStats : null;
      setSyncProgress(1, matchStats ? formatVoiceMatchStats(matchStats, elapsed) : [`Done after ${elapsed}s.`]);
      // loadAlignmentData already surfaces a specific "load this exact file" toast
      // (via restoreVideoSource) for the local-video case; don't clobber it with a
      // generic one — that specific guidance is what actually prevents mis-synced
      // playback from a mismatched video.
      const hadSpecificSource = alignment?.videoSource?.type === 'local';
      await loadAlignmentData(alignment, { dafRefOverride });
      state.availableSyncMethods[method] = alignment;
      state.activeSyncMethod = method;
      updateSyncMethodSwitchUi();
      // This dialog only ever knows about the one method it just ran --
      // check whether the *other* one also already has a published result
      // for this ref, so the switch UI can offer it immediately rather than
      // only appearing after the reader happens to reload the page.
      refreshOtherSyncMethod(dafRefOverride || state.dafRef, method);
      if (!hadSpecificSource) {
        showToast(successMessage);
      }
      if (!matchStats) {
        $('syncDialog').close();
      }
    } catch (error) {
      consecutiveFailures++;
      if (consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
        setSyncProgress(Math.min(0.9, elapsed / 300), [
          `Processing on the server… (${elapsed}s elapsed)`,
          `Checking for the result is having trouble (${error.message}), retrying…`
        ]);
        return;
      }
      stopSyncPolling();
      setSyncProgress(Math.min(0.9, elapsed / 300), [
        `Failed after ${elapsed}s: ${error.message}`,
        'The server-side job may still be running -- check the repository’s Actions tab, or try again.'
      ]);
      showToast(`Lost connection while checking on the sync: ${error.message}`, 'error');
    }
  }, 6000);
}

async function startDriveSync() {
  if (!syncState.readings.length) {
    showToast('Add at least one reading first.', 'error');
    return;
  }
  const driveUrl = $('syncDriveUrlInput').value.trim();
  if (!/^https:\/\/(drive|docs)\.google\.com\//.test(driveUrl)) {
    showToast('Paste a valid Google Drive link.', 'error');
    return;
  }

  // The OCR engine only ever fetches the real Sefaria ref (a "Chazarah Daf"
  // reading's canonical text is identical to the regular shiur's -- it's a
  // shorter recording of the same content, not different content, and the
  // same is true of a Hebrew-language recording), so refs sent server-side
  // always have both markers stripped; variant/language are sent alongside
  // purely to namespace where the result gets published.
  const variant = parseDafRef(syncState.readings[0].ref)?.variant || 'regular';
  const language = parseDafRef(syncState.readings[0].ref)?.language || 'en';
  setSyncProgress(0, ['Starting the server-side job…']);
  let jobId, resultUrl;
  try {
    const response = await fetch(TRIGGER_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driveUrl, refs: syncState.readings.map((r) => realDafRef(r.ref)), variant, language })
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start the job.');
    ({ jobId, resultUrl } = await response.json());
  } catch (error) {
    showToast(`Could not start server sync: ${error.message}`, 'error');
    return;
  }

  pollServerSyncResult(jobId, resultUrl, 'Synced from Google Drive! Choose or paste the video to watch it.',
    syncState.readings[0].ref);
}

async function startYoutubeSync() {
  if (!syncState.readings.length) {
    showToast('Add at least one reading first.', 'error');
    return;
  }
  const youtubeUrl = $('syncYoutubeUrlInput').value.trim();
  if (!/^https:\/\/(www\.)?(youtube\.com\/watch\?(.*&)?v=|youtu\.be\/)[\w-]{11}/.test(youtubeUrl)) {
    showToast('Paste a valid YouTube video link.', 'error');
    return;
  }

  const variant = parseDafRef(syncState.readings[0].ref)?.variant || 'regular';
  const language = parseDafRef(syncState.readings[0].ref)?.language || 'en';
  setSyncProgress(0, ['Starting the server-side job…']);
  let jobId, resultUrl;
  try {
    const response = await fetch(TRIGGER_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ youtubeUrl, refs: syncState.readings.map((r) => realDafRef(r.ref)), variant, language })
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start the job.');
    ({ jobId, resultUrl } = await response.json());
  } catch (error) {
    showToast(`Could not start server sync: ${error.message}`, 'error');
    return;
  }

  pollServerSyncResult(jobId, resultUrl, 'Synced from YouTube! Choose or paste the video to watch it.',
    syncState.readings[0].ref);
}

// Same shape as startYoutubeSync(), just against trigger-voice-job.mjs --
// see voice_align.py's own docstring for what the engine actually does.
// Publishes to the identical results/by-ref/<ref>.json path/schema, so
// pollServerSyncResult needs no changes to handle either engine's result.
async function startVoiceSync() {
  if (!syncState.readings.length) {
    showToast('Add at least one reading first.', 'error');
    return;
  }
  const youtubeUrl = $('syncVoiceUrlInput').value.trim();
  if (!/^https:\/\/(www\.)?(youtube\.com\/watch\?(.*&)?v=|youtu\.be\/)[\w-]{11}/.test(youtubeUrl)) {
    showToast('Paste a valid YouTube video link.', 'error');
    return;
  }

  const variant = parseDafRef(syncState.readings[0].ref)?.variant || 'regular';
  const language = parseDafRef(syncState.readings[0].ref)?.language || 'en';
  setSyncProgress(0, ['Starting the server-side job…']);
  let jobId, resultUrl;
  try {
    const response = await fetch(TRIGGER_VOICE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ youtubeUrl, refs: syncState.readings.map((r) => realDafRef(r.ref)), variant, language })
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start the job.');
    ({ jobId, resultUrl } = await response.json());
  } catch (error) {
    showToast(`Could not start server sync: ${error.message}`, 'error');
    return;
  }

  pollServerSyncResult(jobId, resultUrl, 'Synced with voice recognition -- review it in the editor before trusting it.',
    syncState.readings[0].ref, 'voice');
}

// ---------------------------------------------------------------------------
// Quick sync: one click, straight from the daf page
// ---------------------------------------------------------------------------

// The sync dialog exists to answer three questions -- which readings, which
// video, and which variant/language. For a daf whose video link was already
// published (by the hourly channel poll or the backfill job) all three are
// already known: the link carries the refs its video covers, and the
// variant/language come from the daf on screen. So there is nothing left to
// choose, and the dialog is pure friction.
//
// Only set when the published link carries coveredRefs. A link without them
// (an older publish, or one a reader pasted by hand) deliberately leaves the
// button hidden rather than guessing at the refs -- syncing against the wrong
// span of canonical text produces a confidently wrong alignment, which is
// worse than making someone open the dialog.
let quickSyncLink = null;

async function refreshQuickSync(ref) {
  const button = $('quickSyncButton');
  if (!button) return;
  quickSyncLink = null;
  button.hidden = true;
  if (!ref) return;
  const link = await fetchServerVideoLink(ref);
  if (!link || link.type !== 'youtube' || !Array.isArray(link.coveredRefs) || !link.coveredRefs.length) return;
  // Guard against a slow fetch landing after the reader has already moved on
  // to a different daf, which would otherwise offer to sync the wrong video.
  if (canonicalDafRef($('dafRef').value) !== ref) return;
  quickSyncLink = link;
  button.hidden = false;
  button.title = `${link.label || link.url}\nCovers: ${link.coveredRefs.join(', ')}`;
}

async function startQuickSync() {
  if (!quickSyncLink) return;
  const ref = canonicalDafRef($('dafRef').value);
  const parsed = parseDafRef(ref);
  const variant = parsed?.variant || 'regular';
  const language = parsed?.language || 'en';
  const button = $('quickSyncButton');

  button.disabled = true;
  button.textContent = 'Starting…';
  setSyncProgress(0, ['Starting the server-side job…']);
  let jobId, resultUrl;
  try {
    const response = await fetch(TRIGGER_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        youtubeUrl: quickSyncLink.url,
        refs: quickSyncLink.coveredRefs,
        variant,
        language,
      })
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start the job.');
    ({ jobId, resultUrl } = await response.json());
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Sync this daf';
    showToast(`Could not start the sync: ${error.message}`, 'error');
    return;
  }

  button.textContent = 'Syncing…';
  // The progress bar lives inside the sync dialog, which isn't open here, so
  // say plainly how long this takes -- otherwise a job that's running fine
  // looks like a button that did nothing.
  showToast(`Syncing ${quickSyncLink.coveredRefs.join(', ')} on the server. `
    + 'This usually takes 10-40 minutes; you can keep using the site.');
  pollServerSyncResult(jobId, resultUrl,
    'Synced from YouTube! The daf and video are ready.', ref);
}

$('openSyncDialogButton')?.addEventListener('click', async () => {
  await loadTalmudIndex();
  renderSyncReadings();
  checkLocalAppStatus();
  $('syncDialog').showModal();
});

// Whether youtube-channel-sync.mjs (the hourly channel poll) should also
// dispatch a server-side OCR sync job automatically for a newly linked
// upload, instead of leaving it linked-but-unsynced until an admin notices
// and starts one by hand. Site-wide, not per-daf, so it's read from/written
// to results/settings.json rather than anything scoped to the daf on
// screen -- reflects the real saved value on load, not just this toggle's
// last-clicked state, since another admin (or another tab) may have
// changed it since.
if ($('autoSyncToggle')) {
  // Proxied through get-results-file.mjs -- see fetchServerAlignment above.
  fetch('/api/get-results-file?path=settings.json')
    .then((response) => (response.ok ? response.json() : null))
    .then((settings) => { if (settings) $('autoSyncToggle').checked = Boolean(settings.autoSyncNewUploads); })
    .catch(() => {}); // leave it unchecked, matching the server's own default-off behavior
}
$('autoSyncToggle')?.addEventListener('change', async (event) => {
  const enabled = event.target.checked;
  try {
    const response = await fetch('/api/save-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoSyncNewUploads: enabled }),
      // Ticking the toggle and immediately navigating away (the reported bug)
      // would otherwise let the browser abort this request mid-flight when
      // the page unloads, silently dropping the save with no error shown --
      // keepalive lets it finish in the background past unload, same as
      // sendBeacon.
      keepalive: true,
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not save the setting.');
    showToast(enabled
      ? 'New channel uploads will now sync automatically on the server.'
      : 'Automatic server-side sync for new uploads is off.');
  } catch (error) {
    event.target.checked = !enabled;
    showToast(`Could not save this setting: ${error.message}`, 'error');
  }
});

// Persists (or clears) an admin override of which sync method readers see
// by default for the daf on screen -- see loadDaf()'s dual-fetch and
// updateSyncMethodSwitchUi() for how this is read back. Always saves the
// CURRENTLY ACTIVE method (whatever the Caption sync/Voice sync toggle is
// on right now), so an admin previews with that toggle first, then checks
// this once satisfied, rather than the two controls needing to agree on
// which method to save independently.
$('syncMethodDefaultToggle')?.addEventListener('change', async (event) => {
  const checked = event.target.checked;
  const ref = state.dafRef;
  const method = checked ? state.activeSyncMethod : null;
  try {
    const response = await fetch('/api/save-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredSyncMethodRef: ref, preferredSyncMethod: method }),
      keepalive: true,
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not save the setting.');
    if (method === null) delete state.syncMethodSettings[ref];
    else state.syncMethodSettings[ref] = method;
    showToast(checked
      ? `Readers will now default to the ${method === 'voice' ? 'voice-recognition' : 'caption-OCR'} sync for this daf.`
      : 'Reverted to the automatic default (caption-OCR sync, when available).');
  } catch (error) {
    event.target.checked = !checked;
    showToast(`Could not save this setting: ${error.message}`, 'error');
  }
});
$('closeSyncDialog')?.addEventListener('click', () => $('syncDialog').close());
$('syncDialog')?.addEventListener('close', () => {
  // Deliberately do NOT stop polling here: a server-side (or local-app) job
  // keeps running whether or not this dialog is open, so closing it must
  // not abandon watching for the result. It'll still load automatically
  // and toast when done; reopening the dialog re-shows live progress.
});
$('syncTractateSelect')?.addEventListener('change', onSyncTractateChange);
$('syncDafSelect')?.addEventListener('change', onSyncDafChange);
$('dafTractateSelect')?.addEventListener('change', () => {
  refreshDafPickerOptions();
  onDafPickerChanged();
});
$('dafDafSelect')?.addEventListener('change', () => {
  refreshDafPickerAmud();
  onDafPickerChanged();
});
document.querySelectorAll('#dafAmudToggle .amud-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    document.querySelectorAll('#dafAmudToggle .amud-option').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
    refreshDafPickerVariantLanguage();
    onDafPickerChanged();
  });
});
document.querySelectorAll('#dafShiurToggle .shiur-variant-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    setActiveShiurVariant('dafShiurToggle', button.dataset.variant);
    onDafPickerChanged();
  });
});
document.querySelectorAll('#dafLanguageToggle .language-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    setActiveLanguage('dafLanguageToggle', button.dataset.language);
    onDafPickerChanged();
  });
});
// Only present on browse/index.html -- optional chaining makes this a no-op
// everywhere else, same pattern as the camera-scan listeners above.
$('browsePrevButton')?.addEventListener('click', () => turnBrowseAmud(-1));
$('browseNextButton')?.addEventListener('click', () => turnBrowseAmud(1));
$('dafPrevAmudButton')?.addEventListener('click', () => turnBrowseAmud(-1));
$('dafNextAmudButton')?.addEventListener('click', () => turnBrowseAmud(1));
// A catalog link (?ref=Chullin+86a&variant=chazarah&language=hebrew) should
// land straight on that daf instead of the built-in demo. The picker it
// feeds needs the tractate index, but the daf itself does not: paint the
// requested name and start the alignment fetch now, and sync the picker
// once the index arrives. Scan and the daf browser keep their own paths.
let bootLoadStarted = false;
const bootParams = new URLSearchParams(location.search);
if (!state.browseMode && bootParams.get('view') !== 'scan') {
  const bootRef = fullRefFromSearch(bootParams);
  if (bootRef) {
    switchDafView('page');
    paintRequestedDafSkeleton(bootRef);
    bootLoadStarted = true;
    const seekWord = bootParams.get('seekWord');
    loadDaf(bootRef).then(() => {
      if (seekWord !== null && !Number.isNaN(Number(seekWord))) {
        seekToVilnaWord(realDafRef(bootRef), Number(seekWord));
        forgetOpeningMoment();
      } else {
        resumeFromSearch(bootParams);
      }
    });
  }
}
loadTalmudIndex().then(() => {
  const params = new URLSearchParams(location.search);
  // The player is a video + printed-daf experience. Start in the Vilna
  // view before loading the requested lesson so renderDaf() can fetch and
  // paint the page immediately, without briefly showing the old text view.
  // Daf Scan remains reachable from its dedicated navigation entry, but it
  // is no longer offered as a mode switch inside the regular player.
  if (!state.browseMode && params.get('view') !== 'scan') switchDafView('page');
  // ?view=scan (from the shared nav's "Daf Scan" tab) jumps straight to
  // the Scan view -- independent of whether a ref was also given, since the
  // scan flow resolves its own daf once a photo is scanned. Tapping a
  // recognized word then loads/seeks the video right here on the normal
  // player-page layout (see tapScannedWord), the same as any other daf.
  if (params.get('view') === 'scan') {
    switchDafView('scan');
    // Arriving here fresh (no ref already given to load) has no video to
    // show yet -- keep the player panel hidden, full-width scan card only,
    // until a photo is actually scanned and matched (see showScanResult),
    // rather than showing an empty player next to it from the first paint.
    if (!params.get('ref')) document.body.classList.add('scan-pending');
  }
  const ref = params.get('ref');
  // The Daf browser (browse/index.html) has no video to load -- land on
  // whatever ref the query string names, or default to today's Daf Yomi
  // (falling back to the picker's own first-option default if that lookup
  // fails) so the page never opens to a blank/arbitrary state.
  if (state.browseMode) {
    if (ref) {
      syncDafPickerFromRef(ref);
      switchDafView('page'); // the whole point of this page is the page image, not plain text
      // A link that names its shiur (a variant, a language or a maggid) loads it; one that
      // names only the daf leaves the choice to the reader if the daf has several.
      const wantedMaggid = MAGGIDIM.find((m) => m.marker && m.id === params.get('maggid'));
      const parsedRef = parseDafRef(ref);
      state.browseLoadExplicit = Boolean(params.get('variant') || params.get('language') || wantedMaggid
        || parsedRef?.variant === 'chazarah' || parsedRef?.language === 'he' || parsedRef?.maggid);
      state.maggid = wantedMaggid ? wantedMaggid.id : (parsedRef?.maggid || null);
      if (params.get('variant') === 'chazarah') setActiveShiurVariant('dafShiurToggle', 'chazarah');
      if (params.get('language') === 'hebrew' || params.get('language') === 'he') setActiveLanguage('dafLanguageToggle', 'he');
      onDafPickerChanged();
    } else {
      switchDafView('page');
      fetchTodaysDafRef().then((todaysRef) => {
        if (todaysRef) syncDafPickerFromRef(todaysRef);
        onDafPickerChanged();
      });
    }
    return;
  }
  if (!ref) return;
  const fullRef = fullRefFromSearch(params);
  if (bootLoadStarted) {
    if (fullRef) syncDafPickerFromRef(fullRef);
    return;
  }
  loadDaf(fullRef).then(() => {
    // ?seekWord=<n> (from the Daf browser's tap-a-word deep link) jumps
    // straight to that word's moment once the alignment's finished loading,
    // instead of just landing on the daf from the top -- seekToVilnaWord
    // wants the plain, variant-/language-less ref its own wordTimeline/
    // segments are keyed under (see realDafRef), not fullRef itself.
    const seekWord = params.get('seekWord');
    if (seekWord !== null && !Number.isNaN(Number(seekWord))) {
      seekToVilnaWord(realDafRef(fullRef), Number(seekWord));
      forgetOpeningMoment();
    } else {
      resumeFromSearch(params);
    }
  });
});
document.querySelectorAll('#syncAmudToggle .amud-option').forEach((button) => {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    document.querySelectorAll('#syncAmudToggle .amud-option').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
  });
});
document.querySelectorAll('#syncShiurToggle .shiur-variant-option').forEach((button) => {
  button.addEventListener('click', () => setActiveShiurVariant('syncShiurToggle', button.dataset.variant));
});
document.querySelectorAll('#syncLanguageToggle .language-option').forEach((button) => {
  button.addEventListener('click', () => setActiveLanguage('syncLanguageToggle', button.dataset.language));
});
$('syncAddReadingButton')?.addEventListener('click', addSyncReading);
$('syncClearReadingsButton')?.addEventListener('click', clearSyncReadings);
$('syncVideoInput')?.addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  syncState.localVideoFile = file || null;
  $('syncVideoFileName').textContent = file ? file.name : 'Processed on this computer, never uploaded';
});
$('syncLocalStartButton')?.addEventListener('click', startLocalSync);
$('syncDriveStartButton')?.addEventListener('click', startDriveSync);
$('syncYoutubeStartButton')?.addEventListener('click', startYoutubeSync);
$('syncVoiceStartButton')?.addEventListener('click', startVoiceSync);
$('quickSyncButton')?.addEventListener('click', startQuickSync);
document.querySelectorAll('.sync-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.sync-tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    });
    document.querySelectorAll('.sync-source-panel').forEach((panel) => {
      panel.hidden = panel.id !== tab.dataset.syncPanel;
    });
    if (tab.dataset.syncPanel === 'syncYoutubePanel' || tab.dataset.syncPanel === 'syncVoicePanel') prefillYoutubeSyncTab();
  });
});

// --- Watch history: the home page's "Continue learning" row ------------------
// Where the reader is in each shiur they watch, on this device only: the
// player's own link (daf, variant, language, maggid), the video, the time
// reached and the length. Written every few seconds while a shiur plays and
// when the page is left; ?t=<seconds> on a link from that row resumes there.
const WATCH_HISTORY_KEY = 'dafsync.watchHistory';
const WATCH_HISTORY_MAX = 30;
const WATCH_HISTORY_PARAMS = ['ref', 'variant', 'language', 'maggid'];

function recordWatchProgress() {
  if (!/^\/(player|watch)\//.test(location.pathname)) return;
  const source = state.videoSource;
  if (!['youtube', 'lakewood'].includes(source?.type) || !source.videoId) return;
  const time = getCurrentTime();
  if (!(time > 5)) return;
  // Not over a place that has not been read yet (account-features.js).
  if (window.dafPlaceAtRisk?.(time)) return;
  const search = new URLSearchParams(location.search);
  const link = new URLSearchParams();
  for (const name of WATCH_HISTORY_PARAMS) if (search.get(name)) link.set(name, search.get(name));
  if (!link.get('ref')) return;
  const entry = {
    key: link.toString(),
    url: `/player/?${link.toString()}`,
    ref: link.get('ref'),
    videoId: source.videoId,
    time: Math.floor(time),
    duration: Math.floor(getDuration() || 0),
    updatedAt: Date.now(),
  };
  try {
    const list = JSON.parse(localStorage.getItem(WATCH_HISTORY_KEY) || '[]');
    const rest = Array.isArray(list) ? list.filter((item) => item?.key !== entry.key) : [];
    localStorage.setItem(WATCH_HISTORY_KEY, JSON.stringify([entry, ...rest].slice(0, WATCH_HISTORY_MAX)));
  } catch { /* not remembered */ }
}

// The place reached in the recording on screen, as this device last kept it.
function readWatchPlace() {
  if (!/^\/(player|watch)\//.test(location.pathname) || !state.videoSource?.videoId) return null;
  try {
    const list = JSON.parse(localStorage.getItem(WATCH_HISTORY_KEY) || '[]');
    const entry = Array.isArray(list) ? list.find((item) => item?.videoId === state.videoSource.videoId) : null;
    return entry ? { time: Number(entry.time) || 0, duration: Number(entry.duration) || 0, updatedAt: Number(entry.updatedAt) || 0 } : null;
  } catch {
    return null;
  }
}

function resumeFromSearch(params) {
  const at = Number(params.get('t'));
  if (Number.isFinite(at) && at > 0) seek(at);
  forgetOpeningMoment();
}

// ?t= and ?seekWord= say where the shiur opens, once. Left in the address,
// they sent a page the phone had dropped and loaded again back to that moment
// instead of to where the reader had got to since.
function forgetOpeningMoment() {
  if (!onPlayerPage()) return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has('t') && !url.searchParams.has('seekWord')) return;
  url.searchParams.delete('t');
  url.searchParams.delete('seekWord');
  try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch { /* keep the address */ }
}

setInterval(() => {
  if (!document.hidden && !isPaused()) recordWatchProgress();
}, 8000);
window.addEventListener('pagehide', recordWatchProgress);
document.addEventListener('visibilitychange', () => { if (document.hidden) recordWatchProgress(); });
