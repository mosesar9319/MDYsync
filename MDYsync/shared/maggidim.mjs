// The maggidei shiur whose YouTube channels this site follows.
//
// Mercaz Daf Yomi (R' Eli Stefansky) was the only one for a long time, so its
// videos live under the plain refKey scheme (video-links/Bekhorot-2b.json,
// Hebrew-/Chazarah-Daf- prefixes for the other recordings of the same daf).
// Every other maggid's videos sit in the same scheme behind their own
// `keyPrefix` ("Bornstein-Bekhorot-2b"), so a daf can have a recording from
// each side by side and everything keyed by refKey (video links, published
// alignments, sync jobs) keeps working without a second code path.
//
// The marker a ref carries in the player ("Bekhorot 2b (Bornstein)") is
// `marker`; app.js's parseDafRef reads it back, and refKey() composes
// `keyPrefix` after any Voice- prefix. Hand-mirrored in app.js (MAGGIDIM)
// because the player has no module system -- tests/functions/maggidim.test.mjs
// checks the two agree.
//
// A maggid whose `follow` is false is still a maggid -- the page lists them, the
// player plays the videos that were imported by hand, the keys work -- but nothing
// is pulled in from their channel automatically.
//
// Deliberately dependency-free: imported by the Netlify functions, the channel
// backfill tool and the tests alike.

export const MAGGIDIM = [
  {
    id: 'stefansky',
    name: "R' Eli Stefansky",
    nameHe: 'הרב אלי סטפנסקי',
    channelName: 'Mercaz Daf Yomi',
    channelNameHe: 'מרכז דף יומי',
    channelId: 'UCKwQa5DB_VR98ac_r-Wyl-g', // @MercazDafYomi
    handle: '@MercazDafYomi',
    // His picture and a few words about him, for his page and the Maggidei
    // Shiur list (index.html keeps its own copy, as it does the names).
    portrait: '/assets/maggidim/stefansky-portrait.jpg',
    // Where he gives the shiur: the day a shiur was posted is that day there.
    timeZone: 'Asia/Jerusalem',
    about: 'Rabbi Eli Stefansky founded Mercaz Daf Yomi (MDY) in Ramat Beit Shemesh, where he gives the daily Daf Yomi shiur in a beis medrash built for it. His shiur is known for its energy, warmth and humor, and learners around the world follow it live and on recording. Besides the full shiur in English he gives it in Hebrew, and a short chazarah each day, “Nothing but the Daf.”',
    aboutHe: 'הרב אלי סטפנסקי הקים את מרכז דף יומי (MDY) ברמת בית שמש, ושם הוא מוסר את שיעור הדף היומי בבית מדרש שנבנה לשם כך. השיעור ידוע בחיות, בחום ובהומור שלו, ולומדים בכל העולם שומעים אותו בשידור חי ובהקלטה. מלבד השיעור המלא באנגלית הוא מוסר אותו גם בעברית, וחזרה קצרה בכל יום, „רק הדף”.',
    keyPrefix: '',
    marker: '',
    follow: true,
  },
  {
    id: 'bornstein',
    name: "R' Sruly Bornstein",
    nameHe: 'הרב שרולי בורנשטיין',
    channelName: 'Lakewood Daf Yomi',
    channelNameHe: 'דף יומי לייקווד',
    channelId: 'UCyk5Q9nuhwqJC_-zrP2Ojcg', // @lakewooddafyomi
    handle: '@lakewooddafyomi',
    portrait: '/assets/maggidim/bornstein-portrait.jpg',
    timeZone: 'America/New_York',
    about: 'Rabbi Sruly Bornstein gives the Lakewood Daf Yomi shiur in Lakewood, New Jersey. His lively shiur brings lomdus, halacha and hashkafa into the daf, and it is one of the most listened-to Daf Yomi shiurim online, heard on the Lakewood Daf Yomi app, TorahAnytime, AllDaf and more.',
    aboutHe: 'הרב שרולי בורנשטיין מוסר את שיעור הדף היומי של דף יומי לייקווד, בלייקווד שבניו ג׳רזי. בשיעור מלא החיות שלו הוא משלב לומדות, הלכה והשקפה בלימוד הדף, והוא מהשיעורים הנשמעים ביותר ברשת: באפליקציה של Lakewood Daf Yomi, ב-TorahAnytime, ב-AllDaf ועוד.',
    keyPrefix: 'Bornstein-',
    marker: 'Bornstein',
    // Whether the hourly channel sync links this channel's new uploads on its
    // own, and the voice sync accepts any of its recent uploads. Off for now:
    // only the one video that was asked for (Bechoros 2, Zsy7oDUP6Pw, the test
    // shiur) is imported, by hand. Turning it on is this one flag -- the sync,
    // the catalog and the pages already handle a followed channel.
    follow: false,
  },
];

export const DEFAULT_MAGGID_ID = 'stefansky';

export function maggidById(id) {
  return MAGGIDIM.find((m) => m.id === id) || null;
}

export function maggidByChannelId(channelId) {
  return MAGGIDIM.find((m) => m.channelId === channelId) || null;
}

// The key prefix for a maggid id ('' for the default maggid or none).
export function maggidKeyPrefix(id) {
  return maggidById(id)?.keyPrefix || '';
}

// How Lakewood Daf Yomi's titles spell the tractates it has covered, where that
// differs from talmud_index.json's name -- only spellings the channel actually
// uses (checked against its whole upload list), since a wrong guess would
// silently file a video under the wrong tractate. Bechoros is already known to
// mdy-channel.mjs's buildTalmudLookup.
const BERNSTEIN_TRACTATE_ALIASES = {
  chulin: 'chullin',
  menachos: 'menachot',
  yevamos: 'yevamot',
  bechoros: 'bekhorot',
  // Lakewood Daf Yomi's podcast feed titles Arakhin "Eruchin 2" (its file is
  // "Arachin 2"; see tools/lakewood-audio.mjs).
  eruchin: 'arakhin',
  arachin: 'arakhin',
};

// Lakewood Daf Yomi's daf videos are titled "<Tractate> <N>" ("Bechoros 22",
// "Chulin 100"); its earliest ones "<Tractate> Daf <N> by Sruly Bornstein".
// English only, one regular recording per daf. Everything else it posts
// (derashos, shiurim on a topic) is not tied to a daf and returns null.
// Returns { tractate, daf, variant, language } or null.
export function parseBornsteinTitle(rawTitle, lookup) {
  const title = String(rawTitle || '').replace(/&amp;/g, '&').trim();
  const m = /^([A-Za-z][A-Za-z' ]*?)(?:\s+Daf)?\s+(\d{1,3})(?:\s+by\s+Sruly\s+B[eo]rn?stein)?$/i.exec(title);
  if (!m) return null;
  const typed = m[1].trim().toLowerCase();
  const entry = lookup.byName.get(BERNSTEIN_TRACTATE_ALIASES[typed] || typed);
  const daf = Number(m[2]);
  if (!entry || !Number.isInteger(daf) || daf < 2) return null;
  return { tractate: entry.name, daf, variant: 'regular', language: 'en' };
}
