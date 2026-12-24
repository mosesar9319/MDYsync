#!/usr/bin/env python3
"""Unit tests for caption_patch.py. `python3 test_caption_patch.py`."""
import contextlib
import gzip
import io
import json
import os
import tempfile
import unittest

import caption_patch as CP

LINES = {'Test 2a:1': 40, 'Test 2a:2': 20}      # words on each line; D0-D39 and D40-D59
VIDEO = 'abcdefghijk'


def make_sync(highlights, duration=400.0, video_id=VIDEO):
    """A caption sync from (second, first D, last D) highlights in time order,
    each on the screen until the next. Phrase rows of eight words: real from
    the second their first lit word was lit, estimated when none was."""
    base, where = {}, []
    for ref, n in LINES.items():
        base[ref] = len(where)
        where.extend((ref, w) for w in range(n))
    timeline, first = [], {}
    for i, (t, a, b) in enumerate(highlights):
        end = highlights[i + 1][0] if i + 1 < len(highlights) else t + 2.0
        by_ref = {}
        for g in range(a, b + 1):
            ref, w = where[g]
            lo, hi = by_ref.get(ref, (w, w))
            by_ref[ref] = (min(lo, w), max(hi, w))
            first.setdefault(g, t)
        timeline.extend({'start': t, 'end': end, 'ref': ref, 'w0': lo, 'w1': hi, 'heardText': '', 'source': ''}
                        for ref, (lo, hi) in by_ref.items())
    segments = []
    for ref, n in LINES.items():
        for w0 in range(0, n, 8):
            w1 = min(n, w0 + 8) - 1
            lit = [first[base[ref] + w] for w in range(w0, w1 + 1) if base[ref] + w in first]
            seg = {'ref': ref, 'start': min(lit) if lit else 5.0, 'end': (min(lit) if lit else 5.0) + 1.0,
                   'he': ' '.join(f'd{base[ref] + w}' for w in range(w0, w1 + 1)), 'w0': w0, 'w1': w1}
            if not lit:
                seg['estimated'] = True
            segments.append(seg)
    return {'schema': 'dafsync-alignment-v2', 'generator': 'caption_ocr_align.py', 'duration': duration,
            'videoId': video_id, 'primaryRefs': ['Test 2a'], 'coveredRefs': ['Test 2a'],
            'segments': segments, 'wordTimeline': timeline}


def heard(seconds=400.0, step=0.5):
    """A transcript with a word every half second: word n starts at n / 2."""
    return [[f'h{i}', round(i * step, 2), round(i * step + 0.4, 2)] for i in range(int(seconds / step))]


def answers(starts=(), placements=(), **more):
    return {'schema': CP.ANSWERS_SCHEMA, 'videoId': VIDEO,
            'starts': [{'phrase': p, 'heard': h} for p, h in starts],
            'placements': [{'daf': list(d), 'heard': list(h)} for d, h in placements], **more}


