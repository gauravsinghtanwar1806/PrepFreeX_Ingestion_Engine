from collections import Counter
from contextlib import contextmanager
from datetime import datetime,timedelta,timezone
from unittest.mock import patch
import json
import pytest
from fastapi import HTTPException
from engines.assessment import jee_main as j
from apps.api.routes import assessment_engine as api

def pool():
    rows=[]
    for subject,prefix in zip(j.SUBJECTS,('PHYS','CHEM','MATH')):
        for i in range(50):
            numerical=i>=35
            rows.append(dict(question_uid=f'{subject}_{i}',subject=subject,unit_code=f'{prefix}_U01',primary_topic_code=f'{prefix}_U01_T01',question_text_latex=f'{subject} problem {i}',question_type='NUMERICAL' if numerical else 'SINGLE_CHOICE',options=[] if numerical else ['one','two','three','four'],correct_option=None if numerical else 'B',numerical_target=i-35 if numerical else None,solution_text_latex='Worked solution.',difficulty_tier='MEDIUM',has_diagram=False,diagram_s3_key=None))
    return rows

def test_exact_sections_seeded_uniqueness_and_zero():
    rows=pool();rows.append(dict(rows[0],question_uid='duplicate'))
    a=j.allocate(rows,seed=42);b=j.allocate(rows,seed=42)
    assert [r['question_uid'] for r in a]==[r['question_uid'] for r in b]
    assert len({j.identity(r) for r in a})==75
    assert Counter((r['subject'],j.section(r)) for r in a)==Counter({(s,k):n for s in j.SUBJECTS for k,n in [('A',20),('B',5)]})
    for start in (0,25,50):assert [j.section(r) for r in a[start:start+25]]==['A']*20+['B']*5
    assert j.section(dict(rows[35],numerical_target=0))=='B'
    assert j.section(dict(rows[35],numerical_target=1.5)) is None

def test_shortage_cannot_be_backfilled_with_mcqs():
    with pytest.raises(ValueError,match='need 5'):
        j.allocate([r for r in pool() if r['question_type']=='SINGLE_CHOICE'])

def test_deleted_syllabus_and_bad_keys_are_excluded():
    row=pool()[0]
    assert not j.in_syllabus(dict(row,unit_code='CHEM_U25'))
    assert not j.in_syllabus(dict(row,primary_topic_code='MATH_U11_T04'))
    assert not j.in_syllabus(dict(row,question_text_latex='Find the radioactive half-life.'))
    assert j.section(dict(row,question_type='MULTIPLE_CHOICE')) is None
    assert j.section(dict(row,correct_option='E')) is None
    assert j.in_syllabus(dict(row,unit_code='PHYS_U20',primary_topic_code='PHYS_U20_T01',question_text_latex='A Vernier caliper reading'))
    assert j.in_syllabus(dict(row,subject='CHEMISTRY',unit_code='CHEM_U09',primary_topic_code='CHEM_U09_T03',question_text_latex='The half-life of a first-order chemical reaction'))
    assert j.recent_year(dict(row,source_year=2015,source_pdf='2024 PYQ book.pdf')) is None

def cursor_for(attempt,response):
    class Cursor:
        def __init__(self):self.calls=[];self.stage=0
        def execute(self,sql,params):self.calls.append((sql,params))
        def fetchone(self):return attempt if 'assessment_attempts' in self.calls[-1][0] else response
    cur=Cursor()
    @contextmanager
    def connection():yield cur
    return cur,connection

def test_partial_review_toggle_does_not_erase_answer_and_zero_is_saved():
    att=dict(user_id='u',status='IN_PROGRESS',server_deadline=datetime.now(timezone.utc)+timedelta(hours=1))
    response=dict(id=9,question_snapshot=dict(question_type='NUMERICAL',exam_profile=j.PROFILE_ID))
    cur,connection=cursor_for(att,response)
    with patch.object(api,'get_db_cursor',connection):
        api.save_response('attempt','q',api.SaveResponseRequest(is_marked_review=True),user={'id':'u'})
        assert 'numerical_entered =' not in cur.calls[-1][0]
        api.save_response('attempt','q',api.SaveResponseRequest(numerical_entered=0),user={'id':'u'})
        assert 'numerical_entered = %s' in cur.calls[-1][0] and cur.calls[-1][1][1]==0
        with pytest.raises(HTTPException) as e:api.save_response('attempt','q',api.SaveResponseRequest(numerical_entered=0.1),user={'id':'u'})
        assert e.value.status_code==422
        response['question_snapshot']={'question_type':'SINGLE_CHOICE'}
        api.save_response('attempt','q',api.SaveResponseRequest(selected_option=' b '),user={'id':'u'})
        assert cur.calls[-1][1][1]=='B'

