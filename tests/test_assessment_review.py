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
    def run_review(self, rows, db_rows, status='SUBMITTED'):
        calls = []

        class Cursor:
            def execute(self, query, params):
                calls.append((query, params))

            def fetchone(self):
                return {'status': status}

            def fetchall(self):
                return db_rows if 'completed_questions' in calls[-1][0] else rows

        @contextmanager
        def cursor():
            yield Cursor()

        with patch.object(route, 'get_db_cursor', side_effect=cursor) as connection:
            result = route.get_assessment_review('attempt', user={})
            self.assertEqual(connection.call_count, 1)
        return result['review'], calls

    def test_batch_preserves_answers_and_explanation_precedence(self):
        first = response(1, json.dumps(dict(id='11', text='Question one', options=['one','two','three','four'])), {'solution': 'Original snapshot explanation.'})
        variant = response(2, dict(id=12, text='Variant question', question_type='NUMERICAL_VALUE', options=[]), {'solution': 'Variant-specific explanation that is longer than the base solution.'})
        variant.update(numerical_entered=0, correct_answer_snapshot=json.dumps({'numerical_target': 0}), is_variant=True, variant_id=7)
        missing = response(3, dict(id=999, text='Missing base record', options=[]), 'Snapshot retained when base is missing.')
        review, calls = self.run_review([first,variant,missing], [
            dict(id=11, concise_explanation='Concise saved explanation.', solution_text_latex='Longer base explanation here.', explanation=None),
            dict(id=12, concise_explanation=None, solution_text_latex='Short base.', explanation=None)])
        self.assertEqual(len(calls), 3)
        self.assertIn('ANY', calls[-1][0])
        self.assertEqual(set(calls[-1][1][0]), {11,12,999})
        self.assertEqual(review[0]['explanation'], 'Concise saved explanation.')
        self.assertTrue(review[0]['correct_answer'].startswith('B'))
        self.assertEqual(review[1]['correct_answer'], '0')
        self.assertEqual(review[1]['user_response'], '0')
        self.assertEqual(review[1]['variant_id'], 7)
        self.assertIn('Variant-specific', review[1]['explanation'])
        self.assertIn('Snapshot retained', review[2]['explanation'])

    def test_no_base_ids_needs_no_lookup(self):
        review, calls = self.run_review([response(1, dict(text='Standalone variant', options=[]), 'Standalone snapshot explanation.')], [])
        self.assertEqual(len(calls), 2)
        self.assertIn('Standalone snapshot', review[0]['explanation'])

    def test_review_still_rejects_unsubmitted_attempt(self):
        with self.assertRaises(HTTPException) as error:
            self.run_review([], [], status='IN_PROGRESS')
        self.assertEqual(error.exception.status_code, 403)


if __name__ == '__main__':
    unittest.main()
