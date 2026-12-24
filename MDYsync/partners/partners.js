// The partner dashboard (partners/index.html): a maggid's publisher signs in
// and sees how many people learn their shiurim on DafSync.
//
// Everything shown comes from two database functions: partner_report()
// (supabase/migrations/20261130100000_partner_dashboard.sql) for how much was
// played and of what, and partner_audience() (20261224150000_play_audience.sql)
// for at what hour, on what kind of device and from which country. Both answer
// only an account whose confirmed address an admin has listed for that
// partner, or an admin. This page decides nothing about who may see what: an
// account that is not a partner gets a refusal, and is told so. A database
// that cannot answer the second yet still shows everything from the first.
//
// The numbers are the play counter's (play-counter.js): a play is 30 seconds
// or more of listening, a day is a day in Israel, and nothing says who
// listened.
//
// English is written into the page as it is; i18n.js writes the Hebrew over
// it ("the partner dashboard" in i18n-he.js), so text with a number in it is
// kept to shapes the dictionary knows ("{n} plays").

import { dafYomiOfDay, masechtaDays } from '/shared/daf-yomi.mjs';
import { MASECHTOS } from '/shared/masechtos.mjs';

const $ = (id) => document.getElementById(id);
const HE = document.documentElement.lang === 'he';
const LOCALE = HE ? 'he' : 'en-US';
const DAY_MS = 86400000;
// The longest stretch partner_report() answers.
const MAX_DAYS = 1100;
const REFRESH_MS = 60000;
// More rows than this are shown only when asked for.
const ROWS_SHOWN = 200;

const PARTNERS = {
  mdy: { name: 'Mercaz Daf Yomi', server: 'MDY’s server' },
};

const auth = () => window.DafSyncAuth;
const say = (english) => (window.DafSyncI18n?.t ? window.DafSyncI18n.t(english) : english);

// --- Days ---------------------------------------------------------------------

// A day is a whole number: the days since 1970, as shared/daf-yomi.mjs counts them.
const isoOf = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const dayOf = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const ISRAEL_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
const todayInIsrael = () => dayOf(ISRAEL_DATE.format(new Date()));

const dateFormat = (options) => new Intl.DateTimeFormat(LOCALE, { timeZone: 'UTC', ...options });
const SHORT_DATE = dateFormat({ month: 'short', day: 'numeric' });
const FULL_DATE = dateFormat({ month: 'short', day: 'numeric', year: 'numeric' });
const WEEKDAY_DATE = dateFormat({ weekday: 'short', month: 'short', day: 'numeric' });
const MONTH_DATE = dateFormat({ month: 'short', year: 'numeric' });
const asDate = (day) => new Date(day * DAY_MS);

// --- Numbers ------------------------------------------------------------------

const num = (value) => Math.round(Number(value) || 0).toLocaleString(LOCALE);
function hours(seconds) {
  const value = (Number(seconds) || 0) / 3600;
  return value.toLocaleString(LOCALE, value < 10 ? { minimumFractionDigits: 1, maximumFractionDigits: 1 } : { maximumFractionDigits: 0 });
}
const percent = (share) => `${Math.round(share * 100)}%`;
// How long a play ran: "42 sec", "18 min".
function listen(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  return seconds < 60 ? `${Math.round(seconds)} sec` : `${num(seconds / 60)} min`;
}
const plays = (count) => (Number(count) === 1 ? '1 play' : `${num(count)} plays`);

// --- Hours, devices and countries -----------------------------------------------

// The time zone of whoever is looking: the hours of the day are told in it.
const ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
})();
// What a reader calls it: "Eastern Time", or failing that the zone's city
// ("America/New_York" is "New York").
function zoneName(zone) {
  try {
    const parts = new Intl.DateTimeFormat(LOCALE, { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(new Date());
    const name = parts.find((part) => part.type === 'timeZoneName')?.value;
    if (name) return name;
  } catch { /* an older browser: the city */ }
  return String(zone).split('/').pop().replace(/_/g, ' ');
}
const HOUR_FORMAT = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric' });
// An hour of the day as a clock shows it: "9 PM", or 21:00 in Hebrew.
const hourName = (hour) => (HE ? `${String(hour % 24).padStart(2, '0')}:00` : HOUR_FORMAT.format(new Date(Date.UTC(2026, 0, 1, hour % 24))));

const DEVICES = [
  ['iphone', 'iPhone'], ['ipad', 'iPad'], ['android_phone', 'Android phone'], ['android_tablet', 'Android tablet'],
  ['windows', 'Windows computer'], ['mac', 'Mac'], ['other', 'Other devices'], ['unknown', 'Not recorded'],
];
// More named countries than this are counted with the others.
const COUNTRIES_SHOWN = 8;
const COUNTRY_NAMES = (() => {
  try { return new Intl.DisplayNames([LOCALE], { type: 'region' }); } catch { return null; }
})();
function countryName(code) {
  try { return COUNTRY_NAMES?.of(code) || code; } catch { return code; }
}

// --- A little DOM -------------------------------------------------------------

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value == null) continue;
    if (name === 'class') node.className = value;
    else if (name === 'style') node.style.cssText = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}
