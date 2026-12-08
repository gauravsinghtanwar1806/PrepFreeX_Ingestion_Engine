"""
Robust Stage 1 + 2-Pass Groq Quality Audit & Cleanup for public.questions.

Stage 1 (Deterministic):
- Cross-unit exact/prefix duplicate check (even if unit_code differs).
- Missing-diagram check: has_diagram=false & no diagram_s3_key & no active question_image_links,
  yet stem references figures/graphs/circuits/structures/above reaction.
- Stripped-math / missing-number patterns (e.g. 'from  to ', '  and .', 'of  is', empty $ $).
- Prose inside math ($...$), nested $, unbalanced braces, raw LaTeX outside math.

Stage 2 (2-Pass Groq Audit):
- Checks every surviving question TWICE using two independent Groq passes
  (Pass 1: openai/gpt-oss-120b, Pass 2: openai/gpt-oss-20b / qwen/qwen3.8-27b).
- Any question flagged BROKEN/INCOMPLETE/DIAGRAM_MISSING/BAD_KATEX by EITHER pass is deleted.
- Checkpoints results to scripts/q_audit_2pass_checkpoint.jsonl for resume safety.
"""

from __future__ import annotations
import os
import sys
import re
import json
import time
import difflib
from collections import defaultdict
import requests
import psycopg

from engines.shared.config import settings
import scripts.ingest_2024_chapters as base24
import scripts.dedup_and_clean_questions_table as dclean

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
CHECKPOINT_PATH = "scripts/q_audit_2pass_checkpoint.jsonl"

PASS1_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]
PASS2_MODELS = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]

DIAGRAM_REFS = (
    "given below", "shown below", "in the figure", "in the given figure",
    "refer to the figure", "see figure", "shown in figure", "as shown in the circuit",
    "circuit diagram", "circuit shown", "graph shows", "plot shown", "plotted below",
    "identify the structure", "structure of compound", "given structure",
    "schematic diagram", "ray diagram", "the following graph", "the given diagram",
    "following figure", "adjacent figure", "given graph", "shown in graph",
    "following circuit", "in the above reaction", "the above reaction",
    "from the figure", "shown in the figure", "figure shows", "diagram shows",
)

STRIPPED_MATH_RE = re.compile(
    r"(?:\bfrom\s{2,}to\b|\bbetween\s{2,}and\b|\bof\s{2,}is\b|\bwith\s{2,}and\b|\s{2,}[.,?])"
)

def deterministic_issue(row, linked_image_qids: set[int]) -> str | None:
    qid, uid, subj, uc, qtype, stem, opts, copt, nt, sol, has_diag, diag_key = row
    if not stem or len(stem.strip()) < 20:
        return "short_stem"

    # Base KaTeX & option checks
    r = dclean.is_broken_or_bad_katex(stem, qtype, opts, copt, nt, bool(has_diag), diag_key)
    if r:
        return r

    # Empty math blocks like $ $ or $$ $$
    if re.search(r"\$\s+\$|\$\$\s+\$\$", stem):
        return "empty_math_block"

    # Stripped inline math/numbers leaving double spaces before punctuation/prepositions
    if STRIPPED_MATH_RE.search(stem):
        return "stripped_math_spaces"

    # Prose inside math
    if base24.has_prose_in_math(stem):
        return "prose_in_math"

    # Missing diagram check when no image exists
    has_img = bool(has_diag) or (bool(diag_key) and diag_key.startswith("question-assets/")) or (qid in linked_image_qids)
    if not has_img:
        low = stem.lower()
        for p in DIAGRAM_REFS:
            if p in low:
                return f"missing_diagram:{p}"

    return None

