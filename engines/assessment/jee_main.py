"""JEE Main Paper 1 allocation: exact sections, current syllabus, recent-PYQ weights."""
from collections import Counter
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import random
import re

PROFILE_PATH = Path(__file__).resolve().parents[2] / 'data/reference/jee_main_2027.json'
SUBJECTS = ('PHYSICS', 'CHEMISTRY', 'MATHEMATICS')
PROFILE_ID = 'jee_main_2027'
DELETED_UNITS = {'CHEM_U02','CHEM_U10','CHEM_U12','CHEM_U13','CHEM_U14','CHEM_U18','CHEM_U25','CHEM_U27','MATH_U15'}
DELETED_TOPICS = {'MATH_U05_T01','MATH_U11_T04','MATH_U12_T04','MATH_U16_T02','PHYS_U17_T04'}
DELETED_CONTENT = re.compile(r'\b(?:mathematical induction|Rolle.?s|Lagrange.?s mean value|scalar triple|vector triple|equation of (?:the )?plane|radioactiv\w*|Davisson|Doppler|cyclotron|transistor|amplitude modulation|frequency modulation|number of spheres|troposphere|stratosphere|mesosphere|thermosphere|exosphere)\b',re.I)


@lru_cache(maxsize=1)
def profile():
    return json.loads(PROFILE_PATH.read_text(encoding='utf-8'))


def syllabus_unit(row):
    return 'MATH_U07' if row['unit_code']=='MATH_U16' else row['unit_code']


def in_syllabus(row):
    if row.get('unit_code') in DELETED_UNITS or row.get('primary_topic_code') in DELETED_TOPICS:
        return False
    stem=row.get('question_text_latex') or ''
    if DELETED_CONTENT.search(stem):
        return False
    if row.get('subject')=='PHYSICS' and re.search(r'half.life|decay constant',stem,re.I):
        return False
    if row.get('unit_code')=='PHYS_U20' and not re.search(r'caliper|screw gauge|pendulum|modulus|surface tension|meter bridge|metre bridge|ohm|galvanometer|voltmeter|ammeter|focal length|resonance tube|experiment|measurement',stem,re.I):
        return False
    # shortcut: legacy p-block topics mix retained trends with deleted compound chemistry; admit explicit trend questions only until retagged.
    if row.get('unit_code')=='CHEM_U15':
        return bool(re.search(r'electronic configuration|ionization|ionisation|atomic radi|periodic trend|oxidation state',stem,re.I))
    return bool(row.get('unit_code') and row.get('primary_topic_code'))


def section(row):
    kind=str(row.get('question_type') or '').upper()
    if kind in ('NUMERICAL','NUMERICAL_VALUE'):
        target=row.get('numerical_target')
        if target is not None and math.isfinite(float(target)) and float(target).is_integer():
            return 'B'
        return None
    options=row.get('options') or []
    if isinstance(options,str):
        try:options=json.loads(options)
        except ValueError:return None
    if kind not in ('SINGLE_CHOICE','MCQ_SINGLE') or not isinstance(options,list) or len(options)!=4:
        return None
    if str(row.get('correct_option') or '').upper() not in ('A','B','C','D','1','2','3','4'):
        return None
    if any(not (isinstance(o,str) and o.strip() or isinstance(o,dict) and (str(o.get('text') or '').strip() or o.get('image_s3_key'))) for o in options):
        return None
    return 'A'


def identity(row):
    stem=re.sub(r'\s+',' ',row['question_text_latex']).strip().casefold()
    options=row.get('options') or []
    if isinstance(options,str):options=json.loads(options)
    choices=sorted((str(o.get('text') or '')+'|'+str(o.get('image_s3_key') or '') if isinstance(o,dict) else str(o)).strip().casefold() for o in options)
    return hashlib.sha256(json.dumps([stem,row.get('diagram_s3_key'),choices]).encode()).hexdigest()


def recent_year(row):
    if row.get('source_year') is not None:
        return row['source_year'] if row['source_year'] in (2024,2025,2026) else None
    match=re.search(r'(?<!\d)(202[456])(?!\d)',row.get('source_pdf') or '')
    return int(match[1]) if match else None