const fillWith = (node, ...children) => { node.replaceChildren(...children.flat().filter(Boolean)); return node; };

// A shiur's name ("Arakhin 10") is one text of its own, which i18n.js says in Hebrew.
const shiurName = (row) => `${row.tractate} ${row.daf}`;
const LANGUAGES = { en: 'English', he: 'Hebrew' };
const VARIANTS = { regular: 'Full shiur', chazarah: 'Chazarah' };
const masechtaName = (name) => (HE && window.DafSyncI18n?.masechtaHebrew?.(name)) || name;
const MASECHTA_ORDER = new Map(MASECHTOS.map((m, index) => [m.name, index]));

// --- What is on the page ------------------------------------------------------

const view = {
  userId: undefined,
  partner: null,
  range: '7',
  from: null,
  to: null,
  tab: 'overview',
  report: null,
  // What partner_audience() said for the same days, or null where it could not.
  audience: null,
  hoursAsTable: false,
  request: 0,
  sort: { key: 'plays', down: true },
  allRows: false,
  chartAsTable: false,
};

const GATES = ['pdLoading', 'pdSignedOut', 'pdNoAccess', 'pdFailed', 'pdBoard'];
function show(id) {
  for (const gate of GATES) $(gate).hidden = gate !== id;
}

// The stretch of days a choice stands for: [from, to].
function rangeDays(key) {
  const today = todayInIsrael();
  if (key === 'today') return [today, today];
  if (key === '30') return [today - 29, today];
  if (key === 'masechta') {
    const daf = dafYomiOfDay(today);
    return [daf ? masechtaDays(today, daf.masechtaIndex).first : today - 29, today];
  }
  if (key === 'all') return [today - MAX_DAYS, today];
  if (key === 'custom') {
    const from = $('pdFrom').value ? dayOf($('pdFrom').value) : today - 6;
    const to = $('pdTo').value ? dayOf($('pdTo').value) : today;
    const last = Math.max(from, to);
    return [Math.max(Math.min(from, to), last - MAX_DAYS), last];
  }
  return [today - 6, today];
}

async function load({ quiet = false } = {}) {
  if (!view.partner) return;
  const [from, to] = rangeDays(view.range);
  const request = ++view.request;
  if (!quiet) $('pdBoard').classList.add('is-loading');
  const ask = async (name, params) => {
    try { return await auth().client.rpc(name, params); } catch (error) { return { data: null, error }; }
  };
  const days = { p_partner: view.partner, p_from: isoOf(from), p_to: isoOf(to) };
  const [answer, audience] = await Promise.all([
    ask('partner_report', days),
    ask('partner_audience', ZONE ? { ...days, p_tz: ZONE } : days),
  ]);
  if (request !== view.request) return;
  $('pdBoard').classList.remove('is-loading');
  if (answer.error || !answer.data) {
    // Taken off the list since the page was opened.
    if (answer.error?.code === '42501') { view.partner = null; noAccess(); return; }
    // A quiet refresh that fails leaves the numbers already shown.
    if (!quiet || !view.report) $('pdError').hidden = false;
    return;
  }
  $('pdError').hidden = true;
  view.from = from;
  view.to = to;
  view.report = answer.data;
  view.audience = audience.error || !audience.data ? null : audience.data;
  render();
}

function noAccess() {
  const email = auth().getUser()?.email || '';
  $('pdNoAccessLine').textContent = email ? `You are signed in as ${email}.` : '';
  show('pdNoAccess');
}

// --- Drawing ------------------------------------------------------------------

function render() {
  const report = view.report;
  if (!report) return;
  $('pdTitle').textContent = `${PARTNERS[view.partner].name} on DafSync`;
  renderRangeNote(report);
  renderNow(report);
  renderTiles(report);
  renderChart(report);
  renderHours();
  renderSplits(report);
  renderAudienceNote();
  renderMasechtaChoices(report);
  renderShiurim(report);
  renderLive(report);
  $('pdStatus').textContent = plays(report.totals.plays);
}