def audit_batch_groq(batch: list[tuple], pass_models: list[str], key_pool: base24.KeyScheduler) -> dict[int, tuple[bool, str]]:
    """
    Returns {qid: (is_clean, reason)} for each question in batch.
    """
    items_txt = []
    for qid, subj, qtype, stem, opts, copt, nt in batch:
        opts_str = ""
        if qtype != "NUMERICAL":
            ol = opts if isinstance(opts, list) else json.loads(opts or "[]")
            opts_str = " | ".join(
                f"{chr(65+i)}: {(o if isinstance(o, str) else (o.get('text') or o.get('image_s3_key') or ''))[:120]}"
                for i, o in enumerate(ol)
            )
        ans_str = str(nt) if qtype == "NUMERICAL" else str(copt)
        items_txt.append(f"ID={qid} [{subj} {qtype} Ans={ans_str}]\nSTEM: {stem[:700]}\nOPTS: {opts_str}")

    prompt = (
        "You are a strict JEE Main question quality auditor.\n"
        "Check each question below. Mark clean=false if ANY of these apply:\n"
        "1. Missing numbers, missing equations, missing expressions, or stripped blanks (e.g., 'from  to ', 'and .', 'the given reaction/compound' without showing it).\n"
        "2. Requires a missing figure, graph, circuit, or visual diagram.\n"
        "3. Broken/invalid LaTeX or KaTeX syntax, or unreadable garbled OCR.\n"
        "4. Missing/nonsensical options or completely incoherent question.\n"
        "Mark clean=true ONLY if the question is 100% complete, self-contained, and readable.\n\n"
        + "\n---\n".join(items_txt)
        + '\n\nReturn ONLY JSON: {"results": [{"id": 123, "clean": true, "reason": "ok"}]}'
    )

    for attempt in range(20):
        api_key, model = key_pool.acquire(pass_models)
        try:
            resp = requests.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": model,
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.0,
                    "max_tokens": 550,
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
                    out[int(item["id"])] = (bool(item.get("clean", True)), str(item.get("reason", "ok")))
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
                print(f"  [GROQ 429] {model} ...{api_key[-4:]} cooling {wait_s:.0f}s", flush=True)
                key_pool.mark_rate_limited(api_key, model, wait_s)
            elif resp.status_code == 401:
                for mm in set(PASS1_MODELS + PASS2_MODELS):
                    key_pool.mark_rate_limited(api_key, mm, 86400.0)
            elif resp.status_code == 413:
                key_pool.mark_rate_limited(api_key, model, 5.0)
            else:
                break
        except Exception:
            time.sleep(1.0 + attempt)
    return {}