def read(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


def highlight(sync):
    """[(start, end, ref, w0, w1)] of a sync's word timeline."""
    return [(r['start'], r['end'], r['ref'], r['w0'], r['w1']) for r in sync['wordTimeline']]


# Four phrases read down the first line, ten seconds apart.
FOUR = [(100.0, 0, 3), (110.0, 4, 7), (120.0, 8, 11), (130.0, 12, 15)]


class WhatIsAsked(unittest.TestCase):
    def phrases(self, highlights):
        sync = make_sync(highlights)
        return CP.phrases(CP.states(sync, CP.Page(sync)))

    def test_each_newly_lit_phrase_is_asked_about_from_its_first_new_word(self):
        got = self.phrases(FOUR)
        self.assertEqual([(p['id'], p['first'], p['b'], p['time']) for p in got],
                         [('P001', 0, 3, 100.0), ('P002', 4, 7, 110.0), ('P003', 8, 11, 120.0), ('P004', 12, 15, 130.0)])

    def test_a_phrase_that_starts_on_the_last_word_of_the_one_before_is_a_new_phrase(self):
        got = self.phrases([(100.0, 0, 3), (110.0, 3, 7), (120.0, 7, 12)])
        self.assertEqual([(p['first'], p['b']) for p in got], [(0, 3), (4, 7), (8, 12)])

    def test_a_word_added_to_the_end_of_a_phrase_is_not_asked_about(self):
        got = self.phrases([(100.0, 19, 20), (101.3, 19, 21), (110.0, 22, 26)])
        self.assertEqual([(p['first'], p['b'], p['members']) for p in got], [(19, 21, [1]), (22, 26, [])])

    def test_going_back_to_a_line_already_read_is_not_asked_about(self):
        got = self.phrases([(100.0, 0, 3), (110.0, 4, 7), (115.0, 0, 3), (120.0, 8, 11)])
        self.assertEqual([p['first'] for p in got], [0, 4, 8])
        self.assertEqual([p['members'] for p in got], [[], [], []])

    def test_runs_never_lit_between_lit_words_are_asked_about_and_the_ends_are_not(self):
        sync = make_sync([(100.0, 4, 7), (110.0, 12, 15), (380.0, 20, 23)])
        page = CP.Page(sync)
        runs = CP.unlit_runs(page, CP.states(sync, page))
        self.assertEqual([(r['id'], r['lo'], r['hi']) for r in runs], [('U001', 8, 11), ('U002', 16, 19)])
        # Between two phrases lit ten seconds apart: from a little before the first to a little after the second.
        self.assertEqual(runs[0]['look'], (90.0, 130.0))
        # The words behind it were lit minutes later: only the stretch after the words ahead of it.
        self.assertEqual(runs[1]['look'], (100.0, 230.0))

    def test_the_transcript_is_printed_whole_with_the_marks_at_their_seconds(self):
        sync = make_sync([(100.0, 4, 7), (110.0, 12, 15)])
        text, phs, runs = CP.render(sync, heard(140.0))
        lines = text.splitlines()
        at = lambda start: next(i for i, line in enumerate(lines) if line.startswith(start))
        self.assertLess(at('>> P001  lit at 100.0s  D4-D7:  d4 d5 d6 d7'), at('[200 100.0]'))
        self.assertLess(at('[190 95.0]'), at('>> P001'))
        self.assertLess(at('>> P001'), at('   .. U001  never lit  D8-D11:  d8 d9 d10 d11   (look from 90s to 130s)'))
        self.assertLess(at('   .. U001'), at('>> P002'))
        self.assertEqual(sum(1 for line in lines if line.startswith('[')), 28)      # every heard word, ten a line
        self.assertEqual((len(phs), len(runs)), (2, 1))

    def test_a_saved_transcripts_file_is_read_from_its_first_witness(self):
        data = {'schema': 'dafsync-transcripts-v1', 'witnesses': [{'name': 'hints', 'words': [[' a ', 1, 1.5], ['b', 2, 2.5]]},
                                                                 {'name': 'relisten', 'words': [['c', 9, 9.5]]}]}
        self.assertEqual(CP.transcript_words(data), [['a', 1.0, 1.5], ['b', 2.0, 2.5]])
        self.assertEqual(CP.transcript_words({'words': [{'text': 'a', 'start': 1, 'end': 2}]}), [['a', 1.0, 2.0]])


class Starts(unittest.TestCase):
    def test_no_answers_leave_the_sync_as_it_was(self):
        sync = make_sync(FOUR + [(131.0, 12, 16), (140.0, 0, 3), (150.0, 30, 45)])
        patched, report = CP.apply(sync, heard(), answers())
        self.assertEqual(patched['wordTimeline'], sync['wordTimeline'])
        self.assertEqual(patched['segments'], sync['segments'])
        self.assertEqual(patched['captionPatch'], {'schema': CP.PATCH_SCHEMA, 'answeredBy': None,
                                                   'starts': 0, 'placements': 0, 'wordsPlaced': 0})
        self.assertEqual((report['wordsLost'], report['rowsOutOfOrder'], report['refused']), (0, 0, []))

    def test_a_start_moves_its_phrase_to_the_heard_words_second(self):
        # P002 was lit at 110. He starts it at heard word 214, second 107.
        patched, report = CP.apply(make_sync(FOUR), heard(), answers(starts=[('P002', 214)]))
        self.assertEqual(highlight(patched), [(100.0, 107.0, 'Test 2a:1', 0, 3), (107.0, 120.0, 'Test 2a:1', 4, 7),
                                              (120.0, 130.0, 'Test 2a:1', 8, 11), (130.0, 132.0, 'Test 2a:1', 12, 15)])
        self.assertEqual((report['startsUsed'], report['startsHeld'], report['refused']), (1, 0, []))
        self.assertEqual(report['startsMoved']['earlierOver1s'], 1)

    def test_the_phrase_rows_a_tap_uses_move_with_the_highlight(self):
        # The row of words 8-15 took its time (120) from P003.
        patched, _ = CP.apply(make_sync(FOUR), heard(), answers(starts=[('P003', 234)]))
        rows = {(s['w0'], s['w1']): s['start'] for s in patched['segments'] if s['ref'] == 'Test 2a:1'}
        self.assertEqual(rows[(8, 15)], 117.0)
        self.assertEqual(rows[(0, 7)], 100.0)       # and the row before it did not move

    def test_a_word_added_to_a_phrase_moves_with_it(self):
        sync = make_sync([(100.0, 19, 20), (101.5, 19, 21), (110.0, 22, 26)])
        patched, _ = CP.apply(sync, heard(), answers(starts=[('P001', 196)]))      # 98.0
        self.assertEqual([(r[0], r[3], r[4]) for r in highlight(patched)], [(98.0, 19, 20), (99.5, 19, 21), (110.0, 22, 26)])

    def test_a_start_too_far_from_where_the_phrase_was_lit_is_refused(self):
        sync = make_sync(FOUR)
        for word in (int((110 - CP.EARLIER_SECONDS - 1) * 2), int((110 + CP.LATER_SECONDS + 1) * 2)):
            patched, report = CP.apply(sync, heard(), answers(starts=[('P002', word)]))
            self.assertEqual(patched['wordTimeline'], sync['wordTimeline'])
            self.assertEqual(report['startsUsed'], 0)
            self.assertIn('further than a start may move it', report['refused'][0]['why'])

    def test_a_moved_phrase_leaves_an_unanswered_neighbour_a_second_on_the_screen(self):
        # P003 answered at 105: before P002 (110), which nobody answered.
        patched, report = CP.apply(make_sync(FOUR), heard(), answers(starts=[('P003', 210)]))
        self.assertEqual([r[0] for r in highlight(patched)], [100.0, 110.0, 111.0, 130.0])
        self.assertEqual((report['startsUsed'], report['startsHeld']), (1, 1))

    def test_when_the_neighbour_is_answered_too_both_move(self):
        patched, report = CP.apply(make_sync(FOUR), heard(), answers(starts=[('P002', 206), ('P003', 210)]))
        self.assertEqual([r[0] for r in highlight(patched)], [100.0, 103.0, 105.0, 130.0])
        self.assertEqual(report['startsHeld'], 0)

    def test_answers_that_cross_keep_the_larger_set_that_agrees(self):
        # P002 at 125 would come after P003 (119). Either could be kept with
        # P004 (128.5); P003's answer moves its phrase far less, so it is the one.
        patched, report = CP.apply(make_sync(FOUR), heard(),
                                   answers(starts=[('P002', 250), ('P003', 238), ('P004', 257)]))
        self.assertEqual([r[0] for r in highlight(patched)], [100.0, 110.0, 119.0, 128.5])
        self.assertEqual([(r['what'], r['why']) for r in report['refused']],
                         [('P002', 'its answer is out of order with the answers for the phrases around it')])

    def test_answers_that_are_not_answers_are_refused_one_by_one(self):
        bad = answers(starts=[('P009', 200), ('P002', 99999), ('P003', 236), ('P003', 236)])
        bad['starts'].append({'phrase': 'P004', 'heard': 258, 'confidence': 0.5})
        patched, report = CP.apply(make_sync(FOUR), heard(), bad)
        self.assertEqual(report['startsUsed'], 1)
        self.assertEqual([r['why'] for r in report['refused']],
                         ['no such phrase', 'not the number of a heard word', 'answered twice', 'confidence under 0.7'])

    def test_a_state_squeezed_out_between_two_phrases_loses_no_word(self):
        # He goes back to the first phrase for a moment (115) between P002 and
        # P003. P003 is answered at 112: the going-back has no room left.
        sync = make_sync([(100.0, 0, 3), (110.0, 4, 7), (115.0, 0, 3), (120.0, 8, 11)])
        patched, report = CP.apply(sync, heard(), answers(starts=[('P002', 220), ('P003', 224)]))
        self.assertEqual([(r[0], r[3]) for r in highlight(patched)], [(100.0, 0), (110.0, 4), (112.0, 8)])
        self.assertEqual((report['wordsLost'], report['rowsOutOfOrder']), (0, 0))

    def test_a_patched_sync_is_not_patched_again(self):
        patched, _ = CP.apply(make_sync(FOUR), heard(), answers())
        with self.assertRaises(ValueError):
            CP.apply(patched, heard(), answers())


class Placements(unittest.TestCase):
    # Words 8-11 were never lit: the highlight went from 4-7 (110) to 12-15 (120).
    SKIPPED = [(100.0, 0, 3), (110.0, 4, 7), (120.0, 12, 15), (130.0, 16, 19)]

    def test_words_never_lit_are_lit_where_he_reads_them(self):
        # He reads them at heard words 228-231: seconds 114 to 115.9.
        patched, report = CP.apply(make_sync(self.SKIPPED), heard(), answers(placements=[((8, 11), (228, 231))]))
        self.assertEqual([(r[0], r[1], r[3], r[4]) for r in highlight(patched)],
                         [(100.0, 110.0, 0, 3), (110.0, 114.0, 4, 7), (114.0, 120.0, 8, 11),
                          (120.0, 130.0, 12, 15), (130.0, 132.0, 16, 19)])
        added = patched['wordTimeline'][2]
        self.assertEqual((added['source'], added['heardText']), ('caption-patch', 'h228 h229 h230 h231'))
        self.assertEqual((report['placementsUsed'], report['wordsPlaced'], report['wordsLitBefore'], report['wordsLitAfter']),
                         (1, 4, 16, 20))

    def test_a_placement_while_the_next_phrase_is_already_lit_gives_it_back_afterwards(self):
        # The highlight went on to 12-15 at 120, early. He is still reading 8-11 at 121-123.
        patched, _ = CP.apply(make_sync(self.SKIPPED), heard(), answers(placements=[((8, 11), (242, 245))]))
        self.assertEqual([(r[0], r[1], r[3], r[4]) for r in highlight(patched)],
                         [(100.0, 110.0, 0, 3), (110.0, 120.0, 4, 7), (120.0, 121.0, 12, 15), (121.0, 122.9, 8, 11),
                          (122.9, 130.0, 12, 15), (130.0, 132.0, 16, 19)])

    def test_an_estimated_phrase_row_gets_the_time_its_words_were_read_at(self):
        # Line 2 is never lit except its last four words: its first two rows are estimated.
        sync = make_sync([(100.0, 36, 39), (130.0, 56, 59)])
        patched, _ = CP.apply(sync, heard(), answers(placements=[((40, 47), (220, 231))]))      # 110 to 115.9
        rows = [(s['w0'], s['w1'], s['start'], s['end'], bool(s.get('estimated')))
                for s in patched['segments'] if s['ref'] == 'Test 2a:2']
        self.assertEqual(rows, [(0, 7, 110.0, 115.9, False), (8, 15, 5.0, 6.0, True), (16, 19, 130.0, 131.0, False)])

    def test_a_row_read_in_part_is_split_into_the_part_read_and_the_part_not(self):
        sync = make_sync([(100.0, 36, 39), (130.0, 56, 59)])
        patched, _ = CP.apply(sync, heard(), answers(placements=[((44, 51), (220, 231))]))
        rows = [(s['w0'], s['w1'], s['he'], bool(s.get('estimated'))) for s in patched['segments'] if s['ref'] == 'Test 2a:2']
        self.assertEqual(rows, [(0, 3, 'd40 d41 d42 d43', True), (4, 7, 'd44 d45 d46 d47', False),
                                (8, 11, 'd48 d49 d50 d51', False), (12, 15, 'd52 d53 d54 d55', True),
                                (16, 19, 'd56 d57 d58 d59', False)])
        self.assertTrue(all(len(s['he'].split()) == s['w1'] - s['w0'] + 1 for s in patched['segments']))

    def test_a_long_placement_is_lit_a_phrase_at_a_time(self):
        sync = make_sync([(100.0, 0, 3), (130.0, 28, 31)])
        patched, report = CP.apply(sync, heard(), answers(placements=[((4, 27), (210, 245))]))    # 105 to 122.9
        added = [(r['start'], r['w0'], r['w1']) for r in patched['wordTimeline'] if r['source'] == 'caption-patch']
        self.assertEqual(added, [(105.0, 4, 11), (111.0, 12, 19), (117.0, 20, 27)])
        self.assertEqual(report['wordsPlaced'], 24)

    def test_what_a_placement_may_not_do(self):
        sync = make_sync(self.SKIPPED)
        for placement, why in (
                (((8, 13), (228, 231)), 'those words are not inside one run of never-lit words'),
                (((8, 11), (150, 153)), 'outside the seconds its run may be placed in (100 to 140)'),
                (((8, 11), (228, 260)), 'more speech than those words take to say'),
                (((8, 11), (231, 228)), '"heard" is not [first heard number, last heard number]'),
                (((11, 8), (228, 231)), '"daf" is not [first D number, last D number]')):
            patched, report = CP.apply(sync, heard(), answers(placements=[placement]))
            self.assertEqual(patched['wordTimeline'], sync['wordTimeline'], why)
            self.assertEqual([r['why'] for r in report['refused']], [why])

    def test_the_same_words_are_placed_once(self):
        _, report = CP.apply(make_sync(self.SKIPPED), heard(),
                             answers(placements=[((8, 9), (228, 229)), ((9, 11), (232, 234))]))
        self.assertEqual((report['placementsUsed'], report['wordsPlaced']), (1, 2))
        self.assertEqual(report['refused'][0]['why'], 'some of those words were placed by an earlier answer')

    def test_a_placement_that_would_cover_a_phrase_lit_only_then_is_refused(self):
        # 12-15 is on the screen from 120 to 121 only. A reading of 8-11 over 119.5-121.4 would hide it.
        sync = make_sync([(100.0, 0, 3), (110.0, 4, 7), (120.0, 12, 15), (121.0, 16, 19)])
        patched, report = CP.apply(sync, heard(), answers(placements=[((8, 11), (239, 242))]))
        self.assertEqual(patched['wordTimeline'], sync['wordTimeline'])
        self.assertEqual(report['refused'][0]['why'], 'it would cover a phrase that was lit for that moment only')

    def test_starts_and_placements_together(self):
        # 12-15 is moved to where he starts it (124), and 8-11 is read before that (118-119.9).
        patched, report = CP.apply(make_sync(self.SKIPPED), heard(),
                                   answers(starts=[('P003', 248)], placements=[((8, 11), (236, 239))]))
        self.assertEqual([(r[0], r[3], r[4]) for r in highlight(patched)],
                         [(100.0, 0, 3), (110.0, 4, 7), (118.0, 8, 11), (124.0, 12, 15), (130.0, 16, 19)])
        self.assertEqual(CP.problems(report), [])


class Checked(unittest.TestCase):
    def test_a_report_with_a_lost_word_or_rows_out_of_order_is_a_problem(self):
        base = {'wordsLost': 0, 'rowsOutOfOrder': 0, 'startsHandedIn': 3, 'placementsHandedIn': 0,
                'startsUsed': 2, 'placementsUsed': 0}
        self.assertEqual(CP.problems(base), [])
        self.assertEqual(CP.problems({**base, 'wordsLost': 2}), ['2 word(s) that were lit would no longer be'])
        self.assertEqual(CP.problems({**base, 'rowsOutOfOrder': 1}), ['1 row(s) of the highlight would be out of order'])
        self.assertEqual(CP.problems({**base, 'startsUsed': 0}), ['none of the answers handed in was used'])
        self.assertEqual(CP.problems({**base, 'startsHandedIn': 0, 'startsUsed': 0}), [])

    def test_long_answers_go_on_one_line_without_their_reasons(self):
        short = answers(starts=[('P002', 214)])
        short['starts'][0]['why'] = 'he says it here'
        self.assertIn('he says it here', CP.answers_input(short))
        self.assertNotIn('\n', CP.answers_input(short))
        long = answers()
        long['starts'] = [{'phrase': f'P{i:03d}', 'heard': i, 'why': 'x' * 300} for i in range(200)]
        line = CP.answers_input(long)
        self.assertLess(len(line), 40000)
        self.assertEqual(len(json.loads(line)['starts']), 200)
        self.assertNotIn('why', json.loads(line)['starts'][0])


class InAResultsCheckout(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.results = os.path.join(self.tmp.name, 'results')
        self.out = os.path.join(self.tmp.name, 'work')
        for folder in ('by-video', CP.TRANSCRIPTS):
            os.makedirs(os.path.join(self.results, folder))
        self.addCleanup(self.tmp.cleanup)

    def put(self, video_id, sync, prefix='', transcript=True):
        with open(os.path.join(self.results, 'by-video', f'{prefix}{video_id}.json'), 'w', encoding='utf-8') as f:
            json.dump(sync, f)
        if transcript:
            bundle = {'schema': 'dafsync-transcripts-v1', 'witnesses': [{'name': 'hints', 'words': heard()}]}
            with gzip.open(os.path.join(self.results, CP.TRANSCRIPTS, f'{video_id}.json.gz'), 'wt', encoding='utf-8') as f:
                json.dump(bundle, f)

    def test_the_shiurim_waiting_are_the_ones_with_a_transcript_and_no_answers(self):
        self.put(VIDEO, make_sync(FOUR))
        self.put('hebrew_____', make_sync(FOUR, video_id='hebrew_____'), prefix='Hebrew-')
        self.put('notranscrip', make_sync(FOUR, video_id='notranscrip'), transcript=False)
        self.put('answered___', make_sync(FOUR, video_id='answered___'))
        os.makedirs(os.path.join(self.results, CP.ANSWERS))
        with open(os.path.join(self.results, CP.ANSWERS, 'answered___.json'), 'w') as f:
            f.write('{}')
        got = {s['videoId']: s['sync'] for s in CP.unpatched(self.results)}
        self.assertEqual(got, {VIDEO: f'by-video/{VIDEO}.json', 'hebrew_____': 'by-video/Hebrew-hebrew_____.json'})

    def test_questions_then_check(self):
        self.put(VIDEO, make_sync(Placements.SKIPPED))
        base = CP.write_questions(self.results, VIDEO, self.out)
        self.assertEqual((base['phrases'], base['runs'], base['runWords'], base['heardWords']), (4, 1, 4, 800))
        self.assertIn('>> P003  lit at 120.0s  D12-D15:', read(os.path.join(self.out, 'heard.txt')))
        told = read(os.path.join(self.out, 'INSTRUCTIONS.md'))
        self.assertIn(f'"videoId": "{VIDEO}"', told)
        self.assertIn('4 phrases and 1 runs never lit', told)
        with open(os.path.join(self.out, 'answers.json'), 'w', encoding='utf-8') as f:
            json.dump(answers(starts=[('P003', 248)], placements=[((8, 11), (236, 239))]), f)
        report = CP.check_answers(self.results, VIDEO, self.out)
        self.assertTrue(report['ok'])
        self.assertEqual((report['startsUsed'], report['placementsUsed'], report['wordsLitAfter']), (1, 1, 20))
        patched = json.loads(read(os.path.join(self.out, 'patched.json')))
        self.assertEqual(patched['captionPatch']['wordsPlaced'], 4)
        self.assertEqual(json.loads(read(os.path.join(self.out, 'answers-input.txt')))['videoId'], VIDEO)

    def test_answers_for_another_video_are_not_checked(self):
        self.put(VIDEO, make_sync(FOUR))
        os.makedirs(self.out)
        with open(os.path.join(self.out, 'answers.json'), 'w', encoding='utf-8') as f:
            json.dump({**answers(), 'videoId': 'someoneelse'}, f)
        with self.assertRaises(SystemExit):
            CP.check_answers(self.results, VIDEO, self.out)

    def test_a_sync_already_patched_is_asked_about_from_its_kept_plain_copy(self):
        plain = make_sync(FOUR)
        patched, _ = CP.apply(plain, heard(), answers(starts=[('P002', 214)]))
        self.put(VIDEO, patched)
        with self.assertRaises(SystemExit):
            CP.plain_sync(self.results, VIDEO)
        os.makedirs(os.path.join(self.results, CP.PLAIN))
        with open(os.path.join(self.results, CP.PLAIN, f'{VIDEO}.json'), 'w', encoding='utf-8') as f:
            json.dump(plain, f)
        self.assertEqual(CP.plain_sync(self.results, VIDEO)['wordTimeline'], plain['wordTimeline'])

    def test_a_voice_sync_is_not_a_caption_sync(self):
        self.put(VIDEO, {**make_sync(FOUR), 'generator': 'voice_align.py'})
        with self.assertRaises(SystemExit):
            CP.plain_sync(self.results, VIDEO)

    def published(self, name):
        return json.loads(read(os.path.join(self.results, name)))

    def put_daf_copies(self, sync, other):
        os.makedirs(os.path.join(self.results, 'by-ref'))
        for name, data in (('Hebrew-Test-2a.json', sync), ('Test-2a.json', other)):
            with open(os.path.join(self.results, 'by-ref', name), 'w', encoding='utf-8') as f:
                json.dump(data, f)

    def test_publishing_patches_the_shiurs_own_files_and_keeps_the_plain_sync(self):
        plain = make_sync(Placements.SKIPPED)
        other = make_sync(FOUR, video_id='anothervide')     # the English shiur of the same daf
        self.put(VIDEO, plain, prefix='Hebrew-')
        self.put_daf_copies(plain, other)
        mine = answers(starts=[('P003', 248)], placements=[((8, 11), (236, 239))], answeredBy='Claude, in a Claude Code session')

        looked = CP.publish(self.results, VIDEO, answers=mine)
        self.assertTrue(looked['ok'])
        self.assertFalse(looked['written'])
        self.assertEqual(looked['files'], [f'by-video/Hebrew-{VIDEO}.json', 'by-ref/Hebrew-Test-2a.json',
                                           f'caption-plain/Hebrew-{VIDEO}.json', f'caption-patch-answers/{VIDEO}.json'])
        self.assertEqual(self.published(f'by-video/Hebrew-{VIDEO}.json'), plain)
        self.assertFalse(os.path.exists(os.path.join(self.results, CP.PLAIN)))

        done = CP.publish(self.results, VIDEO, answers=mine, write=True)
        self.assertTrue(done['written'])
        patched = self.published(f'by-video/Hebrew-{VIDEO}.json')
        self.assertEqual(patched['captionPatch'], {'schema': CP.PATCH_SCHEMA, 'answeredBy': 'Claude, in a Claude Code session',
                                                   'starts': 1, 'placements': 1, 'wordsPlaced': 4})
        self.assertEqual([(r[0], r[3], r[4]) for r in highlight(patched)],
                         [(100.0, 0, 3), (110.0, 4, 7), (118.0, 8, 11), (124.0, 12, 15), (130.0, 16, 19)])
        self.assertEqual(self.published('by-ref/Hebrew-Test-2a.json'), patched)
        self.assertEqual(self.published('by-ref/Test-2a.json'), other)          # another video's sync: left alone
        self.assertEqual(self.published(f'caption-plain/Hebrew-{VIDEO}.json'), plain)
        self.assertEqual(self.published(f'caption-patch-answers/{VIDEO}.json'), mine)
        self.assertEqual(CP.unpatched(self.results), [])

        # Again, from the kept answers and the kept plain sync: the same files.
        again = CP.publish(self.results, VIDEO, write=True)
        self.assertTrue(again['written'])
        self.assertEqual(self.published(f'by-video/Hebrew-{VIDEO}.json'), patched)
        self.assertEqual(self.published(f'caption-plain/Hebrew-{VIDEO}.json'), plain)

        # And back.
        self.assertEqual(CP.restore(self.results, VIDEO)['written'], False)
        self.assertEqual(self.published(f'by-video/Hebrew-{VIDEO}.json'), patched)
        back = CP.restore(self.results, VIDEO, write=True)
        self.assertEqual(back['files'], [f'by-video/Hebrew-{VIDEO}.json', 'by-ref/Hebrew-Test-2a.json'])
        self.assertEqual(self.published(f'by-video/Hebrew-{VIDEO}.json'), plain)
        self.assertEqual(self.published('by-ref/Hebrew-Test-2a.json'), plain)
        self.assertEqual(CP.restore(self.results, VIDEO, write=True), {'videoId': VIDEO, 'patched': False, 'files': [], 'written': False})

    def test_a_shiur_synced_again_is_patched_from_its_new_sync(self):
        self.put(VIDEO, make_sync(FOUR))
        mine = answers(starts=[('P002', 214)])
        CP.publish(self.results, VIDEO, answers=mine, write=True)
        fresh = make_sync([(t + 1.0, a, b) for t, a, b in FOUR])      # the caption job ran again
        self.put(VIDEO, fresh)
        CP.publish(self.results, VIDEO, write=True)
        self.assertEqual(self.published(f'caption-plain/{VIDEO}.json'), fresh)
        self.assertEqual([r[0] for r in highlight(self.published(f'by-video/{VIDEO}.json'))], [101.0, 107.0, 121.0, 131.0])

    def test_answers_that_do_nothing_are_not_published(self):
        plain = make_sync(FOUR)
        self.put(VIDEO, plain)
        report = CP.publish(self.results, VIDEO, answers=answers(starts=[('P002', 0)]), write=True)
        self.assertEqual((report['ok'], report['written']), (False, False))
        self.assertEqual(self.published(f'by-video/{VIDEO}.json'), plain)
        self.assertFalse(os.path.exists(os.path.join(self.results, CP.ANSWERS)))
        with self.assertRaises(SystemExit):
            CP.publish(self.results, VIDEO, write=True)                 # none given, none kept
        with self.assertRaises(SystemExit):
            CP.publish(self.results, VIDEO, answers={**answers(), 'videoId': 'someoneelse'}, write=True)

    def test_apply_from_the_command_line(self):
        self.put(VIDEO, make_sync(FOUR))
        os.makedirs(self.out)
        answers_path = os.path.join(self.out, 'a.json')
        with open(answers_path, 'w', encoding='utf-8') as f:
            json.dump(answers(starts=[('P002', 214)]), f)
        out = os.path.join(self.out, 'patched.json')
        with contextlib.redirect_stdout(io.StringIO()) as said:
            code = CP.main(['apply', '--sync', os.path.join(self.results, 'by-video', f'{VIDEO}.json'),
                            '--transcript', os.path.join(self.results, CP.TRANSCRIPTS, f'{VIDEO}.json.gz'),
                            '--answers', answers_path, '--out', out])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(said.getvalue())['ok'])
        self.assertEqual(json.loads(read(out))['wordTimeline'][1]['start'], 107.0)


if __name__ == '__main__':
    unittest.main()
