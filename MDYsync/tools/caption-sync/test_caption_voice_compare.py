#!/usr/bin/env python3
"""Unit tests for caption_voice_compare.py. Stdlib only: `python3 test_caption_voice_compare.py`."""
import unittest

import caption_voice_compare as cvc


def row(start, end, ref, w0, w1, heard=''):
    return {'start': start, 'end': end, 'ref': ref, 'w0': w0, 'w1': w1, 'heardText': heard}


def captions():
    return {
        'primaryRefs': ['Arakhin 12a'],
        'segments': [
            {'ref': 'Arakhin 11b:1', 'start': 5, 'end': 9, 'w0': 0, 'w1': 3},
            {'ref': 'Arakhin 12a:1', 'start': 100, 'end': 110, 'w0': 0, 'w1': 2},
            {'ref': 'Arakhin 12a:1', 'start': 110, 'end': 120, 'w0': 3, 'w1': 5},
            {'ref': 'Arakhin 12a:1', 'start': 120, 'end': 120, 'w0': 6, 'w1': 7, 'estimated': True},
            {'ref': 'Arakhin 12a:2', 'start': 130, 'end': 140, 'w0': 0, 'w1': 1},
            {'ref': 'Arakhin 12a:3', 'start': 140, 'end': 140, 'w0': 0, 'w1': 3, 'estimated': True},
        ],
        'wordTimeline': [
            row(5, 9, 'Arakhin 11b:1', 0, 3),
            row(100, 110, 'Arakhin 12a:1', 0, 2),
            row(110, 112, 'Arakhin 12a:1', 3, 5),
            row(112, 113, 'Arakhin 12a:1', 4, 5),      # the reading wavers: nothing new is lit
            row(113, 130, 'Arakhin 12a:1', 3, 5),
            row(130, 140, 'Arakhin 12a:2', 0, 1),
        ],
    }


def voice(shift=0.0, extra=()):
    rows = [
        row(2, 3, 'Arakhin 11b:1', 0, 3),
        row(98 + shift, 99, 'Arakhin 12a:1', 0, 2, 'amar rav'),
        row(104 + shift, 105, 'Arakhin 12a:1', 3, 5),
        row(129 + shift, 130, 'Arakhin 12a:2', 0, 1),
    ]
    return {'wordTimeline': rows + list(extra)}


class Compare(unittest.TestCase):
    def test_lag_is_when_a_phrase_was_lit_minus_when_it_is_said(self):
        result = cvc.compare(captions(), voice())
        lag = result['lag']
        # Three phrases of the daf itself; the amud before is not counted, and
        # the wavering row lights nothing new.
        self.assertEqual(lag['phrasesCompared'], 3)
        self.assertEqual(lag['seconds']['median'], 2.0)       # 100-98, 110-104, 130-129
        self.assertEqual(lag['latest'][0][:3], (6.0, 'Arakhin 12a:1', 3))
        self.assertEqual(lag['lateOver5'], round(1 / 3, 3))
        self.assertEqual(result['dafWords'], 14)
        self.assertEqual(result['litByCaptions'], 8)
        self.assertEqual(result['saidByVoice'], 8)
        self.assertEqual(result['litOrSaid'], 8)
        # Lit two seconds earlier (the usual delay), two of the three would be within a second.
        self.assertEqual(lag['within1AfterUsualDelay'], round(2 / 3, 3))

    def test_another_saying_of_the_words_is_not_a_lag(self):
        lag = cvc.compare(captions(), voice(shift=-200))['lag']
        self.assertEqual((lag['phrasesCompared'], lag['otherSaying']), (0, 3))

    def test_words_no_caption_lit_are_split_by_whether_the_voice_heard_them(self):
        heard = [row(121, 122, 'Arakhin 12a:1', 6, 7)]         # read, never lit; 12a:3 is not read at all
        never = cvc.compare(captions(), voice(extra=heard))['neverLit']
        self.assertEqual((never['words'], never['readAccordingToVoice'], never['notHeard']), (6, 2, 4))
        self.assertEqual(never['estimateWithin5'], 1.0)

    def test_two_voice_alignments_are_compared_word_by_word(self):
        agree = cvc.agreement(voice(), voice(shift=1.0), captions())
        self.assertEqual((agree['wordsBoth'], agree['within2']), (8, 1.0))


