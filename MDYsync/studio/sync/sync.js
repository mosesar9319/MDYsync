// The sync dashboard (studio/sync/): for one shiur, when every word of the daf
// is said, which words were matched to no part of it and where they most likely
// are, and the tools to sync those by hand or move the ones already matched.
//
// What the words of a sync say, and how a change goes into it, is
// sync-report.mjs; this file only draws it and collects the changes. A change is
// a draft in this browser until Publish, which sends the whole list to
// save-manual-syncs.mjs.

import {
  amudOf, applyPlacements, countWords, joinedPlacement, joinShortRuns, mergePlacements, movedPlacements, pathsOf, placementId, placementsFor,
  sourceLabel, spansOf, syncReport,
} from '/sync-report.mjs';
import { MASECHTOS, displayName, masechtaByName } from '/shared/masechtos.mjs';
import { dafYomiOfDay, localDayNumber } from '/shared/daf-yomi.mjs';
import { MAGGIDIM } from '/shared/maggidim.mjs';

const $ = (id) => document.getElementById(id);
const { MdyFiles } = window; // mdy-files.js, a plain script
const NUDGES = [-1, -0.5, -0.1, 0.1, 0.5, 1];
const DRAFT_KEY = 'dafsync.syncDraft.';

const S = {
  shiurim: [], name: null, plain: null, jobId: null, base: null, saved: [], draft: [], undo: [],
  report: null, view: 'daf', amudim: null, pick: null, choosing: null, fresh: null, marks: {}, media: null, now: null, loading: 0,
};

// --- Small things -------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

// 921.5 -> "15:21.5"; 4021 -> "1:07:01.0"
function clock(seconds, tenths = true) {
  const t = Math.max(0, tenths ? Math.round(seconds * 10) / 10 : Math.floor(seconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${tenths ? s.toFixed(1).padStart(4, '0') : String(s).padStart(2, '0')}`;
}
function readClock(text) {
  const parts = String(text).trim().split(':');
  if (!parts.length || parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) return null;
  return parts.reduce((sum, part) => sum * 60 + Number(part), 0);
}
function lasting(seconds) {
  if (seconds < 90) return `${seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
}
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const textOf = (from, to) => S.report.words.slice(from, to + 1).map((word) => word.text).join(' ');
const shortAmud = (amud) => amud.split(' ').pop();

let toastTimer;
function toast(message, error = false) {
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), error ? 9000 : 4000);
}
const say = (message) => { $('sdStatus').textContent = message; $('sdStatus').hidden = !message; };

// --- Which shiur ----------------------------------------------------------------

// A sync's name: [Voice-][<maggid>-][Hebrew-][Chazarah-Daf-]<recording's id>
function describe(name) {
  let rest = name.slice(0, -11);
  const take = (prefix) => (prefix && rest.startsWith(prefix) ? ((rest = rest.slice(prefix.length)), true) : false);
  const voice = take('Voice-');
  const maggid = MAGGIDIM.find((m) => take(m.keyPrefix)) || MAGGIDIM[0];
  const hebrew = take('Hebrew-');
  const chazarah = take('Chazarah-Daf-');
  const kind = `${chazarah ? 'Chazarah' : 'Full shiur'}, ${hebrew ? 'Hebrew' : 'English'}`;
  return { id: name.slice(-11), voice, maggid, hebrew, chazarah, label: `${maggid.name}: ${kind}${voice && !maggid.keyPrefix ? ' (voice sync)' : ''}` };
}
const splitRef = (ref) => {
  const [, tractate, daf, amud] = /^(.+) (\d+)([ab])$/.exec(ref) || [];
  return tractate ? { tractate, daf: Number(daf), amud } : null;
};

function options(select, rows, value) {
  select.replaceChildren(...rows.map(([key, label]) => el('option', { value: String(key) }, label)));
  if (rows.some(([key]) => String(key) === String(value))) select.value = String(value);
}

// masechta -> daf -> [shiur]
function byDaf() {
  const tree = new Map();
  for (const shiur of S.shiurim) {
    for (const at of new Set(shiur.refs.map((ref) => { const p = splitRef(ref); return p && `${p.tractate}|${p.daf}`; }).filter(Boolean))) {
      const [tractate, daf] = at.split('|');
      if (!tree.has(tractate)) tree.set(tractate, new Map());
      const dapim = tree.get(tractate);
      if (!dapim.has(Number(daf))) dapim.set(Number(daf), []);
      dapim.get(Number(daf)).push(shiur);
    }
  }
  return tree;
}

function fillPicker({ tractate, daf, name } = {}) {
  const tree = byDaf();
  const tractates = MASECHTOS.filter((m) => tree.has(m.name));
  options($('sdMasechta'), tractates.map((m) => [m.name, displayName(m)]), tractate);
  const dapim = [...(tree.get($('sdMasechta').value)?.keys() || [])].sort((a, b) => a - b);
  options($('sdDaf'), dapim.map((n) => [n, String(n)]), daf ?? dapim[dapim.length - 1]);
  const shiurim = tree.get($('sdMasechta').value)?.get(Number($('sdDaf').value)) || [];
  options($('sdShiur'), shiurim.map((s) => [s.name, `${describe(s.name).label}${s.manual ? ' ✎' : ''}`]), name);
}

function firstDaf() {
  const tree = byDaf();
  const today = dafYomiOfDay(localDayNumber());
  const dapim = [...(tree.get(today?.masechta.name)?.keys() || [])].filter((n) => n <= today.daf);
  if (dapim.length) return { tractate: today.masechta.name, daf: Math.max(...dapim) };
  return { tractate: [...tree.keys()][0] };
}

async function loadIndex() {
  const response = await fetch('/api/sync-index');
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'The list of shiurim could not be read.');
  S.shiurim = (await response.json()).shiurim;
  const asked = new URLSearchParams(location.search).get('shiur');
  const known = S.shiurim.find((shiur) => shiur.name === asked);
  if (known) {
    const at = splitRef(known.refs[0] || '');
    fillPicker(at ? { ...at, name: known.name } : firstDaf());
    await openShiur(known.name);
  } else {
    fillPicker(firstDaf());
    if ($('sdShiur').value) await openShiur($('sdShiur').value);
    else say('No shiur is synced yet.');
  }
}

// --- Opening a shiur --------------------------------------------------------------

// Asked for afresh each time: the copy the site keeps for a minute may be from
// before the last publish.
async function resultsFile(path) {
  const response = await fetch(`/api/get-results-file?path=${encodeURIComponent(path)}&optional=1&t=${Date.now()}`);
  if (!response.ok) throw new Error('The sync could not be read. Try again in a minute.');
  return response.json();
}

