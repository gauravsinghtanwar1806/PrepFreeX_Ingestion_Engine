"""Licensing-Safe Question Rewrite Queue API Router.

Supports exporting NEEDS_REWRITE batches as JSON for ChatGPT, importing drafts
safely into public.rewrite_drafts (with original_backup), running a Groq blind
solver 2nd check, editing inline, and atomically approving/rejecting rewrites.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Body, Header, HTTPException, Query

from apps.api.db import get_db_cursor
from apps.api.services.shuffle_guard import check_shuffle_safety, normalize_difficulty

router = APIRouter(prefix="/api/v1/rewrites", tags=["Rewrite Queue"])

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
GROQ_MODEL = os.getenv("GROQ_SOLVER_MODEL", "llama-3.3-70b-versatile")


def _get_groq_keys() -> list[str]:
    keys: list[str] = []
    multi = os.getenv("GROQ_API_KEYS", "")
    if multi:
        keys.extend([k.strip() for k in multi.split(",") if k.strip()])
    single = os.getenv("GROQ_API_KEY", "").strip()
    if single and single not in keys:
        keys.insert(0, single)
    for k, v in os.environ.items():
        if re.match(r"^GROQ_API_KEY_\d+$", k) and v.strip() and v.strip() not in keys:
            keys.append(v.strip())
    return keys


def _groq_blind_solve(draft: dict[str, Any]) -> tuple[str, str, str]:
    """Solves a rewritten draft without seeing the answer key. Returns (status, answer, reasoning)."""
    keys = _get_groq_keys()
    if not keys:
        return ("ERROR", "", "No GROQ_API_KEY configured on server.")

    qtype = draft["question_type"]
    opts = draft.get("new_options") or []
    opt_text = ""
    if isinstance(opts, list) and qtype != "NUMERICAL_VALUE":
        opt_text = "\n".join(
            f"{o.get('key', '')}. {o.get('text', '')}" if isinstance(o, dict) else str(o)
            for o in opts
        )

    ask = (
        "Return ONLY valid JSON: {\"answer\": \"A\"|\"B\"|\"C\"|\"D\", \"reasoning\": \"short 1-2 line proof\"}"
        if qtype != "NUMERICAL_VALUE"
        else "Return ONLY valid JSON: {\"answer\": \"<number>\", \"reasoning\": \"short 1-2 line proof\"}"
    )
    prompt = f"Solve this JEE Main question carefully.\n\nQuestion:\n{draft['new_question_text_latex']}\n\n{('Options:\n' + opt_text + '\n\n') if opt_text else ''}{ask}"

    last_err = ""
    for api_key in keys[:3]:
        try:
            resp = httpx.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": GROQ_MODEL,
                    "temperature": 0.0,
                    "response_format": {"type": "json_object"},
                    "messages": [{"role": "user", "content": prompt}],
                },
                timeout=30.0,
            )
            if resp.status_code == 429:
                last_err = "Rate limited (429)"
                continue
            resp.raise_for_status()
            content = resp.json()["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            ans = str(parsed.get("answer", "")).strip().upper()
            reasoning = str(parsed.get("reasoning", "")).strip()

            if qtype == "NUMERICAL_VALUE":
                target = draft.get("new_numerical_target")
                try:
                    matched = target is not None and abs(float(ans) - float(target)) <= 0.05
                except ValueError:
                    matched = False
            else:
                expected = str(draft.get("new_correct_option") or "").strip().upper()
                matched = bool(expected and ans == expected)

            return ("MATCHED" if matched else "MISMATCH", ans, reasoning)
        except Exception as exc:
            last_err = str(exc)
            continue

    return ("ERROR", "", f"Groq check failed: {last_err[:200]}")


@router.get("/summary")
def get_rewrite_summary():
    with get_db_cursor() as cur:
        cur.execute("""
            SELECT license_status, COUNT(*) AS c
            FROM public.verified_questions
            GROUP BY 1
        """)
        vq_map = {r["license_status"]: r["c"] for r in cur.fetchall()}

        cur.execute("""
            SELECT
                COUNT(*) FILTER (WHERE review_status = 'PENDING_REVIEW') AS pending_drafts,
                COUNT(*) FILTER (WHERE review_status = 'PENDING_REVIEW' AND groq_solver_status = 'MATCHED') AS groq_matched,
                COUNT(*) FILTER (WHERE review_status = 'PENDING_REVIEW' AND groq_solver_status = 'MISMATCH') AS groq_mismatch,
                COUNT(*) FILTER (WHERE review_status = 'PENDING_REVIEW' AND shuffle_safe IS FALSE) AS shuffle_flagged
            FROM public.rewrite_drafts
        """)
        rd = cur.fetchone()

    return {
        "original": vq_map.get("ORIGINAL", 0),
        "needs_rewrite": vq_map.get("NEEDS_REWRITE", 0),
        "needs_rewrite_with_image": vq_map.get("NEEDS_REWRITE_WITH_IMAGE", 0),
        "rewritten_pending": vq_map.get("REWRITTEN_PENDING", 0),
        "rewritten_verified": vq_map.get("REWRITTEN_VERIFIED", 0),
        "pending_drafts": rd["pending_drafts"] or 0,
        "groq_matched": rd["groq_matched"] or 0,
        "groq_mismatch": rd["groq_mismatch"] or 0,
        "shuffle_flagged": rd["shuffle_flagged"] or 0,
    }


@router.get("/chapters")
def get_rewrite_chapters(subject: Optional[str] = Query(None)):
    params: list[Any] = []
    where = "WHERE license_status IN ('NEEDS_REWRITE', 'NEEDS_REWRITE_WITH_IMAGE')"
    if subject and subject.upper() != "ALL":
        where += " AND subject = %s"
        params.append(subject.upper())

    with get_db_cursor() as cur:
        cur.execute(f"""
            SELECT subject, unit_code, chapter_name,
                   COUNT(*) FILTER (WHERE license_status = 'NEEDS_REWRITE') AS text_only_count,
                   COUNT(*) FILTER (WHERE license_status = 'NEEDS_REWRITE_WITH_IMAGE') AS with_image_count
            FROM public.verified_questions
            {where}
            GROUP BY subject, unit_code, chapter_name
            ORDER BY subject, unit_code
        """, tuple(params))
        return {"chapters": [dict(r) for r in cur.fetchall()]}


@router.get("/export")
def export_rewrite_batch(
    subject: Optional[str] = Query(None),
    unit_code: Optional[str] = Query(None),
    include_images: bool = Query(False),
    limit: int = Query(150, ge=1, le=300),
):
    status_target = "NEEDS_REWRITE_WITH_IMAGE" if include_images else "NEEDS_REWRITE"
    params: list[Any] = [status_target]
    where = "WHERE license_status = %s"
    if subject and subject.upper() != "ALL":
        where += " AND subject = %s"
        params.append(subject.upper())
    if unit_code and unit_code.upper() != "ALL":
        where += " AND unit_code = %s"
        params.append(unit_code.upper())
    params.append(limit)

    with get_db_cursor() as cur:
        cur.execute(f"""
            SELECT question_uid, subject, unit_code, chapter_name, primary_topic_code,
                   question_type, difficulty_tier, question_text_latex, options,
                   correct_option, numerical_target, solution_text_latex,
                   has_diagram, diagram_s3_key
            FROM public.verified_questions
            {where}
            ORDER BY subject, unit_code, primary_topic_code, id
            LIMIT %s
        """, tuple(params))
        rows = [dict(r) for r in cur.fetchall()]
    return {"count": len(rows), "questions": rows}


@router.post("/import")
def import_rewritten_batch(payload: Any = Body(...)):
    items = payload.get("questions") if isinstance(payload, dict) else payload
    if not isinstance(items, list) or not items:
        raise HTTPException(status_code=400, detail="Expected a non-empty JSON array of rewritten questions.")

    imported = 0
    skipped: list[dict[str, str]] = []
    with get_db_cursor() as cur:
        for item in items:
            uid = str(item.get("question_uid") or "").strip()
            if not uid:
                skipped.append({"uid": "", "reason": "Missing question_uid"})
                continue
            cur.execute("""
                SELECT question_uid, subject, unit_code, chapter_name, primary_topic_code,
                       question_type, difficulty_tier, question_text_latex, options,
                       correct_option, numerical_target, solution_text_latex,
                       has_diagram, diagram_s3_key, license_status
                FROM public.verified_questions
                WHERE question_uid = %s
            """, (uid,))
            orig = cur.fetchone()
            if not orig:
                skipped.append({"uid": uid, "reason": "question_uid not found in verified_questions"})
                continue

            sol = item.get("solution_text_latex") or ""
            sg = check_shuffle_safety(sol)
            diff_val = item.get("difficulty_tier") or orig.get("difficulty_tier")
            try:
                norm_diff = normalize_difficulty(diff_val, allow_unknown=True)
            except ValueError:
                norm_diff = orig.get("difficulty_tier") or "MEDIUM"

            opts_json = json.dumps(item.get("options") if item.get("options") is not None else [])
            orig_backup_json = json.dumps(dict(orig), default=str)

            cur.execute("""
                INSERT INTO public.rewrite_drafts (
                    question_uid, subject, unit_code, chapter_name, primary_topic_code,
                    question_type, difficulty_tier, new_question_text_latex, new_options,
                    new_correct_option, new_numerical_target, new_solution_text_latex,
                    new_has_diagram, new_diagram_s3_key,
                    shuffle_safe, shuffle_warnings, review_status, original_backup,
                    groq_solver_status, groq_solver_answer, groq_solver_reasoning
                ) VALUES (
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s::jsonb,
                    %s, %s, %s,
                    %s, %s,
                    %s, %s, 'PENDING_REVIEW', %s::jsonb,
                    NULL, NULL, NULL
                )
                ON CONFLICT (question_uid) DO UPDATE SET
                    new_question_text_latex = EXCLUDED.new_question_text_latex,
                    new_options = EXCLUDED.new_options,
                    new_correct_option = EXCLUDED.new_correct_option,
                    new_numerical_target = EXCLUDED.new_numerical_target,
                    new_solution_text_latex = EXCLUDED.new_solution_text_latex,
                    new_has_diagram = EXCLUDED.new_has_diagram,
                    new_diagram_s3_key = EXCLUDED.new_diagram_s3_key,
                    difficulty_tier = EXCLUDED.difficulty_tier,
                    shuffle_safe = EXCLUDED.shuffle_safe,
                    shuffle_warnings = EXCLUDED.shuffle_warnings,
                    review_status = 'PENDING_REVIEW',
                    original_backup = COALESCE(public.rewrite_drafts.original_backup, EXCLUDED.original_backup),
                    groq_solver_status = NULL,
                    groq_solver_answer = NULL,
                    groq_solver_reasoning = NULL,
                    reviewed_at = NULL,
                    reviewed_by = NULL;
            """, (
                uid, orig["subject"], orig["unit_code"], orig["chapter_name"], orig["primary_topic_code"],
                item.get("question_type") or orig["question_type"], norm_diff,
                item.get("question_text_latex") or "", opts_json,
                item.get("correct_option"), item.get("numerical_target"), sol,
                bool(item.get("has_diagram", orig.get("has_diagram", False))),
                item.get("diagram_s3_key"),
                sg.is_safe, sg.reason if not sg.is_safe else None,
                orig_backup_json,
            ))
            cur.execute("""
                UPDATE public.verified_questions
                SET license_status = 'REWRITTEN_PENDING'
                WHERE question_uid = %s
            """, (uid,))
            imported += 1

    return {"imported_count": imported, "skipped_count": len(skipped), "skipped": skipped[:20]}


@router.get("/pending")
def list_pending_rewrites(
    subject: Optional[str] = Query(None),
    groq_status: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=300),
):
    where = "WHERE review_status = 'PENDING_REVIEW'"
    params: list[Any] = []
    if subject and subject.upper() != "ALL":
        where += " AND subject = %s"
        params.append(subject.upper())
    if groq_status and groq_status.upper() != "ALL":
        where += " AND groq_solver_status = %s"
        params.append(groq_status.upper())
    params.append(limit)

    with get_db_cursor() as cur:
        cur.execute(f"""
            SELECT *
            FROM public.rewrite_drafts
            {where}
            ORDER BY
                CASE WHEN groq_solver_status = 'MISMATCH' THEN 0
                     WHEN shuffle_safe IS FALSE THEN 1
                     ELSE 2 END,
                id
            LIMIT %s
        """, tuple(params))
        return {"drafts": [dict(r) for r in cur.fetchall()]}


@router.post("/groq-check")
def run_groq_check(req: Optional[dict] = Body(None)):
    uid = (req or {}).get("question_uid")
    limit = int((req or {}).get("limit", 25))
    with get_db_cursor() as cur:
        if uid:
            cur.execute("SELECT * FROM public.rewrite_drafts WHERE question_uid = %s AND review_status = 'PENDING_REVIEW'", (uid,))
        else:
            cur.execute("""
                SELECT * FROM public.rewrite_drafts
                WHERE review_status = 'PENDING_REVIEW'
                  AND (groq_solver_status IS NULL OR groq_solver_status = 'ERROR')
                ORDER BY id
                LIMIT %s
            """, (limit,))
        drafts = [dict(r) for r in cur.fetchall()]

    if not drafts:
        return {"checked": 0, "matched": 0, "mismatch": 0, "errors": 0, "message": "No unchecked pending drafts."}

    matched = mismatch = errors = 0
    with get_db_cursor() as cur:
        for d in drafts:
            status, ans, reasoning = _groq_blind_solve(d)
            if status == "MATCHED":
                matched += 1
            elif status == "MISMATCH":
                mismatch += 1
            else:
                errors += 1
            cur.execute("""
                UPDATE public.rewrite_drafts
                SET groq_solver_status = %s,
                    groq_solver_answer = %s,
                    groq_solver_reasoning = %s
                WHERE question_uid = %s
            """, (status, ans, reasoning, d["question_uid"]))

    return {"checked": len(drafts), "matched": matched, "mismatch": mismatch, "errors": errors}


@router.post("/approve-batch")
def approve_rewrite_batch(req: Optional[dict] = Body(None), x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    reviewer = (x_reviewer or "Gaurav").strip()
    uids = (req or {}).get("question_uids") if isinstance(req, dict) else None
    limit = min(int((req or {}).get("limit", 50)), 100) if isinstance(req, dict) else 50
    with get_db_cursor() as cur:
        if uids:
            cur.execute("""
                SELECT * FROM public.rewrite_drafts
                WHERE review_status = 'PENDING_REVIEW'
                  AND question_uid = ANY(%s)
                ORDER BY id
                FOR UPDATE
            """, (uids[:limit],))
        else:
            cur.execute("""
                SELECT * FROM public.rewrite_drafts
                WHERE review_status = 'PENDING_REVIEW'
                ORDER BY id
                LIMIT %s
                FOR UPDATE
            """, (limit,))
        drafts = cur.fetchall()
        if not drafts:
            return {"approved_count": 0, "approved_uids": []}

        approved_uids = []
        for d in drafts:
            uid = d["question_uid"]
            opts_json = json.dumps(d["new_options"]) if not isinstance(d["new_options"], str) else d["new_options"]
            cur.execute("""
                UPDATE public.verified_questions
                SET question_text_latex = %s,
                    options = %s::jsonb,
                    correct_option = %s,
                    numerical_target = %s,
                    solution_text_latex = %s,
                    has_diagram = %s,
                    diagram_s3_key = %s,
                    license_status = 'REWRITTEN_VERIFIED',
                    rewritten_by = %s,
                    rewritten_at = NOW(),
                    updated_at = NOW()
                WHERE question_uid = %s
            """, (
                d["new_question_text_latex"], opts_json, d["new_correct_option"],
                d["new_numerical_target"], d["new_solution_text_latex"],
                bool(d["new_has_diagram"]), d["new_diagram_s3_key"],
                reviewer, uid,
            ))
            cur.execute("""
                UPDATE public.completed_questions
                SET question_text_latex = %s,
                    options = %s::jsonb,
                    correct_option = %s,
                    numerical_target = %s,
                    solution_text_latex = %s,
                    has_diagram = %s,
                    diagram_s3_key = %s,
                    license_status = 'REWRITTEN_VERIFIED'
                WHERE question_uid = %s
            """, (
                d["new_question_text_latex"], opts_json, d["new_correct_option"],
                d["new_numerical_target"], d["new_solution_text_latex"],
                bool(d["new_has_diagram"]), d["new_diagram_s3_key"],
                uid,
            ))
            cur.execute("""
                UPDATE public.rewrite_drafts
                SET review_status = 'APPROVED', reviewed_at = NOW(), reviewed_by = %s
                WHERE question_uid = %s
            """, (reviewer, uid))
            approved_uids.append(uid)

    return {"approved_count": len(approved_uids), "approved_uids": approved_uids}


@router.patch("/{question_uid}")
def edit_rewrite_draft(question_uid: str, req: dict = Body(...)):
    with get_db_cursor() as cur:
        cur.execute("SELECT * FROM public.rewrite_drafts WHERE question_uid = %s", (question_uid,))
        d = cur.fetchone()
        if not d:
            raise HTTPException(status_code=404, detail="Rewrite draft not found")

        q_text = req.get("new_question_text_latex", d["new_question_text_latex"])
        opts = req.get("new_options", d["new_options"])
        corr = req.get("new_correct_option", d["new_correct_option"])
        ntgt = req.get("new_numerical_target", d["new_numerical_target"])
        sol = req.get("new_solution_text_latex", d["new_solution_text_latex"])
        sg = check_shuffle_safety(sol)

        cur.execute("""
            UPDATE public.rewrite_drafts
            SET new_question_text_latex = %s,
                new_options = %s::jsonb,
                new_correct_option = %s,
                new_numerical_target = %s,
                new_solution_text_latex = %s,
                shuffle_safe = %s,
                shuffle_warnings = %s
            WHERE question_uid = %s
            RETURNING *
        """, (
            q_text, json.dumps(opts) if not isinstance(opts, str) else opts,
            corr, ntgt, sol, sg.is_safe, sg.reason if not sg.is_safe else None,
            question_uid,
        ))
        return {"status": "SUCCESS", "draft": dict(cur.fetchone())}


@router.post("/{question_uid}/approve")
def approve_rewrite(question_uid: str, x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    reviewer = (x_reviewer or "Gaurav").strip()
    with get_db_cursor() as cur:
        cur.execute("SELECT * FROM public.rewrite_drafts WHERE question_uid = %s AND review_status = 'PENDING_REVIEW' FOR UPDATE", (question_uid,))
        d = cur.fetchone()
        if not d:
            raise HTTPException(status_code=404, detail="Pending rewrite draft not found")

        opts_json = json.dumps(d["new_options"]) if not isinstance(d["new_options"], str) else d["new_options"]

        cur.execute("""
            UPDATE public.verified_questions
            SET question_text_latex = %s,
                options = %s::jsonb,
                correct_option = %s,
                numerical_target = %s,
                solution_text_latex = %s,
                has_diagram = %s,
                diagram_s3_key = %s,
                license_status = 'REWRITTEN_VERIFIED',
                rewritten_by = %s,
                rewritten_at = NOW(),
                updated_at = NOW()
            WHERE question_uid = %s
        """, (
            d["new_question_text_latex"], opts_json, d["new_correct_option"],
            d["new_numerical_target"], d["new_solution_text_latex"],
            bool(d["new_has_diagram"]), d["new_diagram_s3_key"],
            reviewer, question_uid,
        ))

        cur.execute("""
            UPDATE public.completed_questions
            SET question_text_latex = %s,
                options = %s::jsonb,
                correct_option = %s,
                numerical_target = %s,
                solution_text_latex = %s,
                has_diagram = %s,
                diagram_s3_key = %s,
                license_status = 'REWRITTEN_VERIFIED'
            WHERE question_uid = %s
        """, (
            d["new_question_text_latex"], opts_json, d["new_correct_option"],
            d["new_numerical_target"], d["new_solution_text_latex"],
            bool(d["new_has_diagram"]), d["new_diagram_s3_key"],
            question_uid,
        ))

        cur.execute("""
            UPDATE public.rewrite_drafts
            SET review_status = 'APPROVED', reviewed_at = NOW(), reviewed_by = %s
            WHERE question_uid = %s
        """, (reviewer, question_uid))

    return {"status": "SUCCESS", "question_uid": question_uid}


@router.post("/{question_uid}/reject")
def reject_rewrite(question_uid: str, x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    reviewer = (x_reviewer or "Gaurav").strip()
    with get_db_cursor() as cur:
        cur.execute("SELECT original_backup FROM public.rewrite_drafts WHERE question_uid = %s", (question_uid,))
        d = cur.fetchone()
        if not d:
            raise HTTPException(status_code=404, detail="Rewrite draft not found")
        orig = d["original_backup"] or {}
        prev_status = orig.get("license_status") if isinstance(orig, dict) else None
        if prev_status not in ("NEEDS_REWRITE", "NEEDS_REWRITE_WITH_IMAGE"):
            prev_status = "NEEDS_REWRITE"

        cur.execute("UPDATE public.verified_questions SET license_status = %s WHERE question_uid = %s", (prev_status, question_uid))
        cur.execute("UPDATE public.rewrite_drafts SET review_status = 'REJECTED', reviewed_at = NOW(), reviewed_by = %s WHERE question_uid = %s", (reviewer, question_uid))

    return {"status": "SUCCESS", "question_uid": question_uid, "restored_status": prev_status}