class Samples(unittest.TestCase):
    def test_a_sample_shows_what_was_heard_around_the_second_a_phrase_was_lit(self):
        caps = captions()
        caps['segments'][2]['he'] = 'daf words'
        words = [['before', 90.0, 90.5], ['amar', 104.0, 104.4], ['rav', 109.0, 109.3], ['yehuda', 111.0, 111.5],
                 ['later', 150.0, 150.4]]
        got = cvc.samples(caps, words, count=3)
        self.assertEqual([one['ref'] for one in got], ['Arakhin 12a:1', 'Arakhin 12a:1', 'Arakhin 12a:2'])
        second = got[1]
        self.assertEqual((second['lit'], second['word'], second['daf']), (110.0, 3, 'daf words'))
        self.assertEqual(second['heard'], 'rav |yehuda')         # 105 to 122; the mark is where it was lit

    def test_a_saved_transcripts_file_gives_its_first_witness(self):
        bundle = {'witnesses': [{'name': 'hints', 'words': [['a', 1, 2]]}, {'name': 'relisten', 'words': []}]}
        self.assertEqual(cvc.transcript_words(bundle), [['a', 1, 2]])
        self.assertEqual(cvc.transcript_words({'words': [{'text': 'b', 'start': 3, 'end': 4}]}), [['b', 3, 4]])


class BlindTest(unittest.TestCase):
    def setUp(self):
        self.caps = captions()
        for seg, he in zip(self.caps['segments'], ['a b c d', 'e f g', 'h i j', 'k l', 'm n', 'o p q r']):
            seg['he'] = he
        # One heard word every two seconds from 90s: number i is said at 90 + 2i.
        self.words = [[f'w{i}', 90.0 + 2 * i, 90.5 + 2 * i] for i in range(40)]

    def test_questions_are_chosen_without_a_voice_and_show_the_heard_words_around(self):
        qs = cvc.questions(self.caps, self.words, lit_count=10, unlit_count=10)
        self.assertEqual([(q['kind'], q['ref'], q['word']) for q in qs],
                         [('lit', 'Arakhin 12a:1', 0), ('lit', 'Arakhin 12a:1', 3), ('unlit', 'Arakhin 12a:1', 6),
                          ('lit', 'Arakhin 12a:2', 0), ('unlit', 'Arakhin 12a:3', 0)])
        second = qs[1]
        self.assertEqual((second['id'], second['captionTime'], second['before'], second['daf']),
                         ('Q002', 110.0, 'e f g', 'h i j k l'))
        self.assertEqual((second['heardFrom'], second['heardTo']), (0, 16))      # 85s to 122s
        # Nothing on its line is lit after the unlit run: thirty seconds either side of the guess.
        self.assertEqual((qs[2]['heardFrom'], qs[2]['heardTo']), (0, 30))

    def test_answers_are_scored_against_a_voice_the_reader_did_not_see(self):
        qs = cvc.questions(self.caps, self.words, lit_count=10, unlit_count=10)
        heard = [row(121, 122, 'Arakhin 12a:1', 6, 7)]
        answers = {'Q001': 4, 'Q002': 7, 'Q003': 'unread', 'Q004': None, 'Q005': 30}
        got = cvc.score(qs, answers, self.words, voice(extra=heard))
        lit = got['lit']
        # 12a:1 word 0 is said at 98 (answer: 98); word 3 at 104 (answer: 104); 12a:2 is left alone.
        self.assertEqual((lit['asked'], lit['compared'], lit['yardstickHeardReaderLeftAlone']), (3, 2, 1))
        self.assertEqual((lit['readerWithin1'], lit['captionsWithin1']), (1.0, 0.0))
        unlit = got['unlit']
        self.assertEqual((unlit['yardstickHeardReaderSaidUnread'], unlit['readerPlacedYardstickDidNotHear']), (1, 1))
        answers['skip'] = ['Q001']
        again = cvc.score(qs, answers, self.words, voice(extra=heard))
        self.assertEqual((again['skipped'], again['lit']['asked'], again['lit']['compared']), (['Q001'], 2, 1))


class YouTube(unittest.TestCase):
    def test_automatic_captions_become_words_with_times(self):
        json3 = {'events': [
            {'tStartMs': 1000, 'dDurationMs': 3000, 'segs': [
                {'utf8': 'the'}, {'utf8': ' Gemara', 'tOffsetMs': 400}, {'utf8': ' says', 'tOffsetMs': 900}]},
            {'tStartMs': 2500, 'dDurationMs': 100, 'aAppend': 1, 'segs': [{'utf8': '\n'}]},
            {'tStartMs': 4000, 'dDurationMs': 2000, 'segs': [{'utf8': '[Music]'}]},
            {'tStartMs': 9000, 'dDurationMs': 2000, 'segs': [{'utf8': 'tanu rabanan'}]},
            {'dDurationMs': 5},
        ]}
        words = cvc.youtube_words(json3)
        self.assertEqual([w[0] for w in words], ['the', 'Gemara', 'says', 'tanu', 'rabanan'])
        self.assertEqual(words[0][1:], [1.0, 1.4])
        self.assertEqual(words[1][1:], [1.4, 1.9])
        self.assertEqual(words[2][1], 1.9)
        self.assertLessEqual(words[2][2], 2.9)                  # not stretched across the silence after it
        self.assertEqual(words[3][1], 9.0)


if __name__ == '__main__':
    unittest.main()
