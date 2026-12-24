// Which printed pages to prepare next: the Daf Yomi of yesterday through the
// coming two weeks, one line per masechta, "name<TAB>first daf<TAB>last daf".
// build-page-cache.yml runs it every day.
//
// Words can only be lit on a printed page that has a page map (results branch,
// pages/). Temurah was started without them, so each page got its map only
// once a viewer had already opened it and waited: the shiur on daf 4 opens on
// the end of 3b, and 3b stood there with nothing highlighted.
//
//   node tools/upcoming-pages.mjs [YYYY-MM-DD]

import { pathToFileURL } from 'node:url';
import { dafYomiOfDay, dayNumber } from '../shared/daf-yomi.mjs';

export const DAYS_BACK = 1;
export const DAYS_AHEAD = 14;

export function upcomingRanges(today, { back = DAYS_BACK, ahead = DAYS_AHEAD } = {}) {
  const ranges = [];
  for (let day = today - back; day <= today + ahead; day += 1) {
    const yomi = dafYomiOfDay(day);
    // Shekalim, Kinnim, Tamid and Middos have no pages on the site.
    if (!yomi?.masechta.onSite) continue;
    const last = ranges[ranges.length - 1];
    if (last?.tractate === yomi.masechta.name) last.end = yomi.daf;
    else ranges.push({ tractate: yomi.masechta.name, start: yomi.daf, end: yomi.daf });
  }
  return ranges;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [year, month, day] = (process.argv[2] || new Date().toISOString().slice(0, 10)).split('-').map(Number);
  for (const { tractate, start, end } of upcomingRanges(dayNumber(year, month, day))) {
    console.log([tractate, start, end].join('\t'));
  }
}
