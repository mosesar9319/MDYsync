#!/usr/bin/env python3
"""Tests for what caption_ocr_align.py does with a letter or two read before
the maggid opens the Gemara (MIN_LETTERS_GLOBAL, _short_readings_before).

The bottom of the picture is wood and title cards then, and some of it passes
for the highlight. The readings below are real ones from the Temurah 3
shiurim of 23 December 2026. Needs no video: `python3 test_stray_letters.py`.
"""
import unittest
from types import SimpleNamespace

import caption_ocr_align as engine
from caption_ocr_align import CanonWord, _short_readings_before, match_phrase, normalize_word

# Temurah 2b:8 (its end) to 2b:12 (its beginning), then the beginning of 3a:18's
# kind of line, which says "amar Rava" once more.
LINES = [
    "או דלמא כיון דלא אתי לכלל עונשין כי עביד תמורה לא קדשה",
    "אמר רבא תא שמע דתניא קדשי גוים לא נהנין ולא מועלין ואין חייבין עליהם משום פיגול נותר וטמא",
    "אמר רבי יוסי בכולן אני רואה להחמיר במה דברים אמורים בקדשי מזבח",
    "ורמי בר חמא בהקדיש גוי להתכפר גוי לא קמיבעיא לי כי קמיבעיא לי בהקדיש גוי ומתכפר בישראל",
    "תיפשוט ליה מדרבי אבהו דאמר רבי אבהו אמר רבי יוחנן המקדיש מוסיף חומש",
    "אמר רבא הכל מודים היכא דאמר לא ילקה",
]
CANON = [CanonWord(f"Temurah 2b:{8 + i}", i, j, word, normalize_word(word))
         for i, line in enumerate(LINES) for j, word in enumerate(line.split())]
START = {}
for index, word in enumerate(CANON):
    START.setdefault(word.ref, index)


def reading(text):
    return [SimpleNamespace(text=word, norm=normalize_word(word)) for word in text.split() if normalize_word(word)]


class StrayLetters(unittest.TestCase):
    def test_a_letter_or_two_is_not_looked_for_in_the_whole_text(self):
        for text in ("א ו", "ה יְ", "ב כל", "לוו ק'", "בו'ה-ת ה", "ל הש ף לה"):
            self.assertIsNone(match_phrase(CANON, reading(text), 0, global_search=True), text)

    def test_a_real_phrase_still_is(self):
        s, _e, _score = match_phrase(CANON, reading("בהקדיש גוי ומתכפר בישראל"), 0, global_search=True)
        self.assertEqual(CANON[s].ref, "Temurah 2b:11")

    def test_a_short_phrase_next_to_the_last_one_is_still_followed(self):
        s, _e, _score = match_phrase(CANON, reading("תא שמע"), START["Temurah 2b:9"])
        self.assertEqual(s, START["Temurah 2b:9"] + 2)


class ShortOpenings(unittest.TestCase):
    AT = START["Temurah 2b:11"] + 13        # "and is atoned for by a Jew", the first long highlight

    def test_a_short_opening_is_put_where_it_was_read(self):
        # Lit from 12:00 to 12:37 and again for half a minute; found at 15:05.
        waiting = [(720 + i / 3, reading("אמר רבא")) for i in range(30)]
        placed = _short_readings_before(CANON, waiting, self.AT, 905)
        self.assertEqual(len(placed), 30)
        self.assertEqual({p[1] for p in placed}, {START["Temurah 2b:9"]})
        self.assertEqual([p[0] for p in placed], [t for t, _ in waiting])

    def test_never_after_the_place_that_was_found(self):
        waiting = [(900 + i / 3, reading("אמר רבא")) for i in range(9)]
        for _t, start, _end, _score, _text in _short_readings_before(CANON, waiting, self.AT, 905):
            self.assertLessEqual(start, self.AT)

    def test_stray_letters_that_do_not_agree_are_dropped(self):
        waiting = [(700 + 12 * i, reading(text)) for i, text in
                   enumerate(["לי", "ה אמר", "גוי ו", "לא ה", "בר ו", "תא שו", "כי לי"])]
        self.assertEqual(_short_readings_before(CANON, waiting, self.AT, 905), [])

    def test_what_was_read_long_before_is_dropped(self):
        waiting = [(60 + i / 3, reading("אמר רבא")) for i in range(30)]
        self.assertEqual(_short_readings_before(CANON, waiting, self.AT, 905), [])


if __name__ == "__main__":
    unittest.main()
