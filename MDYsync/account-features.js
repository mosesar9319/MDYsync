// Signed-in extras: favoriting a daf, resuming playback where a reader left
// off, and syncing overlay/player preferences across devices. Runs as a
// classic deferred script after app.js/catalog.js, sharing their top-level
// bindings (state, parseDafRef, refKey, getCurrentTime, getDuration, seek,
// readWatchPlace,
// showToast, formatTime, escapeHtml, $) the same way catalog.js does.
'use strict';

function currentDafInfo() {
  if (!state.dafRef) return null;
  const parsed = parseDafRef(state.dafRef);
  if (!parsed) return null;
  const variant = parsed.variant === 'chazarah' ? 'chazarah' : 'regular';
  const variantSuffix = variant === 'chazarah' ? ' (Chazarah Daf)' : '';
  const languageSuffix = parsed.language === 'he' ? ' (Hebrew)' : '';
  return {
    key: refKey(state.dafRef),
    variant,
    display: `${parsed.tractate} ${parsed.daf}${parsed.amud}${variantSuffix}${languageSuffix}`,
  };
}

// --- Favorites ---------------------------------------------------------

async function refreshFavoriteButton() {
  const button = $('favoriteButton');
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  const info = currentDafInfo();
  if (!user || !info) {
    button.hidden = true;
    return;
  }
  button.hidden = false;
  const { data } = await auth.client
    .from('favorites').select('ref_key')
    .eq('user_id', user.id).eq('ref_key', info.key).eq('variant', info.variant)
    .maybeSingle();
  button.textContent = data ? '★' : '☆';
  button.classList.toggle('is-favorited', Boolean(data));
}

$('favoriteButton').addEventListener('click', async () => {
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  const info = currentDafInfo();
  if (!user || !info) return;
  const favorited = $('favoriteButton').classList.contains('is-favorited');
  if (favorited) {
    await auth.client.from('favorites').delete()
      .eq('user_id', user.id).eq('ref_key', info.key).eq('variant', info.variant);
  } else {
    await auth.client.from('favorites')
      .insert({ user_id: user.id, ref_key: info.key, variant: info.variant, ref_display: info.display });
  }
  refreshFavoriteButton();
});

