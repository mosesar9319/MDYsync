// Shared Playwright setup for the DafSync regression suite.
//
// Every test goes through preparePage() before navigating. It does three
// things, all of which exist so a test run can never touch production:
//   1. Serves tests/fixtures/supabase-stub.js in place of the vendored
//      supabase-js, so no request ever reaches the real Supabase project.
//   2. Seeds the in-page fixture database and session before any page script
//      runs (addInitScript runs before <script> tags execute).
//   3. Fulfils the site's own /api/* Netlify Function routes locally, since
//      the static test server does not run functions and an unstubbed call
//      would otherwise hit the live deployment.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildDatabase, sessionFor } from '../fixtures/dataset.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STUB_SOURCE = readFileSync(join(HERE, '..', 'fixtures', 'supabase-stub.js'), 'utf8');

// Minimal, deterministic stand-ins for the Netlify Functions the reading pages
// call on load. Real function behaviour is out of scope for a client-side
// regression suite; what matters is that the page gets a well-formed answer
// instead of a network error that would mask a real UI defect.
const API_RESPONSES = {
  '/api/list-synced-dapim': { Chullin: { 89: ['a', 'b'] } },
  '/api/get-catalog': { videos: [] },
  // fetchSefariaParagraphs() builds each paragraph's ref as
  // `${data.sectionRef}.${index + 1}` -- a DOT, which is why segment_ref values
  // in this project look like "Chullin 89a.1" and not "Chullin 89a:1".
  // sectionRef must therefore be present or every word-range lookup misses.
  '/api/sefaria': {
    ref: 'Chullin 89a',
    sectionRef: 'Chullin 89a',
    heRef: 'חולין פט א',
    he: [
      'תנו רבנן ארבעה ראשי שנים הם באחד בניסן ראש השנה למלכים ולרגלים ובאחד באלול',
      'ראש השנה למעשר בהמה רבי אלעזר ורבי שמעון אומרים באחד בתשרי',
    ],
    text: [
      'The Sages taught: There are four new years.',
      'The new year for animal tithe; Rabbi Elazar and Rabbi Shimon say: On the first of Tishrei.',
    ],
  },
  // The Today's Daf lookup (app.js's fetchTodaysDafRef, index.html's
  // loadTodaysDaf) goes through this dedicated proxy function rather than
  // calling www.sefaria.org directly -- audit finding F-4, closed by
  // netlify/functions/sefaria-calendars.mjs. Stubbed here so the suite stays
  // deterministic and offline.
  // The Cloud Chabura thread reader fetches this daf's word boxes to run the
  // anchor-drift heuristic (notes-format.js anchorMayHaveShifted). The fixture
  // note NOTE_IDS.singleWordRange claims words 3..6 of Chullin 89a.1, and this
  // map supplies exactly four boxes for that span -- so the default answer is
  // "no drift". A spec that wants the warning removes a box.
  '/api/get-results-file': {
    wordBoxes: [
      { ref: 'Chullin 89a.1', wordIndex: 3, x: 0.8, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 4, x: 0.7, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 5, x: 0.6, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 6, x: 0.5, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 8, x: 0.4, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 9, x: 0.3, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 10, x: 0.2, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.1', wordIndex: 11, x: 0.1, y: 0.1, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.2', wordIndex: 0, x: 0.8, y: 0.2, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.2', wordIndex: 1, x: 0.7, y: 0.2, w: 0.05, h: 0.02 },
      { ref: 'Chullin 89a.2', wordIndex: 2, x: 0.6, y: 0.2, w: 0.05, h: 0.02 },
    ],
  },
  '/api/sefaria-calendars': {
    calendar_items: [
      { category: 'Talmud', title: { en: 'Daf Yomi' }, displayValue: { en: 'Chullin 89' } },
    ],
  },
};

export async function preparePage(page, options = {}) {
  const db = options.db || buildDatabase();
  const session = options.session !== undefined ? options.session : sessionFor(options.user || null);
  // The player opens a shiur in Split (app.js builtInViewerMode). The suite
  // was written against the regular player as the opening layout, so that
  // stays its starting point unless a spec asks for the site's own default
  // (builtInViewerMode: null).
  const control = { ...(options.control || {}) };
  if (options.builtInViewerMode !== null && control.builtInViewerMode === undefined) {
    control.builtInViewerMode = options.builtInViewerMode || 'standard';
  }
  // A plain visit to the Interactive Daf page opens on the masechta's cover
  // (daf-book.js). The suite reaches that page plainly to test the page itself,
  // so the cover stays off unless a spec asks for it (bookCover: true).
  if (control.bookCover === undefined) control.bookCover = Boolean(options.bookCover);

  await page.route('**/vendor/supabase-js.min.js', (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: STUB_SOURCE })
  );

  // Google Fonts (and any other third-party asset) must not be reached from a
  // test run: it makes the suite non-deterministic, slow, and noisy in the
  // console-error assertions. Fulfilled empty rather than aborted so the page
  // sees a successful-but-empty stylesheet and falls back to its own font stack.
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' })
  );

  // Google Analytics (gtag.js) is on every page. Tests never send hits, and a
  // blocked or empty answer must not show up as a console error.
  await page.route(/^https:\/\/([^/]+\.)?(googletagmanager|google-analytics|analytics\.google)\.com\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: '' })
  );

  // MDY's file server (mdy-files.js) is never reached from a test either. A
  // spec about playing from it routes cdn.mdydaf.com itself (a later route wins).
  await page.route(/^https:\/\/cdn\.mdydaf\.com\//, (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' })
  );

  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = API_RESPONSES[path];
    if (body === undefined) {
      // 404 rather than a hang, and loud enough to notice in a trace if a new
      // API call appears that this harness has not been taught about.
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"unstubbed api route"}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.addInitScript(
    ({ dbJson, sessionJson, controlJson, menuHints, videoSource }) => {
      window.__DAFSYNC_TEST_DB__ = JSON.parse(dbJson);
      window.__DAFSYNC_TEST_SESSION__ = JSON.parse(sessionJson);
      window.__DAFSYNC_TEST_CONTROL__ = JSON.parse(controlJson);
      window.__DAFSYNC_TEST_CALLS__ = [];
      window.__DAFSYNC_TEST_QUERIES__ = [];
      // The one-time hints (the daf menu's in daf-context-menu.js, the phone
      // Split divider's in app.js) would otherwise pop up in every test;
      // specs about them opt back in.
      if (!menuHints) {
        try {
          window.localStorage.setItem('dafsync.dafMenu.found', '1');
          window.localStorage.setItem('dafsync.split.tipShown', '1');
          window.localStorage.setItem('dafsync.split.cueBounces', '2');
        } catch { /* storage blocked */ }
      }
      // Where an MDY shiur plays from. The site's default is MDY's own server;
      // the suite was written against the YouTube player and its stand-ins,
      // so specs play from YouTube unless they ask (videoSource: 'mdy', or
      // null for no choice made, which is the site's default).
      if (videoSource) {
        try { window.localStorage.setItem('dafsync-video-source', videoSource); } catch { /* storage blocked */ }
      }
    },
    {
      dbJson: JSON.stringify(db),
      sessionJson: JSON.stringify(session),
      controlJson: JSON.stringify(control),
      menuHints: Boolean(options.menuHints),
      videoSource: options.videoSource === undefined ? 'youtube' : options.videoSource,
    }
  );

  return { db, session, control };
}

