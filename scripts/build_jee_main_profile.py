"""Build a versioned, read-only 2024-26 PYQ frequency reference; never modify question rows."""
from collections import Counter,defaultdict
from datetime import datetime,timezone
import hashlib
import json
from pathlib import Path
from apps.api.db import get_db_cursor
from engines.assessment import jee_main as j

def build(rows,excluded):
    subjects={}
    for subject in j.SUBJECTS:
        counts=defaultdict(Counter);topics=defaultdict(lambda:defaultdict(Counter));difficulty=defaultdict(Counter);seen=set()
        for row in rows:
            year=row.get('source_year')
            if row['subject']!=subject or year not in (2024,2025,2026) or not j.in_syllabus(row):continue
            key=(year,row.get('nta_question_id') or j.identity(row))
            if key in seen:continue
            seen.add(key);unit=j.syllabus_unit(row);topic=row['primary_topic_code']
            counts[year][unit]+=1;topics[year][unit][topic]+=1;difficulty[year][row.get('difficulty_tier') or 'MEDIUM']+=1
        if not counts:raise ValueError('No recent reference PYQs for '+subject)
        weights=Counter();topic_weights=defaultdict(Counter);difficulty_weights=Counter()
        for year,units in counts.items():
            total=sum(units.values())
            for unit,n in units.items():
                weights[unit]+=n/total/len(counts)
                for topic,k in topics[year][unit].items():topic_weights[unit][topic]+=k/total/len(counts)
            for tier,n in difficulty[year].items():difficulty_weights[tier]+=n/total/len(counts)
        subjects[subject]=dict(unit_weights=dict(weights),topic_weights={u:dict(ts) for u,ts in topic_weights.items()},difficulty_weights=dict(difficulty_weights),reference_counts_by_year={str(y):sum(c.values()) for y,c in counts.items()})
    return dict(profile_id=j.PROFILE_ID,exam_year=2027,reference_years=[2024,2025,2026],generated_at=datetime.now(timezone.utc).isoformat(),weightage_status='partial_tagged_corpus_estimate',difficulty_status='uncalibrated_existing_tags',limitation='NTA specifies no fixed chapter quotas. Year-normalised frequencies reflect only the available tagged PYQs, not all shifts. Difficulty labels are not empirically calibrated. Mixed legacy syllabus topics use conservative exclusions; future retagging is required for exact item-level syllabus alignment.',sources=dict(bulletin='https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2026/10/202610241890224107.pdf',syllabus='https://cdnbbsr.s3waas.gov.in/s3f8e59f4b2fe7c5705bf878bbd494ccdf/uploads/2026/10/20261024683680768.pdf'),subjects=subjects,excluded_question_uids=sorted(excluded))

if __name__=='__main__':
    with get_db_cursor() as c:
        c.execute("""SELECT q.question_uid,q.subject,q.unit_code,q.primary_topic_code,q.question_text_latex,q.options,q.diagram_s3_key,q.source_year,q.nta_question_id,q.difficulty_tier
            FROM public.completed_questions q JOIN public.chapter_topics t ON t.topic_code=q.primary_topic_code AND t.unit_code=q.unit_code AND t.active
            WHERE q.source_year BETWEEN 2024 AND 2026 AND NOT COALESCE(q.is_synthetic,false)""")
        rows=c.fetchall()
    audit=Path('data/cache/verified_solution_audit_20261209/final_report.json')
    excluded=set(json.loads(j.PROFILE_PATH.read_text(encoding='utf-8'))['excluded_question_uids']) if j.PROFILE_PATH.exists() else set()
    if audit.exists():excluded.update(x['question']['question_uid'] for x in json.loads(audit.read_text(encoding='utf-8'))['exceptions'])
    result=build(rows,excluded)
    assert all(abs(sum(s['unit_weights'].values())-1)<1e-9 for s in result['subjects'].values())
    result['reference_version']=hashlib.sha256(json.dumps(result['subjects'],sort_keys=True).encode()).hexdigest()[:12]
    j.PROFILE_PATH.parent.mkdir(exist_ok=True,parents=True)
    j.PROFILE_PATH.write_text(json.dumps(result,indent=2),encoding='utf-8')
    print(json.dumps({s:v['reference_counts_by_year'] for s,v in result['subjects'].items()}))