async function openShiur(name) {
  if (S.name && S.name !== name) stopMedia();
  const turn = ++S.loading;
  $('sdBoard').hidden = true;
  $('sdPublishBar').hidden = true;
  say('Loading the sync…');
  const paths = pathsOf(name);
  try {
    const [published, list] = await Promise.all([resultsFile(paths.video), resultsFile(paths.manual)]);
    if (!published) throw new Error('That shiur has no published sync.');
    const plain = published.manualSync ? await resultsFile(paths.plain) : published;
    if (!plain) throw new Error('The sync from before the changes by hand is missing, so this shiur cannot be shown.');
    if (turn !== S.loading) return;
    Object.assign(S, {
      name, plain, jobId: published.jobId ?? null, base: list?.savedAt ?? null, saved: list?.placements || [], undo: [], pick: null, choosing: null, fresh: null, marks: {}, now: null,
    });
    S.draft = savedDraft() || S.saved;
    const url = new URL(location.href);
    url.searchParams.set('shiur', name);
    history.replaceState(null, '', url);
    const own = plain.primaryRefs?.length ? plain.primaryRefs : plain.coveredRefs || [];
    S.amudim = own;
    say('');
    $('sdBoard').hidden = false;
    drawSummary();
    openMedia();
    recompute();
  } catch (error) {
    if (turn === S.loading) say(error.message);
  }
}

const keyOfDraft = () => DRAFT_KEY + S.name;
function savedDraft() {
  try {
    const kept = JSON.parse(localStorage.getItem(keyOfDraft()) || 'null');
    if (!Array.isArray(kept?.placements)) return null;
    // The words may have been published, or the shiur synced again, since.
    const { refused } = applyPlacements(S.plain, kept.placements);
    if (refused.length) toast(`${count(refused.length, 'unpublished change')} no longer fits this sync and was left out.`, true);
    const out = new Set(refused.map(({ placement }) => placement));
    return kept.placements.filter((placement) => !out.has(placement));
  } catch { return null; }
}
function keepDraft() {
  try {
    if (pending()) localStorage.setItem(keyOfDraft(), JSON.stringify({ placements: S.draft }));
    else localStorage.removeItem(keyOfDraft());
  } catch { /* storage blocked: the draft lives as long as the page */ }
}

const same = (a, b) => placementId(a) === placementId(b) && a.start === b.start && a.end === b.end && a.join === b.join;
function pending() {
  const news = S.draft.filter((p) => !S.saved.some((q) => same(p, q))).length;
  const words = new Set(S.draft.map(placementId));
  return news + S.saved.filter((q) => !words.has(placementId(q)) && !S.draft.some((p) => p.ref === q.ref && p.w0 <= q.w1 && p.w1 >= q.w0)).length;
}

function change(next) {
  // Words joined to a phrase that this takes out have nothing to go with: they are
  // unmatched again.
  const gone = new Set(applyPlacements(S.plain, next).refused.map(({ placement }) => placement));
  S.undo.push(S.draft);
  S.draft = next.filter((p) => !(p.join && gone.has(p)));
  keepDraft();
  recompute();
}

function recompute() {
  S.report = syncReport(applyPlacements(S.plain, S.draft).alignment);
  S.now = null;
  drawFigures();
  drawStrip();
  drawView();
  drawEdit();
  drawPublish();
  tick();
}

// --- What this sync is ------------------------------------------------------------

function drawSummary() {
  const about = describe(S.name);
  const own = S.amudim.map(splitRef).filter(Boolean);
  const masechta = own[0] && masechtaByName(own[0].tractate);
  $('sdTitle').textContent = `${own[0] ? `${masechta ? displayName(masechta) : own[0].tractate} ${own[0].daf}` : S.plain.title}, ${about.label}`;
  const marker = `${about.maggid.marker ? ` (${about.maggid.marker})` : ''}${about.chazarah ? ' (Chazarah Daf)' : ''}${about.hebrew ? ' (Hebrew)' : ''}`;
  $('sdOpen').href = `/player/?ref=${encodeURIComponent((S.amudim[0] || '') + marker)}`;
  $('sdHistory').open = false;
  $('sdChanges').replaceChildren();

  const others = (S.plain.coveredRefs || []).filter((ref) => !S.amudim.includes(ref));
  const tabs = [[S.amudim, own.length > 1 ? `Daf ${own[0].daf}` : shortAmud(S.amudim[0] || '')]];
  if (S.amudim.length > 1) for (const amud of S.amudim) tabs.push([[amud], shortAmud(amud)]);
  for (const amud of others) tabs.push([[amud], `${shortAmud(amud)} (other daf)`]);
  $('sdAmudim').replaceChildren(...tabs.map(([amudim, label], n) => el('button', {
    type: 'button',
    'aria-pressed': String(n === 0),
    onclick: (event) => {
      S.amudim = amudim;
      for (const button of $('sdAmudim').children) button.setAttribute('aria-pressed', String(button === event.currentTarget));
      drawFigures();
      drawView();
    },
  }, label)));
}

function drawFigures() {
  const { words, unmatched, phrases, duration } = S.report;
  const n = countWords(words, S.amudim);
  const percent = (part) => (!n.total ? '' : part && part / n.total < 0.01 ? 'under 1%' : `${Math.round((part / n.total) * 100)}%`);
  const places = unmatched.filter((run) => shown(run.from, run.to)).length;
  const figure = (label, value, note, kind) => el('div', { class: kind }, el('dt', {}, label), el('dd', {}, el('strong', {}, value.toLocaleString('en-US')), ' ', el('span', {}, note)));
  $('sdFigures').replaceChildren(
    figure('Words on the daf', n.total, S.amudim.map(shortAmud).join(' and ')),
    figure('Matched', n.matched, percent(n.matched), 'is-matched'),
    figure('Synced by hand', n.manual, n.manual ? percent(n.manual) : '', 'is-manual'),
    figure('Not matched', n.unmatched, n.unmatched ? `${percent(n.unmatched)}, in ${count(places, 'place')}` : '', 'is-unmatched'),
  );
  const read = phrases.filter((phrase) => phrase.status !== 'unmatched' && !phrase.offOrder);
  const astray = phrases.filter((phrase) => phrase.offOrder && S.amudim.includes(amudOf(phrase.ref))).length;
  const how = S.plain.generator === 'voice_align.py' ? 'Made by listening to the shiur.' : 'Made by reading the captions on screen.';
  $('sdFacts').textContent = [
    how,
    read.length ? `The first match is at ${clock(read[0].start, false)} and the last at ${clock(read[read.length - 1].start, false)}, in a shiur of ${clock(duration, false)}.` : 'No word was matched.',
    astray ? `${count(astray, 'phrase')} matched out of the order of the daf: ${astray === 1 ? 'it is' : 'they are'} marked with ↕ and worth a check.` : '',
  ].filter(Boolean).join(' ');
}

