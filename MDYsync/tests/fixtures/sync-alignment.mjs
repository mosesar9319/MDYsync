// A small published sync (dafsync-alignment-v2) for the tests of the sync
// dashboard: two paragraphs of one daf, 100 seconds long.
//
//   Temurah 9a:1  אמר רב הונא    matched at 10
//                 הלכה כרבי מאיר  matched to nothing (between 16 and 40)
//                 בגזירותיו       matched at 40
//   Temurah 9a:2  תנו רבנן        matched at 50
//                 שנים אוחזין     matched to nothing (after 56)

export const NAME = 'abcdefghijk';

export const alignment = (extra = {}) => ({
  schema: 'dafsync-alignment-v2',
  generator: 'ocr_align.py',
  jobId: 'job-1',
  videoId: NAME,
  videoUrl: `https://www.youtube.com/watch?v=${NAME}`,
  title: 'Temurah 9',
  duration: 100,
  primaryRefs: ['Temurah 9a'],
  coveredRefs: ['Temurah 9a'],
  segments: [
    { ref: 'Temurah 9a:1', w0: 0, w1: 2, start: 10, end: 16, he: 'אָמַר רַב הוּנָא' },
    { ref: 'Temurah 9a:1', w0: 3, w1: 5, start: 16, end: 40, he: 'הֲלָכָה כְּרַבִּי מֵאִיר', estimated: true },
    { ref: 'Temurah 9a:1', w0: 6, w1: 6, start: 40, end: 44, he: 'בִּגְזֵירוֹתָיו.' },
    { ref: 'Temurah 9a:2', w0: 0, w1: 1, start: 50, end: 56, he: 'תָּנוּ רַבָּנַן:' },
    { ref: 'Temurah 9a:2', w0: 2, w1: 3, start: 56, end: 100, he: 'שְׁנַיִם אוֹחֲזִין', estimated: true },
  ],
  wordTimeline: [
    { ref: 'Temurah 9a:1', w0: 0, w1: 2, start: 10, end: 40, heardText: 'amar rav huna' },
    { ref: 'Temurah 9a:1', w0: 6, w1: 6, start: 40, end: 50, heardText: 'bigzerosav' },
    { ref: 'Temurah 9a:2', w0: 0, w1: 1, start: 50, end: 100, heardText: 'tanu rabanan' },
  ],
  ...extra,
});

export const HALACHA = { ref: 'Temurah 9a:1', w0: 3, w1: 5, start: 20, end: 23, text: 'הלכה כרבי מאיר' };