def main():
    mode = "stage1" if "--stage1-only" in sys.argv else ("apply" if "--apply" in sys.argv else "full")

    with psycopg.connect(settings.database_url) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT DISTINCT question_id FROM public.question_image_links WHERE is_active = true")
            linked_image_qids = {r[0] for r in cur.fetchall()}
            cur.execute("""
                SELECT id, question_uid, subject, unit_code, question_type,
                       question_text_latex, options, correct_option, numerical_target,
                       solution_text_latex, has_diagram, diagram_s3_key
                FROM public.questions
                ORDER BY id
            """)
            q_rows = cur.fetchall()

    print(f"Loaded {len(q_rows)} rows from public.questions.")

    # Stage 1: Cross-unit dedup + strict deterministic checks
    seen_norms = set()
    stage1_delete = []
    stage1_reasons = defaultdict(int)
    survivors = []

    for row in q_rows:
        qid = row[0]
        stem = row[5] or ""
        ns = dclean.norm_stem(stem)
        pfx = dclean.norm_prefix(stem)
        if ns in seen_norms or (len(pfx) >= 45 and pfx in seen_norms):
            stage1_delete.append((qid, "cross_unit_duplicate"))
            stage1_reasons["cross_unit_duplicate"] += 1
            continue
        reason = deterministic_issue(row, linked_image_qids)
        if reason:
            stage1_delete.append((qid, reason))
            stage1_reasons[reason.split(":")[0]] += 1
            continue
        seen_norms.add(ns)
        if len(pfx) >= 45:
            seen_norms.add(pfx)
        survivors.append(row)

    print(f"\n=== STAGE 1 SUMMARY ===")
    print(f"Flagged by Stage 1 : {len(stage1_delete)}")
    for k, v in sorted(stage1_reasons.items(), key=lambda x: -x[1]):
        print(f"  - {k}: {v}")
    print(f"Surviving to Stage 2: {len(survivors)}")

    if mode == "stage1":
        if "--delete" in sys.argv and stage1_delete:
            del_ids = [x[0] for x in stage1_delete]
            with psycopg.connect(settings.database_url) as conn:
                with conn.cursor() as cur:
                    cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (del_ids,))
                    print(f"DELETED {cur.rowcount} Stage 1 broken/duplicate rows.")
                conn.commit()
        return

    # Delete Stage 1 issues first before running 2-pass Groq audit
    if stage1_delete:
        del_ids = [x[0] for x in stage1_delete]
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (del_ids,))
                print(f"Deleted {cur.rowcount} Stage 1 broken/duplicate rows before Groq 2-pass audit.", flush=True)
            conn.commit()

    # Load active Groq keys
    raw_keys = list(settings.groq_api_keys)
    keys = []
    for k in raw_keys:
        try:
            r = requests.post(GROQ_URL, headers={"Authorization": f"Bearer {k}"}, json={"model": PASS1_MODELS[0], "messages": [{"role": "user", "content": "hi"}], "max_tokens": 1}, timeout=10)
            if r.status_code != 401:
                keys.append(k)
        except Exception:
            pass
    print(f"Active Groq keys: {len(keys)}/{len(raw_keys)}", flush=True)
    key_pool = base24.KeyScheduler(keys, min_interval_per_key=3.0)

    # Load checkpoint if resuming (skip incomplete no_resp clean=True entries so they get re-audited)
    audited = {}
    if os.path.exists(CHECKPOINT_PATH):
        with open(CHECKPOINT_PATH, "r", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    rec = json.loads(line)
                    if rec.get("clean") and ("no_resp" in str(rec.get("p1")) or "no_resp" in str(rec.get("p2"))):
                        continue
                    audited[rec["id"]] = rec

    # Ensure any previously flagged broken IDs in checkpoint are deleted from DB
    prev_bad_ids = [qid for qid, rec in audited.items() if not rec["clean"]]
    if prev_bad_ids:
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (prev_bad_ids,))
                if cur.rowcount:
                    print(f"Deleted {cur.rowcount} previously flagged rows from checkpoint.", flush=True)
            conn.commit()

    pending = [
        (r[0], r[2], r[4], r[5], r[6], r[7], r[8])
        for r in survivors
        if r[0] not in audited
    ]
    print(f"Already audited in checkpoint: {len(audited)} | Remaining for 2-pass Groq audit: {len(pending)}", flush=True)

    BATCH_SIZE = 10
    start_t = time.time()
    flagged_batch_ids = []

    with open(CHECKPOINT_PATH, "a", encoding="utf-8") as ck_f:
        for i in range(0, len(pending), BATCH_SIZE):
            batch = pending[i : i + BATCH_SIZE]
            res1 = audit_batch_groq(batch, PASS1_MODELS, key_pool)
            res2 = audit_batch_groq(batch, PASS2_MODELS, key_pool)

            for item in batch:
                qid = item[0]
                has1 = qid in res1
                has2 = qid in res2
                c1, r1 = res1.get(qid, (True, "no_resp_p1"))
                c2, r2 = res2.get(qid, (True, "no_resp_p2"))
                both_clean = c1 and c2
                if both_clean and not (has1 and has2):
                    continue
                rec = {"id": qid, "clean": both_clean, "p1": [c1, r1], "p2": [c2, r2]}
                ck_f.write(json.dumps(rec) + "\n")
                audited[qid] = rec
                if not both_clean:
                    flagged_batch_ids.append(qid)

            ck_f.flush()
            if len(flagged_batch_ids) >= 25:
                with psycopg.connect(settings.database_url) as conn:
                    with conn.cursor() as cur:
                        cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (flagged_batch_ids,))
                        print(f"  [DEL] Removed {cur.rowcount} Groq-flagged broken rows (progress {min(i+BATCH_SIZE, len(pending))}/{len(pending)}, {(time.time()-start_t)/60:.1f}m)", flush=True)
                    conn.commit()
                flagged_batch_ids = []

            if ((i // BATCH_SIZE) + 1) % 5 == 0:
                tot_bad = sum(1 for v in audited.values() if not v["clean"])
                print(f"  [PROGRESS] {min(i+BATCH_SIZE, len(pending))}/{len(pending)} audited | Total flagged broken so far: {tot_bad} | Elapsed: {(time.time()-start_t)/60:.1f}m", flush=True)

    if flagged_batch_ids:
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (flagged_batch_ids,))
                print(f"  [DEL] Removed final {cur.rowcount} Groq-flagged broken rows.", flush=True)
            conn.commit()

    tot_clean = sum(1 for v in audited.values() if v["clean"])
    tot_bad = sum(1 for v in audited.values() if not v["clean"])
    print(f"\n=== 2-PASS GROQ AUDIT COMPLETE ===")
    print(f"Clean (Passed Both Passes): {tot_clean} | Deleted (Failed >=1 Pass): {tot_bad}")

if __name__ == "__main__":
    main()