def test_owner_deadline_and_idempotent_submission():
    att=dict(user_id='u',status='IN_PROGRESS',server_deadline=datetime.now(timezone.utc)-timedelta(seconds=1))
    cur,connection=cursor_for(att,{})
    with patch.object(api,'get_db_cursor',connection):
        with pytest.raises(HTTPException) as e:api.save_response('attempt','q',api.SaveResponseRequest(),user={'id':'other'})
        assert e.value.status_code==404
        with pytest.raises(HTTPException) as e:api.save_response('attempt','q',api.SaveResponseRequest(),user={'id':'u'})
        assert e.value.status_code==409
    att.update(status='SUBMITTED',total_score=42,max_marks=300)
    with patch.object(api,'get_db_cursor',connection):
        assert api.submit_assessment('attempt',user={'id':'u'})['total_score']==42

def test_marked_answers_and_exact_numerical_scoring():
    att=dict(user_id='u',status='IN_PROGRESS',max_marks=12,total_questions=3)
    rows=[dict(id=1,question_snapshot={'question_type':'NUMERICAL','exam_profile':j.PROFILE_ID},correct_answer_snapshot={'numerical_target':0},numerical_entered=0,selected_option=None,is_marked_review=True),dict(id=2,question_snapshot={'question_type':'NUMERICAL','exam_profile':j.PROFILE_ID},correct_answer_snapshot={'numerical_target':10},numerical_entered=10.01,selected_option=None,is_marked_review=False),dict(id=3,question_snapshot={'question_type':'SINGLE_CHOICE'},correct_answer_snapshot={'correct_option':'B'},numerical_entered=None,selected_option='B',is_marked_review=True)]
    class Cursor:
        def execute(self,*args):pass
        def fetchone(self):return att
        def fetchall(self):return rows
        def executemany(self,*args):pass
    @contextmanager
    def connection():yield Cursor()
    with patch.object(api,'get_db_cursor',connection):
        score=api.submit_assessment('attempt',user={'id':'u'})
    assert score['total_score']==7 and score['correct_questions']==2 and score['incorrect_questions']==1

def test_creation_saves_fixed_75_question_snapshots_without_variants():
    from fastapi import BackgroundTasks
    rows=[dict(row,id=i,chapter_name='Core',explanation={}) for i,row in enumerate(pool(),1)]
    class Cursor:
        def __init__(self):self.sql='';self.records=[];self.attempt=None
        def execute(self,sql,params):
            self.sql=sql
            if 'INSERT INTO public.assessment_attempts' in sql:self.attempt=params
        def fetchall(self):return rows if 'FROM public.verified_questions' in self.sql else []
        def executemany(self,sql,records):self.records=records
    cursor=Cursor()
    @contextmanager
    def connection():yield cursor
    with patch.object(api,'get_db_cursor',connection),patch.object(j,'load_candidates',return_value=rows),patch.object(api,'fast_mutate_question') as mutate:
        result=api.create_assessment(api.CreateAssessmentRequest(assessment_type='Full-length Mock',subject='PHYSICS',generate_variants=True),BackgroundTasks(),user={'id':'u'})
    assert result['total_questions']==75 and result['duration_minutes']==180
    assert len(cursor.records)==75 and not mutate.called
    for i,record in enumerate(cursor.records):
        snapshot=json.loads(record[3]);answer=json.loads(record[4])
        assert snapshot['exam_profile']==j.PROFILE_ID and snapshot['subject_question_number']==i%25+1
        assert record[6] is False
        if snapshot['section']=='B':assert answer['correct_option'] is None and answer['numerical_tolerance']==0

def test_expired_attempt_is_finalized_when_resumed():
    att=dict(user_id='u',status='IN_PROGRESS',server_deadline=datetime.now(timezone.utc)-timedelta(seconds=1),attempt_id='attempt',title='Mock',total_questions=75,duration_seconds=10800)
    _,connection=cursor_for(att,{})
    with patch.object(api,'get_db_cursor',connection),patch.object(api,'submit_assessment') as submit:
        status=api.get_assessment_status('attempt',user={'id':'u'})
    submit.assert_called_once_with('attempt',{'id':'u'})
    assert status['status']=='SUBMITTED' and status['remaining_seconds']==0

def test_blueprint_advertises_the_actual_jee_main_marking():
    blueprint=api.get_blueprints()['full_length_mock']
    assert blueprint['duration_minutes']==180 and blueprint['total_questions']==75 and blueprint['total_marks']==300
    assert all(s['mcq']==20 and s['numerical']==5 for s in blueprint['subjects'])
    assert blueprint['marking']==dict(correct=4,incorrect_mcq=-1,incorrect_numerical=-1,unanswered=0)
