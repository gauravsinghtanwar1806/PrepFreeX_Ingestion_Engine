import json
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from fastapi import HTTPException
from apps.api.routes import assessment_engine as route


def response(number, snapshot, explanation):
    return dict(index=number, question_uid=f'q{number}', selected_option='2',
                numerical_entered=None, is_correct=True, marks_awarded=4,
                question_snapshot=snapshot, correct_answer_snapshot={'correct_option': 'B'},
                explanation_snapshot=explanation, is_variant=False, variant_id=None)


class ReviewTests(unittest.TestCase):
    def run_review(self, rows, db_rows, status='SUBMITTED', verified_rows=()):
        calls = []

        class Cursor:
            def execute(self, query, params):
                calls.append((query, params))

            def fetchone(self):
                return {'status': status, 'user_id': 'review-user'}

            def fetchall(self):
                if 'verified_questions' in calls[-1][0]:
                    return verified_rows
                return db_rows if 'completed_questions' in calls[-1][0] else rows

        @contextmanager
        def cursor():
            yield Cursor()

        with patch.object(route, 'get_db_cursor', side_effect=cursor) as connection:
            result = route.get_assessment_review('attempt', user={'id': 'review-user'})
            self.assertEqual(connection.call_count, 1)
        return result['review'], calls

    def test_batch_preserves_answers_and_explanation_precedence(self):
        first = response(1, json.dumps(dict(id='11', text='Question one', options=['one','two','three','four'])), {'solution': 'Original snapshot explanation.'})
        variant = response(2, dict(id=12, text='Variant question', question_type='NUMERICAL_VALUE', options=[]), {'solution': 'Variant-specific explanation that is longer than the base solution.'})
        variant.update(numerical_entered=0, correct_answer_snapshot=json.dumps({'numerical_target': 0}), is_variant=True, variant_id=7)
        missing = response(3, dict(id=999, text='Missing base record', options=[]), 'Snapshot retained when base is missing.')
        review, calls = self.run_review([first,variant,missing], [
            dict(id=11, question_uid='q1', concise_explanation='Concise saved explanation.', solution_text_latex='Longer base explanation here.', explanation=None),
            dict(id=12, question_uid='q2', concise_explanation=None, solution_text_latex='Short base.', explanation=None)])
        self.assertEqual(len(calls), 4)
        self.assertIn('ANY', calls[2][0])
        self.assertEqual(set(calls[2][1][0]), {11,12,999})
        self.assertEqual(review[0]['explanation'], 'Original snapshot explanation.')
        self.assertTrue(review[0]['correct_answer'].startswith('B'))
        self.assertEqual(review[1]['correct_answer'], '0')
        self.assertEqual(review[1]['user_response'], '0')
        self.assertEqual(review[1]['variant_id'], 7)
        self.assertIn('Variant-specific', review[1]['explanation'])
        self.assertIn('Snapshot retained', review[2]['explanation'])

    def test_no_base_ids_needs_no_lookup(self):
        row = response(1, dict(text='Standalone variant', options=[]), 'Standalone snapshot explanation.')
        row['is_variant'] = True
        review, calls = self.run_review([row], [])
        self.assertEqual(len(calls), 2)
        self.assertIn('Standalone snapshot', review[0]['explanation'])

    def test_corrected_verified_solution_beats_long_snapshot_and_concise_cache(self):
        row = response(1, dict(id=11, text='Question', options=['one','two']), 'Old snapshot explanation that is much longer than the correction.')
        verified = dict(question_uid='q1', question_text_latex='Question', options=['one','two'], question_type='SINGLE_CHOICE', correct_option='2', solution_text_latex='Correct proof: $x=2$.')
        review, _ = self.run_review([row], [dict(id=11, concise_explanation='Stale generic cache.')], verified_rows=[verified])
        self.assertEqual(review[0]['explanation'], verified['solution_text_latex'])

    def test_changed_question_key_options_diagram_or_variant_keeps_snapshot(self):
        snapshot = dict(id=11, text='Question', options=['one','two'])
        verified = dict(question_uid='q1', question_text_latex='Question', options=['one','two'], question_type='SINGLE_CHOICE', correct_option='B', solution_text_latex='Base proof must not leak.')
        for change in (dict(question_text_latex='Changed question'), dict(correct_option='A'), dict(options=['two','one']), dict(diagram_s3_key='different.png')):
            with self.subTest(change=change):
                row = response(1,snapshot,'Original attempt proof.')
                review,_=self.run_review([row],[],verified_rows=[dict(verified,**change)])
                self.assertEqual(review[0]['explanation'],'Original attempt proof.')
        row=response(1,snapshot,'Variant proof.');row['is_variant']=True
        review,_=self.run_review([row],[dict(id=11,concise_explanation='Wrong base cache.')],verified_rows=[verified])
        self.assertEqual(review[0]['explanation'],'Variant proof.')

    def test_missing_proof_is_honest_and_sanitizer_preserves_math(self):
        self.assertIn('not available',route.sanitize_latex_explanation(None))
        self.assertNotIn('verified',route.sanitize_latex_explanation('Standard JEE Main textbook derivation.'))
        proof=r'$h\nu=\mathbf{p}\cdot\hat{n}$'+'\n\n'+r'$$\begin{aligned}x&=1\\y&=2\end{aligned}$$'
        self.assertEqual(route.sanitize_latex_explanation(proof),proof)

    def test_numerical_zero_is_a_matching_answer(self):
        question=dict(question_text_latex='Question',options=[],question_type='NUMERICAL',numerical_target=0,solution_text_latex='Zero proof.')
        self.assertEqual(route.matching_saved_solution(question,dict(text='Question',options=[]),dict(numerical_target=0)), 'Zero proof.')

    def test_legacy_list_markup_matches_the_same_stem(self):
        question=dict(question_text_latex='Compare:\n(a) $x$\n(b) $y$',options=['one','two'],question_type='SINGLE_CHOICE',correct_option='B',solution_text_latex='Correct list proof.')
        snapshot=dict(text='Compare:\nbegin{enumerate}\n  item[(a)] $x$\n  item[(b)] $y$\n\\end{enumerate}',options=['one','two'])
        self.assertEqual(route.matching_saved_solution(question,snapshot,dict(correct_option='2')),'Correct list proof.')

    def test_review_still_rejects_unsubmitted_attempt(self):
        with self.assertRaises(HTTPException) as error:
            self.run_review([], [], status='IN_PROGRESS')
        self.assertEqual(error.exception.status_code, 403)


if __name__ == '__main__':
    unittest.main()