async function drawHistory() {
  const list = $('sdChanges');
  if (!$('sdHistory').open || list.children.length) return;
  list.replaceChildren(el('li', {}, 'Loading…'));
  const name = S.name;
  try {
    const response = await fetch(`/api/sync-index?history=${encodeURIComponent(name)}`);
    if (!response.ok) throw new Error();
    const { changes } = await response.json();
    if (name !== S.name) return;
    const when = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const what = (message) => (/^Synced by hand/.test(message) ? 'Changed by hand'
      : /^Caption patch/.test(message) ? 'Captions smoothed'
        : /^Placed .* again/.test(message) ? 'Placed again from its saved transcript' : 'Synced');
    list.replaceChildren(...changes.map(({ at, message }) => el('li', { title: message }, `${when.format(new Date(at))}: ${what(message)}`)));
  } catch { list.replaceChildren(el('li', {}, 'This could not be read just now.')); }
}

// --- The whole shiur, as a strip --------------------------------------------------

const across = (seconds) => `${Math.min(100, Math.max(0, (seconds / (S.report.duration || 1)) * 100))}%`;

function drawStrip() {
  const bars = [];
  for (const phrase of S.report.phrases.filter((p) => p.status !== 'unmatched' && !p.offOrder)) {
    const last = bars[bars.length - 1];
    const end = Math.max(phrase.end, phrase.start + 1);
    if (last && last.status === phrase.status && phrase.start - last.end < 2) last.end = Math.max(last.end, end);
    else bars.push({ status: phrase.status, start: phrase.start, end });
  }
  $('sdMarks').replaceChildren(...bars.map((bar) => {
    const node = el('i', { class: `is-${bar.status}` });
    node.style.left = across(bar.start);
    node.style.width = `calc(${across(bar.end - bar.start)} + 1px)`;
    return node;
  }));
  $('sdStrip').setAttribute('aria-valuemax', String(Math.round(S.report.duration)));
}

// --- The words ----------------------------------------------------------------------

const shown = (from, to) => {
  for (let i = from; i <= to; i += 1) if (S.amudim.includes(amudOf(S.report.words[i].ref))) return true;
  return false;
};
const runAt = (i) => S.report.unmatched.find((run) => i >= run.from && i <= run.to);
const picked = (i) => Boolean(S.pick && i >= S.pick.from && i <= S.pick.to);
const gapLabel = (run, between = 'to') => `${clock(run.gap.from, false)} ${between} ${clock(run.gap.to, false)}`;

function wordNodes(from, to) {
  const nodes = [];
  for (let i = from; i <= to; i += 1) {
    nodes.push(el('span', { class: `sd-word${picked(i) ? ' is-picked' : ''}`, 'data-i': String(i) }, S.report.words[i].text), ' ');
  }
  return nodes;
}

function phraseNode(phrase) {
  const run = phrase.status === 'unmatched' ? runAt(phrase.from) : null;
  return el('span', {
    class: `sd-phrase is-${phrase.status}${phrase.offOrder ? ' is-astray' : ''}`,
    'data-from': String(phrase.from),
    title: run ? 'Not matched to any part of the shiur' : `${sourceLabel(phrase.source, S.plain.generator)}${phrase.offOrder ? '. Matched out of the order of the daf' : ''}`,
  }, el('span', { class: 'sd-time', dir: 'ltr' }, run ? `? ${gapLabel(run)}` : `${phrase.offOrder ? '↕ ' : ''}${clock(phrase.start)}`),
  el('span', { class: 'sd-words' }, ...wordNodes(phrase.from, phrase.to)));
}

function drawView() {
  for (const button of $('sdViews').children) button.setAttribute('aria-pressed', String(button.dataset.view === S.view));
  const view = $('sdDafView');
  view.className = `sd-daf is-${S.view}`;
  if (S.view === 'daf') drawDaf(view); else if (S.view === 'unmatched') drawUnmatched(view); else drawMatched(view);
}

function drawDaf(view) {
  const blocks = [];
  let ref = null;
  let amud = null;
  for (const phrase of S.report.phrases) {
    if (!S.amudim.includes(amudOf(phrase.ref))) continue;
    if (amudOf(phrase.ref) !== amud) { amud = amudOf(phrase.ref); blocks.push(el('h3', { dir: 'ltr' }, shortAmud(amud))); }
    if (phrase.ref !== ref) { ref = phrase.ref; blocks.push(el('p', { class: 'sd-paragraph', dir: 'rtl', lang: 'he' })); }
    blocks[blocks.length - 1].append(phraseNode(phrase), ' ');
  }
  view.replaceChildren(...blocks);
}

function drawUnmatched(view) {
  const runs = S.report.unmatched.filter((run) => shown(run.from, run.to));
  if (!runs.length) { view.replaceChildren(el('p', { class: 'sd-empty' }, 'Every word here is matched.')); return; }
  // A long run is cut short, except while its words are being chosen.
  const end = (run) => (pickedPart(run) || choosing(run) ? run.to : Math.min(run.to, run.from + 39));
  view.replaceChildren(joinAllBar(), el('ol', { class: 'sd-runs' }, ...runs.map((run) => el('li', {
    class: `${pickedIn(run) ? 'is-picked' : ''}${pickedPart(run) ? ' is-part' : ''}${choosing(run) ? ' is-choosing' : ''}`, 'data-from': String(run.from),
  },
    el('p', { class: 'sd-run-words', dir: 'rtl', lang: 'he' }, besideRun(run, 'before'), ...wordNodes(run.from, end(run)), end(run) < run.to ? '… ' : null, besideRun(run, 'after')),
    el('p', { class: 'sd-run-gap' }, el('strong', {}, gapLabel(run)), ` ${count(run.count, 'word')} on ${amudOf(S.report.words[run.from].ref).split(' ').pop()}, ${whereabouts(run)}`),
    runActs(run)))));
}

// The gaps of a word or two, all at once: what is left to do by hand is the few
// that landed on the wrong side, and the longer ones.
function joinAllBar() {
  const joins = joinShortRuns(S.report, 2, (ref) => S.amudim.includes(amudOf(ref)));
  if (!joins.length) return '';
  // Two words with a stop between them are joined one to each side.
  const holds = (run, { ref, w0 }) => S.report.words.slice(run.from, run.to + 1).some((word) => word.ref === ref && word.w === w0);
  const gaps = S.report.unmatched.filter((run) => joins.some((join) => holds(run, join))).length;
  return el('div', { class: 'sd-join-all' },
    act(`Join all gaps of 1 or 2 words (${gaps})`, () => joinAll(joins, gaps), { id: 'sdJoinAll' }),
    el('span', {}, 'Each goes with the words before or after it, as Sefaria’s sections and punctuation divide the text.'));
}

function joinAll(joins, gaps) {
  change(mergePlacements(S.draft, joins));
  toast(`Joined ${count(gaps, 'gap')} to the words beside them. “Undo last change” takes them all back. Press Publish when you are done.`);
}

