"""
2-Pass (+ tie-breaker) Groq taxonomy re-tagger for Abhinash's merged questions
in public.verified_questions, mapping every question to canonical PrepFreeX
syllabus_units and chapter_topics.
"""
import json
import os
import re
import time
from collections import defaultdict
import requests
import psycopg

from engines.shared.config import settings
import scripts.ingest_2024_chapters as base24

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
CHECKPOINT_PATH = "scripts/abhinash_retag_checkpoint.jsonl"
PASS1_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]
PASS2_MODELS = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]


def call_groq_classify(
    batch: list[tuple],
    subject: str,
    topic_menu: str,
    valid_topics: dict[str, tuple[str, str, str]],
    pass_models: list[str],
    key_pool: base24.KeyScheduler,
    tie_hint: dict[int, tuple[str, str]] | None = None,
) -> dict[int, str]:
    items_txt = []
    for qid, stem, cur_ch, cur_sub in batch:
        hint = f" | Candidates: {tie_hint[qid][0]} vs {tie_hint[qid][1]}" if tie_hint and qid in tie_hint else ""
        items_txt.append(f"ID={qid} [Old={cur_ch}/{cur_sub}{hint}]\n{(stem or '')[:350]}")

    prompt = (
        f"You are a strict JEE Main {subject} syllabus classifier.\n"
        f"Pick the single best canonical `topic_code` from the allowed list below for each question.\n"
        f"ALLOWED TOPICS ({subject}):\n{topic_menu}\n\n"
        f"QUESTIONS:\n" + "\n---\n".join(items_txt) + "\n\n"
        f'Return ONLY valid JSON: {{"results": [{{"id": 123, "topic_code": "CODE"}}]}}'
    )

    for attempt in range(25):
        api_key, model = key_pool.acquire(pass_models)
        try:
            resp = requests.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": model,
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.0,
                    "max_tokens": 600,
                },
                timeout=45,
            )
            if resp.status_code == 200:
                content = resp.json()["choices"][0]["message"]["content"] or ""
                m = re.search(r"\{[\s\S]*\}", content)
                if not m:
                    continue
                parsed = json.loads(m.group(0))
                out = {}
                for item in parsed.get("results", []):
                    qid = int(item["id"])
                    tc = str(item.get("topic_code", "")).strip().upper()
                    if tc in valid_topics:
                        out[qid] = tc
                if out:
                    return out
            elif resp.status_code in (429, 500, 502, 503):
                err_msg = resp.json().get("error", {}).get("message", "")
                m_time = re.search(r"Please try again in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s", err_msg)
                if m_time:
                    h_s = int(m_time.group(1) or 0) * 3600
                    m_s = int(m_time.group(2) or 0) * 60
                    s_s = float(m_time.group(3) or 0)
                    wait_s = min(h_s + m_s + s_s + 2.0, 1800.0)
                elif "tokens per day" in err_msg.lower() or "requests per day" in err_msg.lower():
                    wait_s = 600.0
                else:
                    wait_s = 8.0 + attempt * 2.0
                print(f"  [GROQ {resp.status_code}] {model} ...{api_key[-4:]} cooling {wait_s:.0f}s", flush=True)
                key_pool.mark_rate_limited(api_key, model, wait_s)
            elif resp.status_code == 401:
                for mm in set(PASS1_MODELS + PASS2_MODELS):
                    key_pool.mark_rate_limited(api_key, mm, 86400.0)
            else:
                break
        except Exception:
            time.sleep(1.0 + attempt)
    return {}