def load_candidates(cur):
    cur.execute("""SELECT DISTINCT ON(v.question_uid)
        v.id,v.question_uid,v.subject,v.unit_code,v.chapter_name,v.primary_topic_code,
        v.question_type,v.question_text_latex,v.options,v.correct_option,v.numerical_target,
        v.solution_text_latex,v.has_diagram,v.diagram_s3_key,v.difficulty_tier,v.source_pdf,
        c.source_year,COALESCE(c.explanation,'{}'::jsonb) AS explanation
        FROM public.verified_questions v
        JOIN public.chapter_topics t ON t.topic_code=v.primary_topic_code AND t.unit_code=v.unit_code AND t.active
        LEFT JOIN public.completed_questions c ON c.question_uid=v.question_uid
        WHERE v.subject IN ('PHYSICS','CHEMISTRY','MATHEMATICS')
          AND (c.id IS NULL OR c.assessment_status='ELIGIBLE')
          AND NULLIF(btrim(v.solution_text_latex),'') IS NOT NULL
          AND (NOT COALESCE(v.has_diagram,false) OR v.diagram_s3_key LIKE 'question-assets/%%')
        ORDER BY v.question_uid,c.id""")
    return cur.fetchall()


def allocate(rows,seen=(),seed=None):
    reference=profile();blocked=set(reference['excluded_question_uids']);rng=random.Random(seed)
    pool=[];fingerprints=set()
    for row in rows:
        if row['question_uid'] in blocked or not in_syllabus(row) or not section(row):continue
        if re.search(r'governing physical and mathematical|canonical equation|official NTA key|source review|Standard JEE Main textbook|Step-by-step verified derivation|Confirms the verified solution key|worked solution is not available',row['solution_text_latex'],re.I):continue
        fingerprint=identity(row)
        if fingerprint in fingerprints:continue
        fingerprints.add(fingerprint);pool.append(row)
    selected=[];seen=set(seen)
    for subject in SUBJECTS:
        candidates=[r for r in pool if r['subject']==subject]
        ref=reference['subjects'][subject]
        available_units=sorted({syllabus_unit(r) for r in candidates})
        weights={u:ref['unit_weights'].get(u,0.0) for u in available_units}
        if not sum(weights.values()):weights={u:1 for u in available_units}
        total=sum(weights.values());unit_counts=Counter();topic_counts=Counter();difficulty_counts=Counter();chosen=[]
        for kind,count in (('B',5),('A',20)):
            eligible=[r for r in candidates if section(r)==kind]
            if len(eligible)<count:raise ValueError(f'{subject}: need {count} verified Section {kind} questions; only {len(eligible)} eligible. No incomplete mock was created.')
            for _ in range(count):
                units={syllabus_unit(r) for r in eligible}
                unit=max(sorted(units),key=lambda u:(25*weights.get(u,0)/total-unit_counts[u],rng.random()))
                choices=[r for r in eligible if syllabus_unit(r)==unit]
                topic_weights=ref['topic_weights'].get(unit,{})
                topics={r['primary_topic_code'] for r in choices}
                local_weights={t:topic_weights.get(t,0) for t in topics}
                if not sum(local_weights.values()):local_weights={t:1 for t in topics}
                topic_total=sum(local_weights.values())
                target=25*weights.get(unit,0)/total
                topic=max(sorted(topics),key=lambda t:(target*local_weights[t]/topic_total-topic_counts[t],rng.random()))
                choices=[r for r in choices if r['primary_topic_code']==topic]
                row=max(choices,key=lambda r:(r['question_uid'] not in seen, recent_year(r) is not None,25*ref['difficulty_weights'].get(r.get('difficulty_tier') or 'MEDIUM',0)-difficulty_counts[r.get('difficulty_tier') or 'MEDIUM'],rng.random()))
                chosen.append(row);eligible.remove(row);candidates.remove(row)
                unit_counts[unit]+=1;topic_counts[topic]+=1;difficulty_counts[row.get('difficulty_tier') or 'MEDIUM']+=1
        mcq=[r for r in chosen if section(r)=='A'];numeric=[r for r in chosen if section(r)=='B']
        rng.shuffle(mcq);rng.shuffle(numeric);selected.extend(mcq+numeric)
    assert len(selected)==75 and len({identity(r) for r in selected})==75
    return selected