const pickedIn = (run) => Boolean(S.pick && S.pick.from <= run.to && S.pick.to >= run.from);
// The matched words right before or after a run, to see the sentence it is in.
function besideRun(run, side) {
  const { words } = S.report;
  const ref = words[run.from].ref;
  const [from, to] = side === 'before' ? [run.from - 3, run.from - 1] : [run.to + 1, run.to + 3];
  const text = words.slice(Math.max(0, from), to + 1).filter((word) => word.ref === ref && word.status !== 'unmatched').map((word) => word.text).join(' ');
  return text ? el('span', { class: 'sd-beside' }, side === 'before' ? `${text} ` : text) : null;
}

// Only some of the run's words.
const pickedPart = (run) => pickedIn(run) && S.pick.from >= run.from && S.pick.to <= run.to && S.pick.to - S.pick.from < run.to - run.from;

// "Select unmatched words" was pressed on it: a click is on a word, not on the run.
const choosing = (run) => S.choosing === run.from && pickedIn(run);

function chooseWords(run) {
  S.choosing = choosing(run) ? null : run.from;
  pickRange(run.from, run.to);
}

// One run in the list, synced from where it stands.
function runActs(run) {
  const words = pickedPart(run) ? ` (${count(S.report.words.slice(S.pick.from, S.pick.to + 1).filter((word) => !word.mark).length, 'word')})` : '';
  return el('div', { class: 'sd-run-acts' },
    act('Play the gap', () => playSpan(run.gap.from - 2, run.gap.to + 1)),
    act(`They start now${words}`, () => steady(() => startRun(run)), { class: 'button primary small' }),
    run.count > 1 ? act(choosing(run) ? 'Select all of them' : 'Select unmatched words', () => steady(() => chooseWords(run))) : null,
    ...joinActs(...(pickedPart(run) ? [S.pick.from, S.pick.to] : [run.from, run.to])),
    choosing(run) ? el('span', { class: 'sd-run-note', role: 'status' }, S.pick.start !== undefined ? 'Now click the last word you want.'
      : pickedPart(run) ? 'Selected. To choose others, click the first word again.' : 'Click the first word you want, then the last.') : null);
}

// Words left out of a sentence, or not picked up in it, go with the matched words
// beside them. A side with none to go with has no button.
function joinActs(from, to) {
  return ['before', 'after'].filter((side) => joinedPlacement(S.report, from, to, side))
    .map((side) => act(`Join to the words ${side}`, () => steady(() => join(from, to, side)), { title: `Lit together with the matched words right ${side} them` }));
}

function join(from, to, side) {
  const placement = joinedPlacement(S.report, from, to, side);
  if (!placement) return;
  change(mergePlacements(S.draft, [placement]));
  setPick(from, to);
  toast(`Joined ${count(S.report.words.slice(from, to + 1).filter((word) => !word.mark).length, 'word')} to the words ${side} ${from === to ? 'it' : 'them'}, at ${clock(S.report.words[from].start)}. Press Publish when you are done.`);
}

// Joined words, joined to the words on their other side: that join, and the draft
// with it. Null when there are none there.
function otherSide(from, to, hand) {
  if (hand.length !== 1 || !hand[0].join) return null;
  const rest = S.draft.filter((p) => p !== hand[0]);
  const { join } = hand[0];
  const placement = joinedPlacement(syncReport(applyPlacements(S.plain, rest).alignment), from, to, join === 'before' ? 'after' : 'before');
  return placement && { join: placement.join, next: mergePlacements(rest, [placement]) };
}

// On a phone the tools for the words are above the list, and grow and shrink
// with it: the run being read stays where it is on the screen.
function steady(change) {
  const tops = [...$('sdDafView').querySelectorAll('li[data-from]')].map((li) => [li.dataset.from, li.getBoundingClientRect().top])
    .filter(([, top]) => top >= 0 && top < window.innerHeight);
  change();
  for (const [from, top] of tops) {
    const li = $('sdDafView').querySelector(`li[data-from="${from}"]`);
    if (li) { window.scrollBy({ top: li.getBoundingClientRect().top - top, behavior: 'instant' }); return; }
  }
}

function startRun(run) {
  if (!S.media) { toast('The recording is still loading.'); return; }
  const time = S.media.time();
  // The recording is somewhere else: nothing to mark there yet.
  if (time < run.gap.from - 5 || time > run.gap.to + 5) {
    playSpan(run.gap.from - 2, run.gap.to + 1);
    toast('Playing the gap. Press “They start now” when you hear the first word.');
    return;
  }
  if (!pickedPart(run)) S.pick = { from: run.from, to: run.to };
  startNow();
}

function drawMatched(view) {
  const phrases = S.report.phrases.filter((phrase) => phrase.status !== 'unmatched' && S.amudim.includes(amudOf(phrase.ref)));
  if (!phrases.length) { view.replaceChildren(el('p', { class: 'sd-empty' }, 'No word here was matched.')); return; }
  view.replaceChildren(el('div', { class: 'sd-table-wrap' }, el('table', { class: 'sd-table' },
    el('thead', {}, el('tr', {}, ...['Said at', 'Words', 'How it was matched', 'What was read or heard'].map((label) => el('th', { scope: 'col' }, label)))),
    el('tbody', {}, ...phrases.map((phrase) => el('tr', { class: `is-${phrase.status}${picked(phrase.from) ? ' is-picked' : ''}`, 'data-from': String(phrase.from) },
      el('td', { class: 'sd-num' }, `${clock(phrase.start)} to ${clock(phrase.end)}`),
      el('td', { class: 'sd-cell-words', dir: 'rtl', lang: 'he' }, ...wordNodes(phrase.from, phrase.to)),
      el('td', {}, sourceLabel(phrase.source, S.plain.generator), phrase.offOrder ? ' ↕ out of order' : ''),
      el('td', { class: 'sd-heard', dir: 'auto', title: phrase.heard || '' }, phrase.heard ? phrase.heard.slice(0, 60) + (phrase.heard.length > 60 ? '…' : '') : ''),
    ))))));
}

function whereabouts(run) {
  if (run.gap.edge === 'none') return 'nothing else is matched, so it could be anywhere';
  if (run.gap.edge === 'start') return 'before the first matched words';
  if (run.gap.edge === 'end') return 'after the last matched words';
  if (run.gap.tight) return 'probably said together with the words before it';
  return `a gap of ${lasting(run.gap.to - run.gap.from)}`;
}

// --- Picking words -------------------------------------------------------------------

function pickRange(from, to, start = undefined) {
  setPick(from, to, start);
  seekToPick();
}

function setPick(from, to, start = undefined) {
  S.pick = { from, to, start };
  S.marks = {};
  if (S.choosing !== null && !S.report.unmatched.some(choosing)) S.choosing = null;
  for (const node of $('sdDafView').querySelectorAll('.sd-word')) node.classList.toggle('is-picked', picked(Number(node.dataset.i)));
  if (S.view === 'unmatched') drawView();
  for (const node of $('sdDafView').querySelectorAll('tr[data-from]')) node.classList.toggle('is-picked', picked(Number(node.dataset.from)));
  drawEdit();
}