// The first day shown: a stretch of "all" begins where the numbers do.
function firstShown(report) {
  const counted = report.first_day ? dayOf(report.first_day) : null;
  if (view.range === 'all') return Math.min(counted ?? view.to, view.to);
  return view.from;
}

function renderRangeNote(report) {
  const from = firstShown(report);
  const stretch = from === view.to
    ? FULL_DATE.format(asDate(from))
    : `${SHORT_DATE.format(asDate(from))} – ${FULL_DATE.format(asDate(view.to))}`;
  const parts = [el('span', { translate: 'no' }, stretch)];
  if (view.range === 'masechta') {
    const daf = dafYomiOfDay(view.to);
    if (daf) parts.push(el('span', { translate: 'no' }, masechtaName(daf.masechta.name)));
  }
  if (!report.first_day) parts.push(el('span', {}, 'Counting has just begun. Plays show here as people listen.'));
  else if (dayOf(report.first_day) > from || view.range === 'all') {
    parts.push(el('span', {}, `Counting began on ${FULL_DATE.format(asDate(dayOf(report.first_day)))}.`));
  }
  fillWith($('pdRangeNote'), parts);
}

function renderNow(report) {
  const listening = Number(report.now?.listening) || 0;
  $('pdNow').hidden = false;
  $('pdNow').classList.toggle('is-on', listening > 0);
  $('pdNowText').textContent = listening === 1 ? '1 listening now' : `${num(listening)} listening now`;
}

// How a number moved against the stretch before: { text, way } or null when
// there is nothing fair to compare with.
function change(report, now, before) {
  if (view.range === 'all' || !report.first_day) return null;
  // The stretch before has to have been counted from its first day.
  if (dayOf(report.first_day) > dayOf(report.previous.from)) return null;
  if (!Number.isFinite(now) || !Number.isFinite(before)) return null;
  if (!before && !now) return null;
  if (!before) return { text: 'None before', way: 'up' };
  const moved = Math.round(((now - before) / before) * 100);
  if (moved === 0) return { text: 'No change', way: 'flat' };
  return { text: `${moved > 0 ? '▲' : '▼'} ${num(Math.abs(moved))}%`, way: moved > 0 ? 'up' : 'down' };
}

function renderTiles(report) {
  const now = report.totals;
  const before = report.previous;
  const length = view.to - view.from + 1;
  const against = length === 1 ? 'against the day before' : `against the ${num(length)} days before`;
  const average = (totals) => (Number(totals.plays) ? totals.seconds / totals.plays : NaN);
  const tiles = [
    { label: 'Plays', value: num(now.plays), delta: change(report, Number(now.plays), Number(before.plays)) },
    { label: 'Watch hours', value: hours(now.seconds), delta: change(report, Number(now.seconds), Number(before.seconds)) },
    {
      label: 'Devices',
      value: now.devices == null ? '—' : num(now.devices),
      delta: now.devices == null || before.devices == null ? null : change(report, Number(now.devices), Number(before.devices)),
      note: now.devices == null ? 'Counted for the last 90 days only' : '',
    },
    { label: 'Average listen', value: listen(average(now)), delta: change(report, average(now), average(before)) },
    {
      label: 'Heard to the end',
      value: Number(now.recorded_plays) ? percent(now.finished / now.recorded_plays) : '—',
      note: 'of the plays of recorded shiurim',
    },
  ];
  fillWith($('pdTiles'), tiles.map((tile) => el('div', { class: 'pd-tile' },
    el('div', { class: 'pd-tile-label' }, tile.label),
    el('div', { class: 'pd-tile-value' }, tile.value),
    tile.delta && el('div', { class: `pd-tile-delta is-${tile.delta.way}` },
      el('span', { class: 'pd-delta-value' }, tile.delta.text), ' ', el('span', {}, against)),
    tile.note && el('div', { class: 'pd-tile-note' }, tile.note),
  )));
}

// The plays of the stretch in columns: a day each, or a week or a month each
// when there are too many days to tell apart.
function columns(report) {
  const from = firstShown(report);
  const length = view.to - from + 1;
  const by = length <= 62 ? 'day' : length <= 430 ? 'week' : 'month';
  const keyOf = (day) => {
    if (by === 'day') return day;
    const date = asDate(day);
    if (by === 'week') return day - date.getUTCDay();
    return dayOf(`${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-01`);
  };
  const nameOf = (key) => {
    if (by === 'day') return { short: SHORT_DATE.format(asDate(key)), long: WEEKDAY_DATE.format(asDate(key)) };
    if (by === 'week') return { short: SHORT_DATE.format(asDate(key)), long: `Week of ${SHORT_DATE.format(asDate(key))}` };
    return { short: MONTH_DATE.format(asDate(key)), long: MONTH_DATE.format(asDate(key)) };
  };
  const counted = new Map((report.days || []).map((entry) => [dayOf(entry.day), entry]));
  const list = [];
  let current = null;
  for (let day = from; day <= view.to; day += 1) {
    const key = keyOf(day);
    if (!current || current.key !== key) {
      current = { key, ...nameOf(key), plays: 0, seconds: 0 };
      list.push(current);
    }
    const entry = counted.get(day);
    if (entry) { current.plays += Number(entry.plays) || 0; current.seconds += Number(entry.seconds) || 0; }
  }
  return { by, list };
}