async function openFavoritesDialog() {
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  const list = $('favoritesList');
  if (user) {
    const { data, error } = await auth.client
      .from('favorites').select('*').eq('user_id', user.id).order('created_at', { ascending: false });
    if (!error && data?.length) {
      list.innerHTML = data.map((row) => `
        <button type="button" class="favorite-item" data-ref="${escapeHtml(row.ref_display || row.ref_key)}">
          ${escapeHtml(row.ref_display || row.ref_key)}
        </button>`).join('');
      list.querySelectorAll('.favorite-item').forEach((button) => {
        button.addEventListener('click', () => {
          $('favoritesDialog').close();
          loadDaf(button.dataset.ref);
          document.querySelector('.player-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    } else {
      list.innerHTML = '<p class="field-note">No favorites yet. Use the star next to "Current location" while viewing a daf.</p>';
    }
  }
  $('favoritesDialog').showModal();
}

$('myFavoritesButton').addEventListener('click', () => {
  $('accountDropdown').hidden = true;
  openFavoritesDialog();
});
$('closeFavoritesDialog').addEventListener('click', () => $('favoritesDialog').close());

// --- The reader's place in a shiur ---------------------------------------
//
// A shiur opens where it was left. The place is kept twice: on this device
// (app.js's watch history, written at once, signed in or not) and in the
// account (the `progress` row, which follows the reader to other devices).
// A phone drops the page while its screen is off or another app is open, and
// loads it afresh on the way back, so:
//
//  - the device's place is used as soon as the recording is up. The account's
//    needs the session, which can take seconds to be renewed after hours
//    away; it is used when it is the newer of the two.
//  - nothing is saved for a shiur until its place has been read. The fresh
//    page, at 0:00, used to save over the place it had not read yet.
//  - a seek of the reader's own, or a link that names a moment, wins.

const PLACE_POLL_MS = 250;
const PLACE_PLAYER_WAIT_MS = 60000;
// The account's place may still move the shiur this long after the device's did.
const PLACE_ACCOUNT_MOVES_MS = 15000;
const PLACE_WORTH_RESUMING_SECONDS = 3;
// This close to the end the shiur was finished: it starts over.
const PLACE_END_SECONDS = 15;

// The shiur on screen:
//   { identity, deviceRead (its place on this device is dealt with),
//     accountRead (the id of the user whose row has been read), reading,
//     device (that place), chosen (the reader or a link said where to start),
//     heldAt (when the device's place was dealt with), accountGivenUp, savedPosition }
let shiurPlace = null;

const placeWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentDafIdentity() {
  const info = currentDafInfo();
  return info ? `${info.key}:${info.variant}` : null;
}

// Whether a saved place is one in the recording now on screen. A livestream
// and the edited upload that replaces it are the same daf, not the same clock.
function placeFits(seconds, savedDuration) {
  if (!(seconds > PLACE_WORTH_RESUMING_SECONDS)) return false;
  const duration = getDuration();
  if (seconds > duration - PLACE_END_SECONDS) return false;
  return !(savedDuration > 0) || Math.abs(savedDuration - duration) <= 60;
}

function goToPlace(seconds) {
  if (Math.abs(getCurrentTime() - seconds) < 2) return;
  seek(seconds);
  showToast(`Resumed ${currentDafInfo().display} from ${formatTime(seconds)}.`);
}

async function openAtPlace(mine) {
  const stillHere = () => shiurPlace === mine && currentDafIdentity() === mine.identity;
  const seeksBefore = state.deliberateSeeks;
  const started = Date.now();
  // The daf's own loading ends by sending the recording to 0:00, and its
  // length is what a saved place is checked against.
  while (state.dafLoads > 0 || !(getDuration() > 0)) {
    if (!stillHere() || Date.now() - started > PLACE_PLAYER_WAIT_MS) return;
    await placeWait(PLACE_POLL_MS);
  }
  if (!stillHere()) return;
  const live = state.videoSource?.liveStatus === 'live';
  mine.chosen = live || state.deliberateSeeks !== seeksBefore;
  mine.device = readWatchPlace();
  if (!mine.chosen && mine.device && placeFits(mine.device.time, mine.device.duration)) goToPlace(mine.device.time);
  mine.seeks = state.deliberateSeeks;
  mine.heldAt = Date.now();
  mine.deviceRead = true;
  await readAccountPlace(mine);
}

async function readAccountPlace(mine) {
  const auth = window.DafSyncAuth;
  if (!auth || !mine.deviceRead || mine.reading) return;
  mine.reading = true;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const user = auth.getUser();
      const info = currentDafInfo();
      if (!user || shiurPlace !== mine || currentDafIdentity() !== mine.identity || mine.accountRead === user.id) return;
      const { data, error } = await auth.client
        .from('progress').select('position_seconds, duration_seconds, updated_at')
        .eq('user_id', user.id).eq('ref_key', info.key).eq('variant', info.variant)
        .maybeSingle();
      if (shiurPlace !== mine || currentDafIdentity() !== mine.identity) return;
      if (!error) {
        const newer = !mine.device || Date.parse(data?.updated_at) > mine.device.updatedAt;
        // A reader already listening is moved only when nothing here said
        // where to start; otherwise not after the first few seconds.
        const inTime = !mine.device || Date.now() - mine.heldAt < PLACE_ACCOUNT_MOVES_MS;
        const position = Number(data?.position_seconds);
        if (data && newer && inTime && !mine.chosen && state.deliberateSeeks === mine.seeks
            && placeFits(position, Number(data.duration_seconds))) goToPlace(position);
        mine.accountRead = user.id;
        return;
      }
      // Not read (no connection yet, usually): nothing is saved over it, and it is asked for again.
      await placeWait(2000 * (attempt + 1));
    }
    mine.accountGivenUp = true;   // this device keeps its own from here; the account's row is left alone until it is read
  } finally {
    mine.reading = false;
  }
}

const placeRead = () => Boolean(shiurPlace?.deviceRead && shiurPlace.identity === currentDafIdentity());

let sessionRead = !window.DafSyncAuth;
window.DafSyncAuth?.ready?.then(() => { sessionRead = true; }, () => { sessionRead = true; });

// The watch history in app.js asks this before it writes `time`: whether that
// would cover a place further on that has not been read yet.
window.dafPlaceAtRisk = (time) => {
  const mine = shiurPlace?.identity === currentDafIdentity() ? shiurPlace : null;
  if (mine?.deviceRead) {
    if (mine.chosen || mine.device || mine.accountGivenUp) return false;
  } else {
    const device = readWatchPlace();
    if (device) return device.time > time;
  }
  if (!sessionRead) return true;
  const user = window.DafSyncAuth?.getUser();
  return Boolean(user && mine && mine.accountRead !== user.id);
};

function saveProgress() {
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  const info = currentDafInfo();
  if (!user || !info || !placeRead()) return;
  if (shiurPlace.accountRead !== user.id) { readAccountPlace(shiurPlace); return; }
  if (playerLostItsPlace()) return;
  const position = getCurrentTime();
  // A shiur left paused says nothing new: writing it again would make this
  // device's place look newer than one reached since on another.
  if (!(position > 0) || position === shiurPlace.savedPosition) return;
  const mine = shiurPlace;
  mine.savedPosition = position;
  const duration = getDuration();
  const failed = (error) => { mine.savedPosition = null; console.error('Could not save progress.', error); };
  auth.client.from('progress').upsert({
    user_id: user.id,
    ref_key: info.key,
    variant: info.variant,
    ref_display: info.display,
    position_seconds: position,
    duration_seconds: duration || null,
    updated_at: new Date().toISOString(),
  }).then(({ error }) => { if (error) failed(error); }, failed);
}

// Away and back without the page being dropped: the player itself may have
// let go of the recording and be at its start again. It is sent back to where
// it was, unless the reader moved it meanwhile (the lock screen's buttons).
let placeLeftAt = null;

function playerLostItsPlace() {
  return Boolean(placeLeftAt && placeLeftAt.identity === currentDafIdentity()
    && placeLeftAt.videoId === state.videoSource?.videoId
    && placeLeftAt.seeks === state.seekCount
    && placeLeftAt.time > 10 && getCurrentTime() < 3);
}

function rememberLeaving() {
  if (playerLostItsPlace()) return;
  placeLeftAt = placeRead() && state.videoSource?.liveStatus !== 'live' ? {
    identity: shiurPlace.identity, videoId: state.videoSource?.videoId, time: getCurrentTime(), seeks: state.seekCount,
  } : null;
}

async function checkPlaceOnReturn() {
  const mine = placeLeftAt;
  // The player can take a few seconds to notice that it lost the recording.
  for (let look = 0; mine && look < 10; look += 1) {
    if (document.hidden || placeLeftAt !== mine) return;
    if (playerLostItsPlace() && getDuration() > 0) {
      const { time } = mine;
      placeLeftAt = null;
      seek(time);
      return;
    }
    await placeWait(500);
  }
  if (placeLeftAt === mine && !document.hidden) placeLeftAt = null;
}

setInterval(saveProgress, 8000);
window.addEventListener('pagehide', saveProgress);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    rememberLeaving();
    saveProgress();
  } else {
    checkPlaceOnReturn();
  }
});