function seekToPick() {
  if (!S.media || !S.pick) return;
  const said = firstTime(S.pick.from, S.pick.to);
  const run = said === null ? runAt(S.pick.from) : null;
  const time = S.media.time();
  // Already in the gap: choosing which of its words to sync does not move it.
  if (run && time >= run.gap.from - 3 && time <= run.gap.to + 3) return;
  S.media.seek(Math.max(0, said !== null ? said - 0.3 : run ? run.gap.from : 0));
}

function clickWord(event) {
  const node = event.target.closest('.sd-word');
  const phraseNodeAt = event.target.closest('[data-from]');
  if (event.target.closest('button') || (!node && !phraseNodeAt)) return;
  const i = Number(node ? node.dataset.i : phraseNodeAt.dataset.from);
  if (S.view === 'unmatched' && choosing(runAt(i))) { if (node) steady(() => chooseWord(i)); return; }
  if (node && event.shiftKey && S.pick) {
    event.preventDefault();
    pickRange(Math.min(S.pick.from, i), Math.max(S.pick.to, i));
    return;
  }
  const phrase = S.report.phrases.find((p) => i >= p.from && i <= p.to);
  const run = phrase.status === 'unmatched' ? runAt(i) : phrase;
  pickRange(run.from, run.to);
  // The tools for them are under the recording: bring both up beside the daf.
  if ($('sdEdit').getBoundingClientRect().top > window.innerHeight - 260) {
    window.scrollBy({ top: document.querySelector('.sd-work').getBoundingClientRect().top - 12, behavior: 'smooth' });
  }
}

const kindOf = (from, to) => {
  const words = S.report.words.slice(from, to + 1).filter((word) => !word.mark);
  return words.length && words.every((word) => word.status !== 'unmatched') ? 'matched' : 'unmatched';
};
const firstTime = (from, to) => S.report.words.slice(from, to + 1).find((word) => word.status !== 'unmatched')?.start ?? null;

// --- The words picked: syncing and moving them ------------------------------------------

const act = (label, onclick, props = {}) => el('button', { type: 'button', class: 'button secondary small', onclick, ...props }, label);

function drawEdit() {
  const box = $('sdEdit');
  const gap = $('sdStripGap');
  gap.hidden = true;
  if (!S.pick) {
    box.replaceChildren(el('h3', {}, 'Pick words on the daf'), el('p', {}, 'Red words are matched to no part of the shiur. Click them to see the gap they most likely belong to, and to sync them. Click matched words to hear them and to move them earlier or later. Hold Shift and click to pick more.'));
    return;
  }
  const { from, to } = S.pick;
  const kind = kindOf(from, to);
  const run = kind === 'unmatched' ? S.report.unmatched.find((r) => r.to >= from && r.from <= to) : null;
  if (run) {
    gap.hidden = false;
    gap.style.left = across(run.gap.from);
    gap.style.width = across(run.gap.to - run.gap.from);
  }
  box.replaceChildren(wordPicker(from, to), ...(kind === 'matched' ? matchedTools(from, to) : unmatchedTools(from, to, run)));
}

// The first click is where the pick starts, the next where it ends.
function chooseWord(i) {
  const start = S.pick.start ?? null;
  if (start === null) pickRange(i, i, i); else pickRange(Math.min(start, i), Math.max(start, i));
}

// The words picked, with a few either side, to narrow or widen the pick.
function wordPicker(from, to) {
  const words = S.report.words;
  const run = runAt(from) || S.report.phrases.find((p) => from >= p.from && from <= p.to);
  const lo = Math.max(0, Math.min(from, run.from) - 2);
  const hi = Math.min(words.length - 1, Math.max(to, Math.min(run.to, from + 59)) + 2);
  const nodes = [];
  for (let i = lo; i <= hi; i += 1) {
    nodes.push(el('button', {
      type: 'button', class: `is-${words[i].status}`, 'aria-pressed': String(picked(i)),
      onclick: () => chooseWord(i),
    }, words[i].text));
  }
  return el('div', { class: 'sd-chosen' }, el('div', { class: 'sd-chosen-words', dir: 'rtl', lang: 'he' }, ...nodes),
    el('p', { class: 'sd-hint' }, S.pick.start !== undefined ? 'Now click the last word.' : 'To take only some of them, click the first word and then the last.'));
}

function unmatchedTools(from, to, run) {
  const words = S.report.words;
  const n = words.slice(from, to + 1).filter((word) => !word.mark).length;
  const { start, end } = S.marks;
  const parts = [];
  const sides = [run.before !== null ? ['after', run.before] : null, run.after !== null ? ['before', run.after] : null].filter(Boolean);
  parts.push(el('p', { class: 'sd-verdict' }, el('strong', {}, `Not matched. Most likely between ${gapLabel(run, 'and')}`), `, ${whereabouts(run)}.`));
  if (sides.length) {
    parts.push(el('p', { class: 'sd-around' }, ...sides.flatMap(([side, i], k) => [`${k ? ' and ' : 'Expected '}${side} `, el('bdi', { lang: 'he' }, `“${side === 'after' ? textOf(Math.max(0, i - 2), i) : textOf(i, Math.min(words.length - 1, i + 2))}”`), ` (${clock(words[i].start)})`]), '.'));
  }
  parts.push(el('div', { class: 'sd-acts' }, act('Play the gap', () => playSpan(run.gap.from - 2, run.gap.to + 1))));
  if (run.strays.length) {
    parts.push(el('p', { class: 'sd-hint' }, 'The sync saw some of these words elsewhere and dropped them as a mistake: ', ...run.strays.slice(0, 6).flatMap((t) => [act(clock(t), () => playSpan(t - 1, t + 6), { class: 'sd-jump' }), ' '])));
  }
  if (run.heard.length) {
    parts.push(el('details', { class: 'sd-loose' }, el('summary', {}, `${count(run.heard.length, 'phrase')} heard in this gap that sounded like Gemara`),
      el('ul', {}, ...run.heard.slice(0, 40).map((h) => el('li', {}, act(clock(h.start), () => playSpan(h.start - 1, h.end + 1), { class: 'sd-jump' }), ' ', el('bdi', {}, h.text))))));
  }

  parts.push(el('div', { class: 'sd-acts' }, act('They start now (S)', startNow, { class: 'button primary small', id: 'sdStart' }), ...joinActs(from, to)));
  const field = (label, key) => el('label', {}, el('span', {}, label), el('input', {
    type: 'text', inputmode: 'decimal', id: `sdMark-${key}`, placeholder: '0:00.0', value: S.marks[key] !== undefined ? clock(S.marks[key]) : '',
    onchange: (event) => {
      const text = event.target.value.trim();
      const time = text ? readClock(text) : undefined;
      if (time === null) toast('Write a time like 15:21.5', true); else S.marks[key] = time;
      drawEdit();
    },
  }));
  const wrong = start !== undefined && end !== undefined && end <= start;
  parts.push(el('div', { class: 'sd-marks' }, el('p', { class: 'sd-hint' }, 'Or write the time they start. The end may stay empty.'),
    el('div', { class: 'sd-mark' }, field('Start', 'start'), field('End', 'end'),
      act(`Sync ${count(n, 'word')} (Enter)`, place, { id: 'sdPlace', disabled: start === undefined || wrong }))));
  if (wrong) parts.push(el('p', { class: 'sd-warn' }, 'The end must come after the start.'));
  else if (start !== undefined && (start < run.gap.from - 1 || start > run.gap.to + 1)) parts.push(el('p', { class: 'sd-warn' }, `That start is outside the likely gap (${gapLabel(run)}). It is allowed, if that is where the words are said.`));
  return parts;
}