// Fails a test on any uncaught page error. Called by specs that assert a page
// loads cleanly; kept opt-in so a spec deliberately exercising a failure path
// can choose not to use it.
export function failOnPageError(page, errors = []) {
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push('console.error: ' + message.text());
  });
  return errors;
}

export async function readTestCalls(page) {
  return page.evaluate(() => window.__DAFSYNC_TEST_CALLS__ || []);
}

// Every read the page issued, as table names in order. Used by the scale specs
// to measure query counts: the supabase stub is in-page, so counting HTTP
// requests measures nothing at all.
export async function readTestQueries(page) {
  return page.evaluate(() => window.__DAFSYNC_TEST_QUERIES__ || []);
}

export async function resetTestQueries(page) {
  await page.evaluate(() => { window.__DAFSYNC_TEST_QUERIES__ = []; });
}

// For a test that opens the Interactive Daf page with a ?ref= but isn't about the
// printed page: the page renders the daf (it asks for the PDF and loads pdf.js),
// so give it quiet answers -- a one-line PDF, and a pdf.js that never finishes --
// rather than a 404 and a blocked CDN, which both log console errors.
export async function stubPrintedPage(page) {
  await page.route('**/api/daf-page?*', (route) => route.fulfill({ status: 200, contentType: 'application/pdf', body: '%PDF-fake' }));
  await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@[^/]+\/build\/pdf\.min\.mjs$/, (route) => route.fulfill({
    status: 200,
    contentType: 'text/javascript',
    body: 'export const GlobalWorkerOptions = {}; export function getDocument() { return { promise: new Promise(() => {}) }; }',
  }));
}