// --- Saved overlay/player preferences ------------------------------------

const OVERLAY_PREF_IDS = [
  'overlayModeSelect', 'overlayOpacitySlider',
  'overlayOpacityTargetSelect', 'overlayIdleSelect', 'overlayZoomSlider',
];

function readOverlayPrefs() {
  // Display settings only. `enabled` used to mean "open in Daf on video"
  // and is no longer read or written.
  return {
    mode: $('overlayModeSelect').value,
    opacity: $('overlayOpacitySlider').value,
    opacityTarget: $('overlayOpacityTargetSelect').value,
    idleMode: $('overlayIdleSelect').value,
    zoom: $('overlayZoomSlider').value,
  };
}

function applyOverlayPrefs(prefs) {
  if (!prefs) return;
  if (prefs.mode) $('overlayModeSelect').value = prefs.mode;
  if (prefs.opacity != null) $('overlayOpacitySlider').value = prefs.opacity;
  if (prefs.opacityTarget) $('overlayOpacityTargetSelect').value = prefs.opacityTarget;
  if (prefs.idleMode) $('overlayIdleSelect').value = prefs.idleMode;
  if (prefs.zoom != null) $('overlayZoomSlider').value = prefs.zoom;
  // prefs.enabled used to be reapplied as the viewing mode. That checkbox
  // is Daf on video, so an old saved "on" replaced Split — the account
  // default and a choice the reader had just made — on every load.
  // Opacity, crop, and zoom still follow the saved overlay settings.
  ['overlayModeSelect', 'overlayOpacityTargetSelect', 'overlayIdleSelect'].forEach((id) => $(id).dispatchEvent(new Event('change')));
  ['overlayOpacitySlider', 'overlayZoomSlider'].forEach((id) => $(id).dispatchEvent(new Event('input')));
}