const mediaTime = () => {
  if (!S.media) { toast('The recording is still loading.'); return null; }
  return Math.round(S.media.time() * 100) / 100;
};

// The picked words start at this moment: that syncs unmatched ones, and moves
// matched ones there.
function startNow() {
  const time = S.pick ? mediaTime() : null;
  if (time === null) return;
  if (kindOf(S.pick.from, S.pick.to) === 'matched') { nudge(time - firstTime(S.pick.from, S.pick.to)); return; }
  S.marks = { start: time };
  place();
}

// Where words end when only their start is given: read at the pace of the
// published caption syncs (their median), and over when the next words start.
const SECONDS_PER_WORD = 0.5;
function likelyEnd(from, to, start) {
  const words = S.report.words.slice(from, to + 1).filter((word) => !word.mark).length;
  const next = S.report.phrases.filter((p) => p.status !== 'unmatched' && !p.offOrder && p.start > start + 0.3).map((p) => p.start);
  return Math.min(start + Math.max(1, words * SECONDS_PER_WORD), ...next, Math.max(start + 0.3, S.report.duration));
}

function place() {
  const { start } = S.marks;
  if (!S.pick || start === undefined || kindOf(S.pick.from, S.pick.to) === 'matched') return;
  const { from, to } = S.pick;
  const end = S.marks.end ?? likelyEnd(from, to, start);
  if (end <= start) return;
  // Words of the pick that were already matched keep their own times.
  const added = [];
  const spare = [];
  for (let i = from; i <= to; i += 1) if (S.report.words[i].status === 'unmatched') spare.push(i);
  for (let k = 0; k < spare.length; k += 1) {
    const first = spare[k];
    while (spare[k + 1] === spare[k] + 1) k += 1;
    const share = (i) => start + ((end - start) * (i - from)) / (to - from + 1);
    added.push(...placementsFor(S.report.words, first, spare[k], share(first), share(spare[k] + 1)));
  }
  change(mergePlacements(S.draft, added));
  // They stay picked, to be heard and moved, and the recording plays on: the
  // end can still be marked, and the next words may follow at once.
  setPick(from, to);
  S.fresh = spare.length === to - from + 1 ? `${from}-${to}` : null;
  toast(`Synced ${count(S.report.words.slice(from, to + 1).filter((word) => !word.mark).length, 'word')} at ${clock(start)}. Press Publish when you are done.`);
}

// The picked words end at this moment. Nothing needs it: it is for words said
// slower or faster than likelyEnd takes them to be.
function endNow() {
  const time = S.pick ? mediaTime() : null;
  if (time === null) return;
  const { from, to } = S.pick;
  if (kindOf(from, to) !== 'matched') { toast('First press “They start now” at the first word.'); return; }
  const phrases = S.report.phrases.filter((p) => p.to >= from && p.from <= to);
  // Words just synced together, over two paragraphs: the time is shared anew.
  const together = S.fresh === `${from}-${to}`;
  const last = phrases[phrases.length - 1];
  const start = together ? phrases[0].start : last.start;
  if (time <= start) { toast(`The words start at ${clock(start)}. The end must come after that.`, true); return; }
  let ended;
  if (together) ended = placementsFor(S.report.words, from, to, start, time);
  else { ended = movedPlacements(S.report, last.from, last.to, 0); ended[ended.length - 1].end = time; }
  change(mergePlacements(S.draft, ended));
}

const nextRun = () => {
  const runs = S.report.unmatched.filter((run) => shown(run.from, run.to));
  return runs.find((run) => run.from > (S.pick?.to ?? -1)) || runs[0];
};
function goToNext() {
  const next = nextRun();
  if (!next) return;
  pickRange(next.from, next.to);
  reveal(next.from);
}

function matchedTools(from, to) {
  const words = S.report.words;
  const phrases = S.report.phrases.filter((p) => p.to >= from && p.from <= to);
  const first = phrases[0];
  const last = phrases[phrases.length - 1];
  const hand = S.draft.filter((p) => spansOf(words, from, to).some((span) => span.ref === p.ref && span.w0 <= p.w1 && span.w1 >= p.w0));
  const parts = [];
  parts.push(el('p', { class: 'sd-verdict' }, el('strong', {}, `Said at ${clock(first.start)}, until ${clock(Math.max(first.end, last.end))}.`), ` ${sourceLabel(first.source, S.plain.generator)}.`));
  const times = [...new Set(phrases.flatMap((p) => words[p.from].times || []))].filter((t) => Math.abs(t - first.start) > 5);
  if (times.length) parts.push(el('p', { class: 'sd-hint' }, 'Also matched at ', ...times.slice(0, 8).flatMap((t) => [act(clock(t), () => playSpan(t - 1, t + 5), { class: 'sd-jump' }), ' '])));
  parts.push(el('div', { class: 'sd-acts' }, act('Hear it', hear, { class: 'button primary small', id: 'sdHear' }), act('Starts now (S)', startNow),
    act('Ends now (E)', endNow, { id: 'sdEnd' }),
    nextRun() ? act('Next unmatched words (N)', goToNext, { id: 'sdNext' }) : null));
  parts.push(el('div', { class: 'sd-nudge', role: 'group', 'aria-label': 'Move these words, in seconds' },
    el('span', {}, 'Move earlier (−) or later (+), in seconds'), ...NUDGES.map((d) => act(`${d > 0 ? '+' : '−'}${Math.abs(d)}`, () => nudge(d), { 'aria-label': `${Math.abs(d)} ${Math.abs(d) === 1 ? 'second' : 'seconds'} ${d > 0 ? 'later' : 'earlier'}` }))));
  if (phrases.length > 1) parts.push(el('p', { class: 'sd-hint' }, `${phrases.length} phrases picked. They move together.`));
  const warning = outOfPlace(from, to);
  if (warning) parts.push(el('p', { class: 'sd-warn' }, warning));
  if (hand.length) {
    const other = otherSide(from, to, hand);
    const was = hand.find((p) => Number.isFinite(p.was))?.was;
    parts.push(el('div', { class: 'sd-acts' }, act(was !== undefined ? `Put back where the sync had it (${clock(was)})` : hand.every((p) => p.join) ? 'Take the join out' : 'Take this hand sync out', () => putBack(from, to)),
    other ? act(`Join to the words ${other.join} instead`, () => steady(() => { change(other.next); setPick(from, to); }), { id: 'sdOther' }) : null));
  }
  return parts;
}