// The top of the chart: a round number at or above the tallest column, and the
// lines to draw under it.
function scale(tallest) {
  if (tallest <= 4) return { top: 4, lines: [0, 2, 4] };
  // Plays are whole, so the lines are too: 1, 2 or 5 times a power of ten.
  const power = 10 ** Math.floor(Math.log10(tallest));
  const step = [power / 5, power / 2, power, power * 2, power * 5]
    .filter((s) => Number.isInteger(s) && s >= 1)
    .find((s) => tallest / s <= 5);
  const top = Math.ceil(tallest / step) * step;
  const lines = [];
  for (let value = 0; value <= top; value += step) lines.push(value);
  return { top, lines };
}

const CHART_TITLES = { day: 'Plays each day', week: 'Plays each week', month: 'Plays each month' };
const CHART_FIRST_COLUMN = { day: 'Day', week: 'Week', month: 'Month' };

function renderChart(report) {
  const { by, list } = columns(report);
  $('pdChartTitle').textContent = CHART_TITLES[by];
  const chart = $('pdChart');
  const table = $('pdChartTable');
  chart.hidden = view.chartAsTable;
  table.hidden = !view.chartAsTable;
  $('pdChartToggle').setAttribute('aria-pressed', String(view.chartAsTable));
  $('pdChartToggle').textContent = view.chartAsTable ? 'Show as a chart' : 'Show as a table';

  fillWith(table, el('table', { class: 'pd-table' },
    el('thead', {}, el('tr', {},
      el('th', { scope: 'col' }, CHART_FIRST_COLUMN[by]),
      el('th', { scope: 'col', class: 'pd-num' }, 'Plays'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Watch hours'))),
    el('tbody', {}, list.slice().reverse().map((column) => el('tr', {},
      el('th', { scope: 'row', translate: 'no' }, column.long),
      el('td', { class: 'pd-num', translate: 'no' }, num(column.plays)),
      el('td', { class: 'pd-num', translate: 'no' }, hours(column.seconds)))))));

  drawColumns(chart, list);
}

// Columns of plays in a chart's box: `list` is [{ short, long, plays, seconds }],
// a column each, with a name under every one when they fit, else under every few.
function drawColumns(chart, list, { nameWidth = 72 } = {}) {
  const tallest = Math.max(0, ...list.map((column) => column.plays));
  if (!tallest) {
    fillWith(chart, el('p', { class: 'pd-empty' }, 'No plays in these days.'));
    return;
  }
  const { top, lines } = scale(tallest);
  // A name under every column when they fit, else under every few.
  const room = Math.max(2, Math.floor((chart.clientWidth || 640) / nameWidth));
  const every = Math.ceil(list.length / room);
  const tip = el('div', { class: 'pd-tip', hidden: true, role: 'status' });
  const showTip = (button, column) => {
    fillWith(tip,
      el('strong', { translate: 'no' }, column.long),
      el('span', {}, plays(column.plays)),
      el('span', {}, `${hours(column.seconds)} watch hours`));
    tip.hidden = false;
    const plot = button.closest('.pd-plot').getBoundingClientRect();
    const box = button.getBoundingClientRect();
    const middle = box.left + box.width / 2 - plot.left;
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(middle, half), plot.width - half)}px`;
    tip.style.bottom = `${Math.min(plot.height - 8, (column.plays / top) * plot.height + 10)}px`;
  };
  const hideTip = () => { tip.hidden = true; };
  fillWith(chart,
    el('div', { class: 'pd-plot' },
      el('div', { class: 'pd-lines', 'aria-hidden': 'true' }, lines.map((value) =>
        el('div', { class: 'pd-line', style: `bottom:${(value / top) * 100}%` }, el('span', { translate: 'no' }, num(value))))),
      el('div', { class: 'pd-cols' }, list.map((column) => {
        const button = el('button', {
          type: 'button',
          class: 'pd-col',
          'aria-label': `${column.long}: ${plays(column.plays)}`,
          onmouseenter: () => showTip(button, column),
          onmouseleave: hideTip,
          onfocus: () => showTip(button, column),
          onblur: hideTip,
        }, el('span', { class: 'pd-colbar', style: `height:${column.plays ? Math.max((column.plays / top) * 100, 1) : 0}%` }));
        return button;
      })),
      tip),
    el('div', { class: 'pd-names', 'aria-hidden': 'true' }, list.map((column, index) =>
      el('div', { class: 'pd-name', translate: 'no' },
        index % every === 0 && el('span', {}, column.short)))));
}

// The plays of the stretch by the hour of the day they began in, on the clock
// of whoever is looking.
function hourColumns(audience) {
  const counted = new Map((audience.hours || []).map((entry) => [Number(entry.hour), entry]));
  return [...Array(24).keys()].map((hour) => ({
    short: hourName(hour),
    long: `${hourName(hour)} – ${hourName(hour + 1)}`,
    plays: Number(counted.get(hour)?.plays) || 0,
    seconds: Number(counted.get(hour)?.seconds) || 0,
  }));
}

function renderHours() {
  const audience = view.audience;
  $('pdHoursCard').hidden = !audience;
  if (!audience) return;
  const list = hourColumns(audience);
  const chart = $('pdHours');
  const table = $('pdHoursTable');
  chart.hidden = view.hoursAsTable;
  table.hidden = !view.hoursAsTable;
  $('pdHoursToggle').setAttribute('aria-pressed', String(view.hoursAsTable));
  $('pdHoursToggle').textContent = view.hoursAsTable ? 'Show as a chart' : 'Show as a table';
  // The zone the database answered in: Israel's, if it did not know this one.
  fillWith($('pdHoursNote'), ZONE && audience.tz === ZONE
    ? [el('span', {}, 'Hours are in your own time zone:'), ' ', el('span', { translate: 'no' }, zoneName(ZONE))]
    : el('span', {}, 'Hours are in Israel time.'));
  fillWith(table, el('table', { class: 'pd-table' },
    el('thead', {}, el('tr', {},
      el('th', { scope: 'col' }, 'Hour'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Plays'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Watch hours'))),
    el('tbody', {}, list.map((column) => el('tr', {},
      el('th', { scope: 'row', translate: 'no' }, column.long),
      el('td', { class: 'pd-num', translate: 'no' }, num(column.plays)),
      el('td', { class: 'pd-num', translate: 'no' }, hours(column.seconds)))))));
  drawColumns(chart, list, { nameWidth: 56 });
}

function renderSplits(report) {
  const partner = PARTNERS[view.partner];
  const groups = [
    { title: 'Live and recorded', key: 'kind', rows: [['recorded', 'Recorded shiur'], ['live', 'Livestream, on the air'], ['live_replay', 'Livestream, played afterwards']] },
    { title: 'Language', key: 'language', rows: [['en', 'English'], ['he', 'Hebrew']] },
    { title: 'Shiur', key: 'variant', rows: [['regular', 'Full shiur'], ['chazarah', 'Chazarah']] },
    { title: 'Played from', key: 'source', rows: [['mdy', partner.server], ['lakewood', 'Lakewood’s server', true], ['youtube', 'YouTube']] },
    { title: 'Watched or heard', key: 'audio', rows: [['video', 'Video'], ['audio', 'Audio only']] },
  ];
  const cards = groups.map((group) => {
    const counted = report.splits?.[group.key] || {};
    const rows = group.rows
      .map(([key, label, onlyIfAny]) => ({ label, plays: Number(counted[key]?.plays) || 0, onlyIfAny }))
      .filter((row) => row.plays || !row.onlyIfAny);
    return splitCard(group.title, rows);
  });
  fillWith($('pdSplits'), cards, view.audience && audienceCards(view.audience));
}

// A card of rows, each with its plays, its share of the card's plays and a bar.
// A row with `plain` set is a name that is already in the reader's language.
function splitCard(title, rows, { key = null } = {}) {
  const total = rows.reduce((sum, row) => sum + row.plays, 0);
  return el('section', { class: 'pd-card pd-split', 'data-split': key },
    el('h2', {}, title),
    rows.length
      ? el('div', { class: 'pd-split-rows' }, rows.map((row) => {
        const share = total ? row.plays / total : 0;
        return el('div', { class: 'pd-split-row' },
          el('div', { class: 'pd-split-label', translate: row.plain ? 'no' : null }, row.label),
          el('div', { class: 'pd-split-figures', translate: 'no' }, el('strong', {}, num(row.plays)), ' ', el('span', {}, percent(share))),
          el('div', { class: 'pd-meter', 'aria-hidden': 'true' }, el('span', { style: `width:${share * 100}%` })));
      }))
      : el('p', { class: 'pd-empty' }, 'No plays in these days.'));
}

// On what and from where: the kinds of device that played, the most first, and
// the countries the database names, with the small ones it does not together.
function audienceCards(audience) {
  const devices = DEVICES
    .map(([key, label]) => ({ key, label, plays: Number(audience.devices?.[key]?.plays) || 0 }))
    .filter((row) => row.plays)
    .sort((a, b) => (a.key === 'unknown') - (b.key === 'unknown') || b.plays - a.plays);

  const counted = (audience.countries || []).map((row) => ({ code: row.country, plays: Number(row.plays) || 0 })).filter((row) => row.plays);
  const named = counted.filter((row) => /^[A-Z]{2}$/.test(row.code)).sort((a, b) => b.plays - a.plays);
  const others = counted.filter((row) => row.code === 'other').reduce((sum, row) => sum + row.plays, 0)
    + named.slice(COUNTRIES_SHOWN).reduce((sum, row) => sum + row.plays, 0);
  const unknown = counted.filter((row) => row.code === 'unknown').reduce((sum, row) => sum + row.plays, 0);
  const countries = [
    ...named.slice(0, COUNTRIES_SHOWN).map((row) => ({ label: countryName(row.code), plays: row.plays, plain: true })),
    ...(others ? [{ label: 'Other countries', plays: others }] : []),
    ...(unknown ? [{ label: 'Not recorded', plays: unknown }] : []),
  ];
  return [splitCard('Device', devices, { key: 'device' }), splitCard('Country', countries, { key: 'country' })];
}

// What the device and country cards leave unsaid.
function renderAudienceNote() {
  const audience = view.audience;
  $('pdAudienceNote').hidden = !audience;
  if (!audience) return;
  $('pdAudienceSince').textContent = audience.since
    ? `The kind of device and the country are counted from ${FULL_DATE.format(asDate(dayOf(audience.since)))}; earlier plays show as not recorded.`
    : 'The kind of device and the country are counted from now on; earlier plays show as not recorded.';
}

// --- Shiurim ------------------------------------------------------------------

function renderMasechtaChoices(report) {
  const select = $('pdMasechta');
  const chosen = select.value;
  const names = [...new Set((report.shiurim || []).map((row) => row.tractate))]
    .sort((a, b) => (MASECHTA_ORDER.get(a) ?? 99) - (MASECHTA_ORDER.get(b) ?? 99));
  fillWith(select, el('option', { value: '' }, 'All'), names.map((name) => el('option', { value: name, translate: 'no' }, masechtaName(name))));
  select.value = names.includes(chosen) ? chosen : '';
}

const SHIUR_COLUMNS = [
  { key: 'name', label: 'Shiur', of: (row) => (MASECHTA_ORDER.get(row.tractate) ?? 99) * 1000 + Number(row.daf) },
  { key: 'language', label: 'Language', of: (row) => row.language },
  { key: 'variant', label: 'Kind', of: (row) => row.variant },
  { key: 'plays', label: 'Plays', number: true, of: (row) => Number(row.plays) },
  { key: 'hours', label: 'Watch hours', number: true, of: (row) => Number(row.seconds) },
  { key: 'average', label: 'Average listen', number: true, of: (row) => (Number(row.plays) ? row.seconds / row.plays : 0) },
  { key: 'finished', label: 'Heard to the end', number: true, of: (row) => (Number(row.recorded_plays) ? row.finished / row.recorded_plays : -1) },
];

// The shiurim the filters leave, in the order the table is sorted.
function shiurRows(report) {
  const masechta = $('pdMasechta').value;
  const language = $('pdLanguage').value;
  const variant = $('pdVariant').value;
  const column = SHIUR_COLUMNS.find((c) => c.key === view.sort.key) || SHIUR_COLUMNS[3];
  const rows = (report.shiurim || []).filter((row) =>
    (!masechta || row.tractate === masechta) && (!language || row.language === language) && (!variant || row.variant === variant));
  const name = SHIUR_COLUMNS[0].of;
  return rows.sort((a, b) => {
    const [x, y] = [column.of(a), column.of(b)];
    const order = x < y ? -1 : x > y ? 1 : 0;
    return (view.sort.down ? -order : order) || name(a) - name(b);
  });
}

function renderShiurim(report) {
  const rows = shiurRows(report);
  $('pdShiurimCount').textContent = rows.length === 1 ? '1 shiur' : `${num(rows.length)} shiurim`;
  $('pdCsv').disabled = !rows.length;
  if (!rows.length) {
    fillWith($('pdShiurimTable'), el('p', { class: 'pd-empty' }, 'No plays in these days.'));
    return;
  }
  const shown = view.allRows ? rows : rows.slice(0, ROWS_SHOWN);
  fillWith($('pdShiurimTable'),
    el('table', { class: 'pd-table' },
      el('thead', {}, el('tr', {}, SHIUR_COLUMNS.map((column) => {
        const sorted = view.sort.key === column.key;
        return el('th', { scope: 'col', class: column.number ? 'pd-num' : '', 'aria-sort': sorted ? (view.sort.down ? 'descending' : 'ascending') : false },
          el('button', {
            type: 'button',
            class: 'pd-sort',
            'data-sort': column.key,
            onclick: () => {
              view.sort = { key: column.key, down: sorted ? !view.sort.down : Boolean(column.number) };
              renderShiurim(view.report);
            },
          }, el('span', {}, column.label), sorted && el('span', { class: 'pd-sort-way', 'aria-hidden': 'true' }, view.sort.down ? '▼' : '▲')));
      }))),
      el('tbody', {}, shown.map((row) => el('tr', {},
        el('th', { scope: 'row' }, shiurName(row)),
        el('td', {}, LANGUAGES[row.language] || row.language),
        el('td', {}, VARIANTS[row.variant] || row.variant),
        el('td', { class: 'pd-num', translate: 'no' }, num(row.plays)),
        el('td', { class: 'pd-num', translate: 'no' }, hours(row.seconds)),
        el('td', { class: 'pd-num' }, listen(row.seconds / row.plays)),
        el('td', { class: 'pd-num', translate: 'no' }, Number(row.recorded_plays) ? percent(row.finished / row.recorded_plays) : '—'))))),
    rows.length > shown.length && el('button', {
      type: 'button',
      class: 'button secondary small pd-more',
      onclick: () => { view.allRows = true; renderShiurim(view.report); },
    }, `Show all ${num(rows.length)}`));
}

// The table as a file Excel opens: the rows the filters leave, in the order shown.
function csvOf(report) {
  const cell = (value) => {
    const text = String(value ?? '');
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [['Masechta', 'Daf', 'Language', 'Kind', 'Plays', 'Watch hours', 'Average minutes', 'Heard to the end (%)'].map(say)];
  for (const row of shiurRows(report)) {
    lines.push([
      masechtaName(row.tractate),
      row.daf,
      say(LANGUAGES[row.language] || row.language),
      say(VARIANTS[row.variant] || row.variant),
      Number(row.plays),
      (row.seconds / 3600).toFixed(2),
      Number(row.plays) ? (row.seconds / row.plays / 60).toFixed(1) : '',
      Number(row.recorded_plays) ? Math.round((row.finished / row.recorded_plays) * 100) : '',
    ]);
  }
  // The mark at the start is what tells Excel the Hebrew is Hebrew.
  return `﻿${lines.map((line) => line.map(cell).join(',')).join('\r\n')}\r\n`;
}

function downloadCsv() {
  if (!view.report) return;
  const from = isoOf(firstShown(view.report));
  const link = el('a', {
    href: URL.createObjectURL(new Blob([csvOf(view.report)], { type: 'text/csv;charset=utf-8' })),
    download: `dafsync-${view.partner}-shiurim-${from}-to-${isoOf(view.to)}.csv`,
  });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

// --- Live ---------------------------------------------------------------------

function renderLive(report) {
  const onAir = report.now?.live || [];
  fillWith($('pdOnAir'), onAir.map((stream) => el('div', { class: 'pd-onair' },
    el('span', { class: 'pd-dot', 'aria-hidden': 'true' }),
    el('strong', {}, 'On the air now'),
    el('span', {}, shiurName(stream)),
    el('span', {}, LANGUAGES[stream.language] || stream.language),
    el('span', {}, Number(stream.watching) === 1 ? '1 watching' : `${num(stream.watching)} watching`))));

  const rows = report.live || [];
  if (!rows.length) {
    fillWith($('pdLiveTable'), el('p', { class: 'pd-empty' }, 'No livestreams were played in these days.'));
    return;
  }
  fillWith($('pdLiveTable'), el('table', { class: 'pd-table' },
    el('thead', {}, el('tr', {},
      el('th', { scope: 'col' }, 'Date'),
      el('th', { scope: 'col' }, 'Shiur'),
      el('th', { scope: 'col' }, 'Language'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Plays'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Most at once'),
      el('th', { scope: 'col', class: 'pd-num' }, 'Average watched'))),
    el('tbody', {}, rows.map((row) => el('tr', {},
      el('th', { scope: 'row', translate: 'no' }, FULL_DATE.format(asDate(dayOf(row.day)))),
      el('td', {}, shiurName(row)),
      el('td', {}, LANGUAGES[row.language] || row.language),
      el('td', { class: 'pd-num', translate: 'no' }, num(row.plays)),
      el('td', { class: 'pd-num', translate: 'no' }, num(row.peak_viewers)),
      el('td', { class: 'pd-num' }, listen(row.seconds / row.plays)))))));
}

// --- Choosing -----------------------------------------------------------------

function chooseRange(key) {
  view.range = key;
  view.allRows = false;
  for (const button of document.querySelectorAll('#pdRanges [data-range]')) {
    button.setAttribute('aria-pressed', String(button.dataset.range === key));
  }
  $('pdCustom').hidden = key !== 'custom';
  if (key === 'custom' && !$('pdFrom').value) {
    // Begin from the stretch that was showing.
    const today = todayInIsrael();
    $('pdFrom').value = isoOf(view.from ?? today - 6);
    $('pdTo').value = isoOf(view.to ?? today);
    $('pdFrom').max = isoOf(today);
    $('pdTo').max = isoOf(today);
  }
  load();
}

function chooseTab(tab) {
  view.tab = tab;
  for (const button of document.querySelectorAll('.pd-tabs [data-tab]')) {
    const on = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    $(button.getAttribute('aria-controls')).hidden = !on;
  }
}

// Whose dashboard this account opens: an admin sees a partner's as the partner does.
async function partnerOf(profile) {
  if (profile?.is_admin) return 'mdy';
  const { data, error } = await auth().client.rpc('my_partner');
  if (error) throw error;
  return PARTNERS[data] ? data : null;
}

async function onAccount(user, profile) {
  const id = user?.id || null;
  // The same account again (its session was renewed): nothing to do.
  if (id === view.userId && (id === null || view.partner)) return;
  view.userId = id;
  view.partner = null;
  view.report = null;
  if (!user) { show('pdSignedOut'); return; }
  show('pdLoading');
  try {
    const partner = await partnerOf(profile);
    if (view.userId !== id) return;
    if (!partner) { noAccess(); return; }
    view.partner = partner;
    $('pdTitle').textContent = `${PARTNERS[partner].name} on DafSync`;
    show('pdBoard');
    load();
  } catch (error) {
    if (view.userId !== id) return;
    console.warn('The partner dashboard could not be opened', error);
    view.userId = undefined;
    show('pdFailed');
  }
}

function init() {
  $('pdSignIn').addEventListener('click', () => $('signInButton').click());
  $('pdReload').addEventListener('click', () => onAccount(auth().getUser(), auth().getProfile()));
  $('pdRetry').addEventListener('click', () => load());
  for (const button of document.querySelectorAll('#pdRanges [data-range]')) {
    button.addEventListener('click', () => chooseRange(button.dataset.range));
  }
  for (const input of [$('pdFrom'), $('pdTo')]) input.addEventListener('change', () => { if (view.range === 'custom') load(); });
  for (const button of document.querySelectorAll('.pd-tabs [data-tab]')) {
    button.addEventListener('click', () => chooseTab(button.dataset.tab));
  }
  for (const select of [$('pdMasechta'), $('pdLanguage'), $('pdVariant')]) {
    select.addEventListener('change', () => { view.allRows = false; if (view.report) renderShiurim(view.report); });
  }
  $('pdCsv').addEventListener('click', downloadCsv);
  $('pdChartToggle').addEventListener('click', () => { view.chartAsTable = !view.chartAsTable; if (view.report) renderChart(view.report); });
  $('pdHoursToggle').addEventListener('click', () => { view.hoursAsTable = !view.hoursAsTable; if (view.report) renderHours(); });

  // The names under the chart's columns are as many as its width has room for.
  let width = 0;
  new ResizeObserver(() => {
    const now = $('pdChart').clientWidth;
    if (now && now !== width && view.report) { width = now; renderChart(view.report); renderHours(); }
  }).observe($('pdChart'));

  auth().onChange(onAccount);
  // Kept up to date while the page is open and looked at, when it shows today.
  setInterval(() => {
    if (document.hidden || !view.partner || !view.report || view.to !== todayInIsrael()) return;
    load({ quiet: true });
  }, REFRESH_MS);
}

init();
// For the tests.
window.dafPartners = { view, csvOf: () => (view.report ? csvOf(view.report) : '') };