let prefsSaveTimer = null;
function schedulePrefsSave() {
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  if (!user) return;
  clearTimeout(prefsSaveTimer);
  prefsSaveTimer = setTimeout(() => {
    auth.client.from('preferences')
      .upsert({ user_id: user.id, data: readOverlayPrefs(), updated_at: new Date().toISOString() })
      .then(({ error }) => { if (error) console.error('Could not save preferences.', error); });
  }, 800);
}

OVERLAY_PREF_IDS.forEach((id) => {
  const el = $(id);
  el?.addEventListener('change', schedulePrefsSave);
  el?.addEventListener('input', schedulePrefsSave);
});
async function loadAndApplyPreferences() {
  const auth = window.DafSyncAuth;
  const user = auth?.getUser();
  if (!user) return;
  const { data } = await auth.client.from('preferences').select('data').eq('user_id', user.id).maybeSingle();
  if (data?.data) applyOverlayPrefs(data.data);
}

// --- Wiring ---------------------------------------------------------------

// #dafTitle is watched (rather than hooking loadDaf directly) so this file
// stays fully decoupled from app.js's own load path -- but #dafTitle's text
// is rewritten on every segment transition during ordinary playback, not
// just on an actual daf change (updateActiveSegment sets it unconditionally
// off the active segment's own daf, and .textContent= always replaces the
// underlying text node -- even when the string happens to come out
// identical -- so it mutates on every single phrase, not only when the
// printed daf actually changes). Without a guard, that fired
// the resume on every phrase transition too: a real, reproducible
// report confirmed the exact resulting symptom -- any signed-in reader with
// a saved progress row got their video yanked back to that saved timestamp
// every few seconds for the rest of playback, reading as "stuck repeating a
// split second of video forever," fixed only by signing out (the one thing
// that made it bail out at its own `if (!user) return`).
// Keyed on the daf's own identity (ref key + variant) rather than the raw
// text, so it only re-fires on an actual daf change -- a real loadDaf(),
// forward-redirect into a new daf, or a page reload -- never on the
// same daf's own segments ticking forward.
let lastObservedDafIdentity = null;

new MutationObserver(() => {
  const identity = currentDafIdentity();
  if (identity === lastObservedDafIdentity) return;
  lastObservedDafIdentity = identity;
  refreshFavoriteButton();
  shiurPlace = identity ? { identity, deviceRead: false, accountRead: null } : null;
  if (shiurPlace) openAtPlace(shiurPlace).catch((error) => console.error('Could not return to the saved place.', error));
}).observe($('dafTitle'), { childList: true, characterData: true, subtree: true });

window.DafSyncAuth?.onChange(async (user) => {
  refreshFavoriteButton();
  // Signed in only now, or the session took a while: the account's place is still to be read.
  if (user && shiurPlace) readAccountPlace(shiurPlace).catch((error) => console.error('Could not read the saved place.', error));
  // The account default can only be read once the session exists. A mode
  // already chosen (the link, or a click) is left as it is.
  if (typeof window.applyInitialViewerMode === 'function') window.applyInitialViewerMode();
  if (user) await loadAndApplyPreferences();
});