function outOfPlace(from, to) {
  const { words, phrases } = S.report;
  if (words[from].offOrder) return 'This was matched out of the order of the daf. If the time is wrong, find where the words are said and press “Starts now”.';
  const read = phrases.filter((p) => p.status !== 'unmatched');
  const before = read.filter((p) => p.to < from).pop();
  const after = read.find((p) => p.from > to);
  if (before && !before.offOrder && before.start > words[from].start) return 'This now starts before the words in front of it.';
  if (after && after.offOrder && after.start < words[from].start) return 'This now starts after the words that follow it.';
  return null;
}

function nudge(seconds) {
  if (!S.pick || !seconds || kindOf(S.pick.from, S.pick.to) !== 'matched') return;
  const { from, to } = S.pick;
  change(mergePlacements(S.draft, movedPlacements(S.report, from, to, seconds)));
}

function putBack(from, to) {
  const out = spansOf(S.report.words, from, to).map((span) => ({ ...span, start: 0, end: 1, out: true }));
  change(mergePlacements(S.draft, out).filter((p) => !p.out));
}

const hear = () => {
  const start = S.pick && firstTime(S.pick.from, S.pick.to);
  if (start === null || start === undefined || start === false) return;
  const end = Math.max(...S.report.phrases.filter((p) => p.to >= S.pick.from && p.from <= S.pick.to && p.status !== 'unmatched').map((p) => p.end));
  playSpan(start - 1.5, Math.min(end, start + 30) + 1.5);
};

function reveal(i) {
  $('sdDafView').querySelector(`.sd-word[data-i="${i}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// --- Publishing --------------------------------------------------------------------------

function drawPublish() {
  const n = pending();
  $('sdPublishBar').hidden = !n && !S.undo.length;
  $('sdPending').textContent = n ? `${count(n, 'change')} not published. Viewers do not see ${n === 1 ? 'it' : 'them'} yet.` : 'Nothing waiting to be published.';
  $('sdPublish').disabled = !n;
  $('sdDiscard').disabled = !n;
  $('sdUndo').disabled = !S.undo.length;
  document.body.classList.toggle('sd-has-bar', !$('sdPublishBar').hidden);
}

async function publish() {
  const button = $('sdPublish');
  const { name, draft } = S;
  button.disabled = true;
  button.textContent = 'Publishing…';
  try {
    const { data } = await window.DafSyncAuth.client.auth.getSession();
    const response = await fetch('/api/save-manual-syncs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data?.session?.access_token || ''}` },
      body: JSON.stringify({ name, jobId: S.jobId, base: S.base, placements: draft }),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error || 'The changes could not be published. They are kept here; try again.');
    if (S.name === name) {
      S.saved = draft;
      S.base = answer.savedAt;
      S.undo = [];
      keepDraft();
      toast('Published. Viewers get it within a minute.');
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.textContent = 'Publish';
    drawPublish();
  }
}

// --- The recording ---------------------------------------------------------------------------

let youTube;
function loadYouTube() {
  youTube ||= new Promise((resolve, reject) => {
    if (window.YT?.Player) { resolve(window.YT); return; }
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const script = el('script', { src: 'https://www.youtube.com/iframe_api' });
    script.onerror = () => { youTube = null; script.remove(); reject(new Error('YouTube did not load.')); };
    document.head.append(script);
  });
  return youTube;
}

function stopMedia() {
  S.media?.stop();
  S.media = null;
  $('sdMedia').replaceChildren();
}

const speed = () => Number($('sdSpeed').value);

// One shape for every kind: time, seek, play, pause, playing, speed, stop.
const fileMedia = (node) => ({
  time: () => node.currentTime, seek: (t) => { node.currentTime = t; }, play: () => { node.playbackRate = speed(); node.play().catch(() => {}); },
  pause: () => node.pause(), playing: () => !node.paused, speed: (r) => { node.playbackRate = r; },
  stop: () => { node.pause(); node.removeAttribute('src'); node.load(); },
});

// Where MDY's own server may have this shiur, as the player plays it
// (mdy-files.js): one address for each daf the sync is of.
function mdyFiles() {
  const about = describe(S.name);
  const refs = (S.plain.primaryRefs?.length ? S.plain.primaryRefs : S.plain.coveredRefs || []).map(splitRef).filter(Boolean);
  const connection = navigator.connection || {};
  const quality = MdyFiles.defaultQuality({
    narrowScreen: window.matchMedia('(max-width: 760px)').matches, saveData: connection.saveData, slowConnection: /(^|-)2g$/.test(connection.effectiveType || ''),
  });
  return [...new Set(refs.map(({ tractate, daf }) => MdyFiles.fileUrl(
    { tractate, daf, variant: about.chazarah ? 'chazarah' : 'regular', language: about.hebrew ? 'he' : 'en', maggid: about.maggid.id }, { quality },
  )).filter(Boolean))];
}

// The file, once it is known to be the recording that was synced: same length.
// Anything else (no such file, no answer) is null.
const FILE_WAIT_MS = 12000;
function sameFile(url, seconds) {
  return new Promise((resolve) => {
    const video = el('video', { src: url, controls: true, playsinline: true, preload: 'metadata' });
    const done = (found) => {
      clearTimeout(timer);
      if (!found) { video.removeAttribute('src'); video.load(); }
      resolve(found ? video : null);
    };
    const timer = setTimeout(() => done(false), FILE_WAIT_MS);
    video.addEventListener('loadedmetadata', () => done(MdyFiles.sameRecording(video.duration, seconds)), { once: true });
    video.addEventListener('error', () => done(false), { once: true });
  });
}