def main():
    with psycopg.connect(settings.database_url) as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT ct.topic_code, ct.unit_code, su.unit_title, ct.topic_name, UPPER(ct.subject)
                FROM public.chapter_topics ct
                JOIN public.syllabus_units su ON su.unit_code = ct.unit_code
                WHERE ct.active = true
                ORDER BY ct.subject, ct.unit_code, ct.topic_number
            """)
            topics_by_subj: dict[str, dict[str, tuple[str, str, str]]] = defaultdict(dict)
            menus: dict[str, list[str]] = defaultdict(list)
            for tc, uc, utitle, tname, subj in cur.fetchall():
                topics_by_subj[subj][tc] = (uc, utitle, tname)
                menus[subj].append(f"{tc}: {tname[:50]}")

            cur.execute("""
                SELECT id, UPPER(subject), question_text_latex, chapter_name, subtopic_title
                FROM public.verified_questions
                WHERE verified_by = 'Abhinash'
                ORDER BY subject, id
            """)
            rows = cur.fetchall()

    print(f"Loaded {len(rows)} Abhinash questions for 2-pass Groq canonical re-tagging.", flush=True)

    # Load active Groq keys
    raw_keys = list(settings.groq_api_keys)
    keys = []
    for k in raw_keys:
        try:
            r = requests.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {k}"},
                json={"model": PASS1_MODELS[0], "messages": [{"role": "user", "content": "hi"}], "max_tokens": 1},
                timeout=10,
            )
            if r.status_code != 401:
                keys.append(k)
        except Exception:
            pass
    print(f"Active Groq keys: {len(keys)}/{len(raw_keys)}", flush=True)
    key_pool = base24.KeyScheduler(keys, min_interval_per_key=10.0)

    done_map: dict[int, dict] = {}
    if os.path.exists(CHECKPOINT_PATH):
        with open(CHECKPOINT_PATH, "r", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    rec = json.loads(line)
                    done_map[rec["id"]] = rec

    by_subj = defaultdict(list)
    for qid, subj, stem, ch, sub in rows:
        if qid not in done_map:
            by_subj[subj].append((qid, stem, ch, sub))

    remaining = sum(len(v) for v in by_subj.values())
    print(f"Already checkpointed: {len(done_map)} | Remaining: {remaining}", flush=True)

    BATCH_SIZE = 8
    start_t = time.time()

    with open(CHECKPOINT_PATH, "a", encoding="utf-8") as ck_f:
        while len(done_map) < len(rows):
            progressed_round = False
            for subj, srows_all in by_subj.items():
                srows = [r for r in srows_all if r[0] not in done_map]
                if not srows:
                    continue
                valid_topics = topics_by_subj[subj]
                menu_txt = "\n".join(menus[subj])
                for i in range(0, len(srows), BATCH_SIZE):
                    batch = srows[i : i + BATCH_SIZE]
                    r1 = call_groq_classify(batch, subj, menu_txt, valid_topics, PASS1_MODELS, key_pool)
                    r2 = call_groq_classify(batch, subj, menu_txt, valid_topics, PASS2_MODELS, key_pool)

                    disagreed = []
                    tie_hint = {}
                    for item in batch:
                        qid = item[0]
                        c1 = r1.get(qid)
                        c2 = r2.get(qid)
                        if c1 and c2 and c1 != c2:
                            disagreed.append(item)
                            tie_hint[qid] = (c1, c2)

                    r3 = {}
                    if disagreed:
                        r3 = call_groq_classify(disagreed, subj, menu_txt, valid_topics, PASS1_MODELS, key_pool, tie_hint=tie_hint)

                    updates = []
                    for item in batch:
                        qid = item[0]
                        c1 = r1.get(qid)
                        c2 = r2.get(qid)
                        if not (c1 and c2):
                            continue
                        final_tc = r3.get(qid) if qid in tie_hint else c1
                        if not final_tc or final_tc not in valid_topics:
                            continue
                        uc, utitle, tname = valid_topics[final_tc]
                        rec = {"id": qid, "subj": subj, "unit_code": uc, "chapter_name": utitle, "topic_code": final_tc, "topic_name": tname, "p1": c1, "p2": c2, "p3": r3.get(qid)}
                        ck_f.write(json.dumps(rec) + "\n")
                        done_map[qid] = rec
                        updates.append((uc, utitle, final_tc, tname, qid))

                    ck_f.flush()
                    if updates:
                        progressed_round = True
                        with psycopg.connect(settings.database_url) as conn:
                            with conn.cursor() as cur:
                                cur.executemany("""
                                    UPDATE public.verified_questions
                                    SET unit_code = %s,
                                        chapter_name = %s,
                                        primary_topic_code = %s,
                                        subtopic_title = %s,
                                        updated_at = NOW()
                                    WHERE id = %s
                                """, updates)
                            conn.commit()
                    print(f"  [RETAG] {subj} +{len(updates)} | Total done={len(done_map)}/{len(rows)} | {(time.time()-start_t)/60:.1f}m", flush=True)
            if not progressed_round:
                time.sleep(10)

    # Ensure all checkpointed rows are applied in DB
    all_updates = [
        (rec["unit_code"], rec["chapter_name"], rec["topic_code"], rec["topic_name"], rec["id"])
        for rec in done_map.values()
    ]
    if all_updates:
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                cur.executemany("""
                    UPDATE public.verified_questions
                    SET unit_code = %s,
                        chapter_name = %s,
                        primary_topic_code = %s,
                        subtopic_title = %s,
                        updated_at = NOW()
                    WHERE id = %s
                """, all_updates)
            conn.commit()
    print(f"=== RE-TAGGING COMPLETE: {len(all_updates)}/{len(rows)} Abhinash rows updated ===", flush=True)


if __name__ == "__main__":
    main()