async function openMedia() {
  stopMedia();
  const { name, plain } = S;
  const turn = S.loading;
  const url = String(plain.videoUrl || '');
  if (!/youtube\.com|youtu\.be/.test(url)) {
    if (!/^https:\/\//.test(url)) { $('sdMedia').append(el('p', {}, 'This recording has no address to play from.')); return; }
    const audio = el('audio', { src: url, controls: true, preload: 'metadata' });
    $('sdMedia').append(audio);
    audio.addEventListener('error', () => toast('The recording could not be loaded.', true));
    S.media = fileMedia(audio);
    return;
  }
  const host = el('div', {});
  const frame = el('div', { class: 'sd-video' }, host);
  const from = el('p', { class: 'sd-from' }, 'Loading the video…');
  $('sdMedia').append(frame, from);
  for (const file of mdyFiles()) {
    const video = await sameFile(file, plain.duration);
    if (turn !== S.loading) { video?.removeAttribute('src'); return; }
    if (!video) continue;
    frame.replaceChildren(video);
    from.textContent = 'MDY’s own video';
    video.addEventListener('error', () => { if (video.getAttribute('src')) toast('MDY’s video stopped loading. Open the shiur again to go on.', true); });
    S.media = fileMedia(video);
    seekToPick(); // words may have been picked while it loaded
    return;
  }
  from.textContent = 'From YouTube: MDY has no video of the same length as this sync.';
  try {
    const YT = await loadYouTube();
    if (turn !== S.loading || !host.isConnected) return;
    const player = new YT.Player(host, {
      videoId: plain.videoId,
      playerVars: { playsinline: 1, rel: 0 },
      events: {
        onReady: () => {
          if (S.name !== name || !document.contains(player.getIframe?.() || $('sdMedia').firstChild)) return;
          let asked = null; // where it was sent before it had played at all
          const begun = () => ![-1, 5].includes(player.getPlayerState());
          S.media = {
            // It may have been started with YouTube's own button.
            time: () => { if (begun()) asked = null; return asked ?? (player.getCurrentTime() || 0); },
            // A video that has not started has nowhere to seek to, and would play.
            seek: (t) => { if (begun()) player.seekTo(t, true); else { asked = t; player.cueVideoById({ videoId: plain.videoId, startSeconds: t }); } },
            play: () => { player.setPlaybackRate(speed()); player.playVideo(); }, pause: () => player.pauseVideo(),
            playing: () => player.getPlayerState() === 1, speed: (r) => player.setPlaybackRate(r), stop: () => player.destroy(),
          };
          seekToPick();
        },
        onError: () => toast('YouTube would not play this video here.', true),
      },
    });
  } catch (error) { toast(error.message, true); }
}

let stopAt = null;
function playSpan(from, to) {
  if (!S.media) { toast('The recording is still loading.'); return; }
  S.media.seek(Math.max(0, from));
  S.media.play();
  stopAt = to === null ? null : { at: to, since: Date.now() };
}
function playPause() {
  if (!S.media) return;
  stopAt = null;
  if (S.media.playing()) S.media.pause(); else S.media.play();
}

// Ten times a second: the clock, the strip, and the words being said.
function tick() {
  if (!S.report || $('sdBoard').hidden) return;
  const time = S.media ? S.media.time() : 0;
  const playing = Boolean(S.media?.playing());
  // A seek takes a moment to be heard of; until then the old time is no sign.
  if (stopAt && time >= stopAt.at && Date.now() - stopAt.since > 700) { stopAt = null; S.media.pause(); }
  $('sdNow').textContent = clock(time);
  $('sdPlay').textContent = playing ? 'Pause' : 'Play';
  $('sdStripNow').style.left = across(time);
  $('sdStrip').setAttribute('aria-valuenow', String(Math.round(time)));
  $('sdStrip').setAttribute('aria-valuetext', clock(time, false));
  let now = null;
  for (const phrase of S.report.phrases) if (phrase.status !== 'unmatched' && !phrase.offOrder && phrase.start <= time) now = phrase;
  if (now?.from === S.now) return;
  S.now = now?.from ?? null;
  for (const node of $('sdDafView').querySelectorAll('.is-now')) node.classList.remove('is-now');
  const node = now && $('sdDafView').querySelector(`.sd-phrase[data-from="${now.from}"], tr[data-from="${now.from}"]`);
  node?.classList.add('is-now');
  if (node && playing && $('sdFollow').checked) node.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// --- Wiring --------------------------------------------------------------------------------------

function wire() {
  $('sdPick').addEventListener('submit', (event) => event.preventDefault());
  const open = () => { if ($('sdShiur').value) openShiur($('sdShiur').value); };
  $('sdMasechta').addEventListener('change', () => { fillPicker({ tractate: $('sdMasechta').value }); open(); });
  $('sdDaf').addEventListener('change', () => { fillPicker({ tractate: $('sdMasechta').value, daf: $('sdDaf').value }); open(); });
  $('sdShiur').addEventListener('change', open);
  $('sdLink').addEventListener('change', (event) => {
    const text = event.target.value.trim();
    if (!text) return;
    const id = /(?:v=|youtu\.be\/|live\/|shorts\/|embed\/)([\w-]{11})/.exec(text)?.[1] || (/^[\w-]{11}$/.test(text) ? text : null);
    const found = id && S.shiurim.find((shiur) => shiur.name.slice(-11) === id);
    if (!found) { toast(id ? 'That video has no published sync.' : 'That is not a YouTube link.', true); return; }
    const at = splitRef(found.refs[0] || '');
    if (at) fillPicker({ ...at, name: found.name });
    openShiur(found.name);
  });
  $('sdViews').addEventListener('click', (event) => { if (event.target.dataset.view) { S.view = event.target.dataset.view; S.now = null; drawView(); tick(); } });
  $('sdDafView').addEventListener('click', clickWord);
  // Shift and a click is a pick here, not a selection of text.
  $('sdDafView').addEventListener('mousedown', (event) => { if (event.shiftKey) event.preventDefault(); });
  $('sdHistory').addEventListener('toggle', drawHistory);
  $('sdPlay').addEventListener('click', playPause);
  for (const button of document.querySelectorAll('[data-skip]')) button.addEventListener('click', () => S.media?.seek(Math.max(0, S.media.time() + Number(button.dataset.skip))));
  $('sdSpeed').addEventListener('change', () => S.media?.speed(Number($('sdSpeed').value)));
  $('sdStrip').addEventListener('click', (event) => {
    const box = $('sdStrip').getBoundingClientRect();
    stopAt = null;
    S.media?.seek(((event.clientX - box.left) / box.width) * S.report.duration);
  });
  $('sdPublish').addEventListener('click', publish);
  $('sdUndo').addEventListener('click', () => { S.draft = S.undo.pop() || S.draft; keepDraft(); recompute(); });
  $('sdDiscard').addEventListener('click', () => change(S.saved));
  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || $('sdBoard').hidden || document.querySelector('dialog[open]')) return;
    if (event.target.closest?.('input, select, textarea')) return;
    const onButton = Boolean(event.target.closest?.('button, a, summary'));
    const keys = {
      ' ': onButton ? null : playPause,
      s: startNow, S: startNow, e: endNow, E: endNow, n: goToNext, N: goToNext,
      Enter: onButton ? null : place,
      ArrowLeft: () => S.media?.seek(Math.max(0, S.media.time() - 2)), ArrowRight: () => S.media?.seek(S.media.time() + 2),
    };
    if (!keys[event.key]) return;
    event.preventDefault();
    keys[event.key]();
  });
  setInterval(tick, 100);
}

let begun = false;
wire();
$('studioGateSignInButton').addEventListener('click', () => $('signInButton').click());
window.DafSyncAuth.onChange((user, profile) => {
  const admin = Boolean(user && profile?.is_admin);
  document.body.classList.toggle('studio-locked', !admin);
  if (!admin || begun) return;
  begun = true;
  loadIndex().catch((error) => { begun = false; say(error.message); });
});
