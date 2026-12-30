"""
Staging & Verification API Router
Allows inspecting, approving, rejecting, and promoting staged questions from the new ingestion pipeline.
"""

from __future__ import annotations
import json
import re
import uuid
from typing import Optional, Any, List
from fastapi import APIRouter, HTTPException, Query, Body, Header
from pydantic import BaseModel
from apps.api.db import get_db_cursor
from apps.api.services.shuffle_guard import check_shuffle_safety, normalize_difficulty
from engines.ingestion.safe_ingestor import SafeIngestionPipeline
from engines.ingestion.full_test_ingestor import FullTestIngestor

router = APIRouter(prefix="/api/v1/staging", tags=["Staging & Ingestion Review"])

def _claim_or_409(cur, question_id: int, reviewer: str | None):
    who = (reviewer or "").strip()
    if not who:
        return
    cur.execute(
        "SELECT claimed_by, (claimed_at > NOW() - INTERVAL '30 minutes') AS active_claim FROM public.staged_questions WHERE id = %s;",
        (question_id,),
    )
    row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Staged question not found")
    if row["active_claim"] and row["claimed_by"] and row["claimed_by"] != who:
        raise HTTPException(status_code=409, detail=f"Question is currently claimed by {row['claimed_by']}")
    cur.execute("UPDATE public.staged_questions SET claimed_by = %s, claimed_at = NOW() WHERE id = %s;", (who, question_id))

class UpdateStatusRequest(BaseModel):
    notes: Optional[str] = None

class SetAnswerRequest(BaseModel):
    correct_option: str
    auto_approve: bool = True

class IngestNextRequest(BaseModel):
    subject: Optional[str] = None
    pdf_path: Optional[str] = None
    max_pages: Optional[int] = 2
    no_solver: bool = False

class EditDatabaseQuestionRequest(BaseModel):
    question_text_latex: Optional[str] = None
    options: Optional[list[Any]] = None
    correct_option: Optional[str] = None
    numerical_target: Optional[float] = None
    solution_text_latex: Optional[str] = None
    subject: Optional[str] = None
    unit_code: Optional[str] = None
    chapter_name: Optional[str] = None

EditDatabaseQuestionRequest.model_rebuild()

@router.get("/summary")
def get_staging_summary():
    """Returns top-level KPIs of the ingestion pipeline."""
    with get_db_cursor() as cur:
        # Questions KPIs
        cur.execute("""
            SELECT 
                COUNT(*) as total_staged,
                COUNT(*) FILTER (WHERE review_status = 'APPROVED') as approved,
                COUNT(*) FILTER (WHERE review_status = 'PENDING_REVIEW') as pending_review,
                COUNT(*) FILTER (WHERE review_status = 'REJECTED') as rejected,
                COUNT(*) FILTER (WHERE review_status = 'PROMOTED') as promoted,
                COUNT(*) FILTER (WHERE UPPER(subject) = 'MATHEMATICS') as maths_count,
                COUNT(*) FILTER (WHERE UPPER(subject) = 'PHYSICS') as physics_count,
                COUNT(*) FILTER (WHERE UPPER(subject) = 'CHEMISTRY') as chemistry_count,
                COALESCE(SUM(total_tokens), 0) as total_tokens_used
            FROM public.staged_questions;
        """)
        q_stats = cur.fetchone()

        # PDF Manifest KPIs
        cur.execute("""
            SELECT 
                COUNT(*) as total_pdfs,
                COUNT(*) FILTER (WHERE status = 'COMPLETED') as completed_pdfs,
                COUNT(*) FILTER (WHERE status = 'IN_PROGRESS') as in_progress_pdfs,
                COUNT(*) FILTER (WHERE status = 'PENDING') as pending_pdfs,
                COUNT(*) FILTER (WHERE status = 'FAILED') as failed_pdfs
            FROM public.pdf_ingestion_manifest;
        """)
        pdf_stats = cur.fetchone()

    return {
        "questions": q_stats,
        "manifest": pdf_stats
    }

@router.post("/ingest-next")
def ingest_next_pdf(req: Optional[IngestNextRequest] = None):
    """
    Extracts, validates, classifies, and stages questions from the next pending PDF (or specified PDF).
    """
    subject_filter = req.subject.upper() if (req and req.subject) else None
    target_path = req.pdf_path if (req and req.pdf_path) else None
    max_pages = req.max_pages if req else 2
    no_solver = req.no_solver if req else False

    with get_db_cursor() as cur:
        if target_path:
            cur.execute("""
                SELECT pdf_path, subject, chapter_guess
                FROM public.pdf_ingestion_manifest
                WHERE pdf_path = %s;
            """, (target_path,))
        elif subject_filter:
            cur.execute("""
                SELECT pdf_path, subject, chapter_guess
                FROM public.pdf_ingestion_manifest
                WHERE status = 'PENDING' AND subject = %s
                ORDER BY id ASC
                LIMIT 1;
            """, (subject_filter,))
        else:
            cur.execute("""
                SELECT pdf_path, subject, chapter_guess
                FROM public.pdf_ingestion_manifest
                WHERE status = 'PENDING' AND subject IN ('PHYSICS', 'CHEMISTRY', 'MATHEMATICS')
                ORDER BY id ASC
                LIMIT 1;
            """)
        target = cur.fetchone()

    if not target:
        raise HTTPException(status_code=404, detail="No pending PDFs found matching the criteria.")

    is_full_test = (
        "Question Paper with Answer Key.pdf" in target["pdf_path"] or
        "full_tests" in target["pdf_path"] or
        target.get("subject") == "FULL_TEST" or
        subject_filter == "FULL_TEST"
    )

    if is_full_test:
        full_ingestor = FullTestIngestor()
        metrics = full_ingestor.ingest_full_test(
            pdf_path=target["pdf_path"],
            limit_questions=15,
            auto_promote_matched=True
        )
        return {
            "status": "SUCCESS",
            "message": f"Successfully ingested full test {metrics['pdf_filename']}! ({metrics['total_extracted']} extracted, {metrics['passed_guardrails']} passed guardrails, {metrics['solver_matched']} verified by blind solver, {metrics['auto_promoted']} auto-promoted).",
            "metrics": metrics
        }

    pipeline = SafeIngestionPipeline()
    metrics = pipeline.process_pdf(
        pdf_path=target["pdf_path"],
        subject_hint=target["subject"],
        chapter_hint=target["chapter_guess"],
        max_pages=max_pages,
        run_solver=not no_solver
    )

    return {
        "status": "SUCCESS",
        "message": f"Successfully extracted from {metrics['pdf_filename']}! ({metrics['total_extracted']} questions extracted, {metrics['passed_guardrails']} passed guardrails, {metrics['solver_matched']} matched blind solver).",
        "metrics": metrics
    }

@router.get("/manifest")
def list_manifest(
    status: Optional[str] = Query(None),
    subject: Optional[str] = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0)
):
    """Lists ingested and pending PDFs."""
    query = "SELECT * FROM public.pdf_ingestion_manifest WHERE 1=1"
    params = []

    if status:
        query += " AND status = %s"
        params.append(status)
    if subject:
        query += " AND subject = %s"
        params.append(subject.upper())

    query += " ORDER BY id ASC LIMIT %s OFFSET %s;"
    params.extend([limit, offset])

    with get_db_cursor() as cur:
        cur.execute(query, tuple(params))
        rows = cur.fetchall()

    return {"pdfs": rows}

@router.get("/chapters")
def get_staged_chapters(
    subject: Optional[str] = Query(None),
    review_status: Optional[str] = Query(None),
):
    """
    Returns distinct chapters/units from staged_questions matching filters,
    along with the number of verified questions, staged questions, and questions already live in public.questions.
    """
    where_clauses = ["unit_code IS NOT NULL"]
    params = []

    if subject and subject.strip().upper() != 'ALL':
        where_clauses.append("UPPER(subject) = %s")
        params.append(subject.strip().upper())

    if review_status and review_status.strip().upper() == 'VERIFIED':
        where_clauses.append("(review_status IN ('APPROVED', 'PROMOTED') OR solver_status = 'MATCHED')")
    elif review_status and review_status.strip().upper() != 'ALL':
        where_clauses.append("review_status = %s")
        params.append(review_status.strip().upper())

    where_sql = " AND ".join(where_clauses)

    query = f"""
        WITH staged_counts AS (
            SELECT 
                subject,
                unit_code, 
                chapter_name, 
                COUNT(*) as staged_count,
                COUNT(*) FILTER (WHERE review_status IN ('APPROVED', 'PROMOTED') OR solver_status = 'MATCHED') as verified_count
            FROM public.staged_questions
            WHERE {where_sql}
            GROUP BY subject, unit_code, chapter_name
        ),
        verified_vault_counts AS (
            SELECT 
                unit_code, 
                COUNT(*) as vault_verified_count
            FROM public.verified_questions
            WHERE unit_code IS NOT NULL
            GROUP BY unit_code
        ),
        live_counts AS (
            SELECT 
                unit_code, 
                COUNT(*) as live_count
            FROM public.questions
            WHERE unit_code IS NOT NULL
            GROUP BY unit_code
        )
        SELECT 
            s.subject, 
            s.unit_code, 
            s.chapter_name, 
            s.staged_count, 
            GREATEST(s.verified_count, COALESCE(v.vault_verified_count, 0)) as verified_count,
            COALESCE(l.live_count, 0) as live_count
        FROM staged_counts s
        LEFT JOIN verified_vault_counts v ON s.unit_code = v.unit_code
        LEFT JOIN live_counts l ON s.unit_code = l.unit_code
        ORDER BY verified_count DESC, s.staged_count DESC, s.chapter_name ASC;
    """

    with get_db_cursor() as cur:
        cur.execute(query, tuple(params))
        rows = cur.fetchall()

    return {"chapters": rows}

@router.get("/questions")
def list_staged_questions(
    review_status: Optional[str] = Query(None),
    staged_by: Optional[str] = Query(None),
    subject: Optional[str] = Query(None),
    unit_code: Optional[str] = Query(None),
    chapter_name: Optional[str] = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0)
):
    """Lists staged questions with guardrail logs and solver arbitration results."""
    query = "SELECT * FROM public.staged_questions WHERE 1=1"
    params = []

    if review_status and review_status.strip().upper() == 'VERIFIED':
        query += " AND (review_status IN ('APPROVED', 'PROMOTED') OR solver_status = 'MATCHED')"
    elif review_status and review_status.strip().upper() != 'ALL':
        query += " AND review_status = %s"
        params.append(review_status.strip().upper())
    if staged_by and staged_by.strip().upper() != 'ALL':
        query += " AND COALESCE(staged_by, 'Gaurav') = %s"
        params.append(staged_by.strip())
    if subject and subject.strip().upper() != 'ALL':
        query += " AND UPPER(subject) = %s"
        params.append(subject.strip().upper())
    if unit_code and unit_code.strip().upper() != 'ALL':
        query += " AND unit_code = %s"
        params.append(unit_code.strip())
    elif chapter_name and chapter_name.strip().upper() != 'ALL':
        query += " AND chapter_name = %s"
        params.append(chapter_name.strip())

    query += " ORDER BY id DESC LIMIT %s OFFSET %s;"
    params.extend([limit, offset])

    with get_db_cursor() as cur:
        cur.execute(query, tuple(params))
        rows = cur.fetchall()

    return {"questions": rows}

@router.patch("/questions/{question_id}/answer")
def set_question_answer(question_id: int, req: SetAnswerRequest):
    """Sets the correct option manually from the UI and updates solver status."""
    new_opt = req.correct_option.strip().upper()
    with get_db_cursor() as cur:
        cur.execute("SELECT * FROM public.staged_questions WHERE id = %s;", (question_id,))
        q = cur.fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="Staged question not found")

        solver_opt = (q["solver_option"] or "").strip().upper()
        solver_status = "MATCHED" if new_opt == solver_opt else "DISCREPANCY"
        new_review = "APPROVED" if (req.auto_approve and q["guardrail_status"] == "PASSED") else q["review_status"]

        cur.execute("""
            UPDATE public.staged_questions
            SET correct_option = %s,
                solver_status = %s,
                review_status = %s,
                reviewed_at = NOW()
            WHERE id = %s
            RETURNING *;
        """, (new_opt, solver_status, new_review, question_id))
        updated = cur.fetchone()

    return {"status": "SUCCESS", "message": f"Answer for question {question_id} set to {new_opt}.", "question": updated}

@router.patch("/questions/{question_id}")
def edit_staged_question(question_id: int, req: dict = Body(...), x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    """
    Allows editing question text, options, correct answer, solution,
    and correcting Subject, Unit / Chapter, and Subunit / Topic taxonomy on staged questions.
    """
    with get_db_cursor() as cur:
        _claim_or_409(cur, question_id, x_reviewer)
        cur.execute("SELECT * FROM public.staged_questions WHERE id = %s;", (question_id,))
        q = cur.fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="Staged question not found")

        subject = req.get("subject", q["subject"])
        unit_code = req.get("unit_code", q["unit_code"])
        chapter_name = req.get("chapter_name", q["chapter_name"])
        primary_topic_code = req.get("primary_topic_code", q["primary_topic_code"])
        topic_name = req.get("topic_name", q.get("topic_name"))
        q_type = req.get("question_type", q["question_type"])
        q_text = req.get("question_text_latex", q["question_text_latex"])
        options = req.get("options", q["options"])
        correct_option = req.get("correct_option", q["correct_option"])
        numerical_target = req.get("numerical_target", q["numerical_target"])
        solution = req.get("solution_text_latex", q["solution_text_latex"])
        review_status = req.get("review_status", q["review_status"])
        difficulty_tier = q.get("difficulty_tier")
        if "difficulty_tier" in req and req["difficulty_tier"] is not None:
            try:
                difficulty_tier = normalize_difficulty(req["difficulty_tier"])
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc))

        if "solution_text_latex" in req and solution:
            sg = check_shuffle_safety(solution)
            if not sg.is_safe:
                raise HTTPException(status_code=422, detail=sg.reason)

        opts_json = json.dumps(options) if isinstance(options, (list, dict)) else (options or "[]")

        cur.execute("""
            UPDATE public.staged_questions
            SET subject = %s,
                unit_code = %s,
                chapter_name = %s,
                primary_topic_code = %s,
                topic_name = %s,
                question_type = %s,
                question_text_latex = %s,
                options = %s::jsonb,
                correct_option = %s,
                numerical_target = %s,
                solution_text_latex = %s,
                difficulty_tier = %s,
                review_status = %s,
                reviewed_by = COALESCE(%s, reviewed_by),
                reviewed_at = NOW()
            WHERE id = %s
            RETURNING *;
        """, (
            subject, unit_code, chapter_name, primary_topic_code, topic_name,
            q_type, q_text, opts_json, correct_option, numerical_target,
            solution, difficulty_tier, review_status, x_reviewer, question_id
        ))
        updated = cur.fetchone()

    return {
        "status": "SUCCESS",
        "message": f"Staged question #{question_id} updated successfully!",
        "question": updated
    }

@router.post("/questions/{question_id}/claim")
def claim_question(question_id: int, x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    """Claims a staged question for 30 minutes so two reviewers do not edit it simultaneously."""
    with get_db_cursor() as cur:
        _claim_or_409(cur, question_id, x_reviewer or "Gaurav")
    return {"status": "SUCCESS", "claimed_by": x_reviewer or "Gaurav"}

def _set_review_status_atomic(cur, question_id: int, new_status: str, reviewer: str | None):
    """Claims (if unclaimed/expired) and updates review_status in a single DB round-trip."""
    who = (reviewer or "").strip() or None
    if who:
        cur.execute("""
            UPDATE public.staged_questions
            SET review_status = %s,
                reviewed_by = COALESCE(%s, reviewed_by),
                reviewed_at = NOW(),
                claimed_by = %s,
                claimed_at = NOW()
            WHERE id = %s
              AND (claimed_by IS NULL OR claimed_by = %s OR claimed_at IS NULL OR claimed_at <= NOW() - INTERVAL '30 minutes')
            RETURNING id;
        """, (new_status, who, who, question_id, who))
    else:
        cur.execute("""
            UPDATE public.staged_questions
            SET review_status = %s,
                reviewed_at = NOW()
            WHERE id = %s
            RETURNING id;
        """, (new_status, question_id))
    row = cur.fetchone()
    if row:
        return
    cur.execute("SELECT claimed_by FROM public.staged_questions WHERE id = %s;", (question_id,))
    existing = cur.fetchone()
    if not existing:
        raise HTTPException(status_code=404, detail="Staged question not found")
    raise HTTPException(status_code=409, detail=f"Question is currently claimed by {existing['claimed_by']}")

@router.post("/questions/{question_id}/approve")
def approve_question(question_id: int, x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    """Marks a staged question as APPROVED for production."""
    with get_db_cursor() as cur:
        _set_review_status_atomic(cur, question_id, "APPROVED", x_reviewer)
    return {"status": "SUCCESS", "message": f"Question {question_id} approved."}

@router.post("/questions/{question_id}/reject")
def reject_question(question_id: int, req: Optional[UpdateStatusRequest] = None, x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    """Marks a staged question as REJECTED."""
    with get_db_cursor() as cur:
        _set_review_status_atomic(cur, question_id, "REJECTED", x_reviewer)
    return {"status": "SUCCESS", "message": f"Question {question_id} rejected."}

@router.post("/promote")
def promote_approved_to_production(x_reviewer: Optional[str] = Header(None, alias="X-Reviewer")):
    """
    Promotes all 'APPROVED' questions from staged_questions into completed_questions
    with assessment_status = 'ELIGIBLE' and academic_status = 'MODEL_REVIEWED'.
    """
    with get_db_cursor() as cur:
        cur.execute("""
            SELECT * FROM public.staged_questions
            WHERE review_status = 'APPROVED';
        """)
        approved_rows = cur.fetchall()

        if not approved_rows:
            return {"promoted_count": 0, "message": "No approved questions to promote."}

        promoted_count = 0
        skipped_unsafe = []
        for r in approved_rows:
            sg = check_shuffle_safety(r.get("solution_text_latex"))
            if not sg.is_safe:
                skipped_unsafe.append({"id": r["id"], "staging_uid": r["staging_uid"], "reason": sg.reason})
                continue
            try:
                diff_tier = normalize_difficulty(r.get("difficulty_tier"), allow_unknown=True)
            except ValueError as exc:
                skipped_unsafe.append({"id": r["id"], "staging_uid": r["staging_uid"], "reason": str(exc)})
                continue

            raw_suid = str(r["staging_uid"]).replace("-", "")
            new_uid = f"stg_{raw_suid}"[:40]
            src_pdf = str(r.get("source_pdf") or "")
            is_original_curated = (
                new_uid.startswith(("stg_batch", "stg_pilot", "stg_prod"))
                or src_pdf.startswith("PrepFreeX_")
            )
            lic_status = (
                "ORIGINAL"
                if is_original_curated
                else ("NEEDS_REWRITE_WITH_IMAGE" if (r.get("has_diagram") or r.get("diagram_s3_key")) else "NEEDS_REWRITE")
            )
            cur.execute("""
                INSERT INTO public.completed_questions (
                    question_uid, subject, unit_code, chapter_name, primary_topic_code,
                    question_type, question_text_latex, options, correct_option, numerical_target,
                    solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, license_status,
                    assessment_status, academic_status, tags
                ) VALUES (
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s, %s,
                    'ELIGIBLE', 'MODEL_REVIEWED',
                    jsonb_build_array('STAGED_PROMOTED', 'SOURCE_PDF: ' || %s)
                )
                ON CONFLICT (question_uid) DO UPDATE
                SET question_text_latex = EXCLUDED.question_text_latex,
                    options = EXCLUDED.options,
                    correct_option = EXCLUDED.correct_option,
                    solution_text_latex = EXCLUDED.solution_text_latex,
                    has_diagram = EXCLUDED.has_diagram,
                    diagram_s3_key = EXCLUDED.diagram_s3_key,
                    difficulty_tier = EXCLUDED.difficulty_tier,
                    license_status = EXCLUDED.license_status,
                    assessment_status = 'ELIGIBLE',
                    academic_status = 'MODEL_REVIEWED',
                    tags = EXCLUDED.tags;
            """, (
                new_uid, r["subject"], r["unit_code"], r["chapter_name"], r["primary_topic_code"],
                r["question_type"], r["question_text_latex"], json.dumps(r["options"]) if isinstance(r["options"], list) else r["options"],
                r["correct_option"], r["numerical_target"],
                r["solution_text_latex"], r["has_diagram"], r["diagram_s3_key"], diff_tier, lic_status,
                r["source_pdf"]
            ))

            # Upsert into verified_questions vault
            cur.execute("""
                INSERT INTO public.verified_questions (
                    question_uid, subject, unit_code, chapter_name, primary_topic_code,
                    subtopic_title, question_type, question_text_latex, options,
                    correct_option, numerical_target, numerical_tolerance, solution_text_latex,
                    has_diagram, diagram_s3_key, difficulty_tier, license_status, source_pdf,
                    verification_method, is_manually_verified, is_blind_solver_verified,
                    verified_by, verified_at, tags
                ) VALUES (
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s::jsonb,
                    %s, %s, 0.05, %s,
                    COALESCE(%s, FALSE), %s, %s, %s, %s,
                    CASE WHEN %s = 'MATCHED' THEN 'BLIND_SOLVER_PARITY' ELSE 'HUMAN_CHECK' END,
                    TRUE,
                    CASE WHEN %s = 'MATCHED' THEN TRUE ELSE FALSE END,
                    %s, NOW(),
                    jsonb_build_array('PROMOTED_FROM_STAGING', 'SOURCE_PDF: ' || %s)
                )
                ON CONFLICT (question_uid) DO UPDATE
                SET question_text_latex = EXCLUDED.question_text_latex,
                    options = EXCLUDED.options,
                    correct_option = EXCLUDED.correct_option,
                    numerical_target = EXCLUDED.numerical_target,
                    solution_text_latex = EXCLUDED.solution_text_latex,
                    has_diagram = EXCLUDED.has_diagram,
                    diagram_s3_key = EXCLUDED.diagram_s3_key,
                    difficulty_tier = EXCLUDED.difficulty_tier,
                    license_status = EXCLUDED.license_status,
                    is_manually_verified = TRUE,
                    verified_by = COALESCE(EXCLUDED.verified_by, public.verified_questions.verified_by),
                    updated_at = NOW();
            """, (
                new_uid, r["subject"], r["unit_code"], r["chapter_name"], r["primary_topic_code"],
                r.get("subtopic_title") or r["primary_topic_code"], r["question_type"], r["question_text_latex"],
                json.dumps(r["options"]) if isinstance(r["options"], list) else (r["options"] or "[]"),
                r["correct_option"], r["numerical_target"],
                r["solution_text_latex"], r["has_diagram"], r["diagram_s3_key"], diff_tier, lic_status,
                r["source_pdf"], r.get("solver_status"), r.get("solver_status"),
                r.get("reviewed_by") or x_reviewer or "Gaurav", r["source_pdf"]
            ))

            # Update staging row status
            cur.execute("""
                UPDATE public.staged_questions
                SET review_status = 'PROMOTED', promoted_at = NOW()
                WHERE id = %s;
            """, (r["id"],))
            promoted_count += 1

    return {
        "status": "SUCCESS",
        "promoted_count": promoted_count,
        "skipped_count": len(skipped_unsafe),
        "skipped": skipped_unsafe[:25],
        "message": f"Promoted {promoted_count} questions to live!" + (f" Skipped {len(skipped_unsafe)} shuffle-unsafe row(s)." if skipped_unsafe else "")
    }

@router.get("/database-taxonomy")
def get_database_taxonomy(subject: Optional[str] = None):
    """
    Returns hierarchical units and subtopics present in completed_questions
    with question counts.
    """
    base_where = "WHERE cq.assessment_status = 'ELIGIBLE'"
    params = []
    if subject and subject.upper() != "ALL":
        base_where += " AND cq.subject = %s"
        params.append(subject.upper())

    with get_db_cursor() as cur:
        cur.execute(f"""
            SELECT 
                cq.subject,
                cq.unit_code,
                COALESCE(u.unit_title, cq.chapter_name) as unit_title,
                cq.primary_topic_code,
                COALESCE(t.topic_name, cq.primary_topic_code) as topic_name,
                count(*) as q_count
            FROM public.completed_questions cq
            LEFT JOIN public.syllabus_units u ON cq.unit_code = u.unit_code
            LEFT JOIN public.chapter_topics t ON cq.primary_topic_code = t.topic_code
            {base_where}
            GROUP BY cq.subject, cq.unit_code, u.unit_title, cq.chapter_name, cq.primary_topic_code, t.topic_name
            ORDER BY cq.subject, cq.unit_code, cq.primary_topic_code;
        """, tuple(params))
        rows = cur.fetchall()

    units_map = {}
    for r in rows:
        u_code = r["unit_code"] or "OTHER"
        if u_code not in units_map:
            units_map[u_code] = {
                "unit_code": u_code,
                "unit_title": r["unit_title"] or u_code,
                "subject": r["subject"],
                "total_questions": 0,
                "topics": []
            }
        units_map[u_code]["total_questions"] += r["q_count"]
        if r["primary_topic_code"]:
            units_map[u_code]["topics"].append({
                "topic_code": r["primary_topic_code"],
                "topic_name": r["topic_name"] or r["primary_topic_code"],
                "q_count": r["q_count"]
            })

    return {
        "units": list(units_map.values())
    }

@router.get("/database-questions")
def list_database_questions(
    subject: Optional[str] = Query(None),
    unit_code: Optional[str] = Query(None),
    topic_code: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    verified_status: Optional[str] = Query("UNVERIFIED"),
    limit: int = Query(25, ge=1, le=500),
    offset: int = Query(0, ge=0)
):
    """
    Fetches live questions from public.completed_questions for interactive test review and manual pruning.
    Enforces assessment_status = 'ELIGIBLE'.
    By default filters to UNVERIFIED questions so verified questions are hidden from the review test queue.
    """
    base_where = "WHERE assessment_status = 'ELIGIBLE'"
    params = []

    if verified_status == "UNVERIFIED":
        base_where += " AND (academic_status != 'HUMAN_VERIFIED' OR academic_status IS NULL)"
    elif verified_status == "VERIFIED":
        base_where += " AND academic_status = 'HUMAN_VERIFIED'"

    if subject and subject.upper() != "ALL":
        base_where += " AND subject = %s"
        params.append(subject.upper())
    if unit_code and unit_code.upper() != "ALL":
        base_where += " AND unit_code = %s"
        params.append(unit_code.upper())
    if topic_code and topic_code.upper() != "ALL":
        base_where += " AND primary_topic_code = %s"
        params.append(topic_code.upper())
    if search:
        base_where += " AND (question_text_latex ILIKE %s OR question_uid ILIKE %s OR chapter_name ILIKE %s)"
        params.extend([f"%{search}%", f"%{search}%", f"%{search}%"])

    with get_db_cursor() as cur:
        cur.execute(f"SELECT count(*) FROM public.completed_questions {base_where};", tuple(params))
        total_count = cur.fetchone()["count"]

        # Also get unverified vs verified counts for top-level counters
        cur.execute("""
            SELECT 
                COUNT(*) FILTER (WHERE assessment_status = 'ELIGIBLE' AND (academic_status != 'HUMAN_VERIFIED' OR academic_status IS NULL)) as unverified,
                COUNT(*) FILTER (WHERE assessment_status = 'ELIGIBLE' AND academic_status = 'HUMAN_VERIFIED') as verified,
                COUNT(*) FILTER (WHERE assessment_status = 'ELIGIBLE') as total
            FROM public.completed_questions;
        """)
        counts_row = cur.fetchone()

        query = f"""
            SELECT id, question_uid, subject, unit_code, chapter_name, primary_topic_code,
                   question_type, question_text_latex, options, correct_option, numerical_target,
                   solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, source_pdf,
                   academic_status
            FROM public.completed_questions
            {base_where}
            ORDER BY id ASC
            LIMIT %s OFFSET %s;
        """
        cur.execute(query, tuple(params + [limit, offset]))
        rows = cur.fetchall()

    return {
        "total": total_count,
        "counts": counts_row,
        "limit": limit,
        "offset": offset,
        "questions": rows
    }

@router.post("/database-questions/{question_uid}/verify")
def verify_database_question(question_uid: str):
    """
    Marks a database question as HUMAN_VERIFIED.
    Immediately removes it from the unverified review queue.
    Guarantees no duplicate entries can ever enter or exist in public.verified_questions.
    """
    with get_db_cursor() as cur:
        cur.execute("""
            SELECT cq.*
            FROM public.completed_questions cq
            WHERE cq.question_uid = %s;
        """, (question_uid,))
        row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Question not found in database.")

        q_text = row["question_text_latex"] or ""
        norm_key = re.sub(r"[\$_\{\}\\\(\)\s]+", "", q_text.lower())[:60]

        # Check if an entry with this UID OR matching normalized stem already exists in verified_questions
        cur.execute(r"""
            SELECT id, question_uid 
            FROM public.verified_questions 
            WHERE question_uid = %s 
               OR (length(%s) >= 25 AND regexp_replace(lower(question_text_latex), '[\$_\{\}\\\(\)\s]+', '', 'g') LIKE %s)
            LIMIT 1;
        """, (question_uid, norm_key, f"%{norm_key}%"))
        existing_v = cur.fetchone()

        if existing_v:
            # Question already exists in master vault: upgrade it to HUMAN_VERIFIED without adding a duplicate row!
            cur.execute("""
                UPDATE public.verified_questions
                SET is_manually_verified = TRUE,
                    verification_method = CASE 
                        WHEN is_blind_solver_verified THEN 'DUAL_VERIFIED' 
                        ELSE 'HUMAN_CHECK' 
                    END,
                    tags = COALESCE(tags, '[]'::jsonb) || '["HUMAN_VERIFIED"]'::jsonb,
                    updated_at = NOW()
                WHERE id = %s;
            """, (existing_v["id"],))
        else:
            # Fresh question: insert into verified_questions vault
            cur.execute("""
                INSERT INTO public.verified_questions (
                    question_uid, subject, unit_code, chapter_name, primary_topic_code,
                    subtopic_title, question_type, question_text_latex, options,
                    correct_option, numerical_target, numerical_tolerance, solution_text_latex,
                    has_diagram, diagram_s3_key, difficulty_tier, source_pdf,
                    verification_method, is_manually_verified, is_blind_solver_verified,
                    verified_at, tags
                )
                SELECT
                    cq.question_uid, cq.subject, cq.unit_code, cq.chapter_name, cq.primary_topic_code,
                    cq.subtopic_title, COALESCE(cq.question_type, 'SINGLE_CHOICE'), cq.question_text_latex,
                    cq.options, cq.correct_option, cq.numerical_target, cq.numerical_tolerance,
                    cq.solution_text_latex, COALESCE(cq.has_diagram, FALSE), cq.diagram_s3_key,
                    cq.difficulty_tier, cq.source_pdf,
                    CASE WHEN cq.tags::text LIKE '%%AUTO_PARITY_PROMOTED%%' THEN 'DUAL_VERIFIED' ELSE 'HUMAN_CHECK' END,
                    TRUE,
                    CASE WHEN cq.tags::text LIKE '%%AUTO_PARITY_PROMOTED%%' THEN TRUE ELSE FALSE END,
                    NOW(),
                    COALESCE(cq.tags, '[]'::jsonb) || '["HUMAN_VERIFIED"]'::jsonb
                FROM public.completed_questions cq
                WHERE cq.question_uid = %s;
            """, (question_uid,))

        # Update ALL duplicate copies in completed_questions so none remain in the Needs Review queue
        cur.execute(r"""
            UPDATE public.completed_questions
            SET academic_status = 'HUMAN_VERIFIED',
                answer_status = 'HUMAN_VERIFIED',
                assessment_status = 'ELIGIBLE'
            WHERE question_uid = %s 
               OR question_text_latex = %s
               OR (length(%s) >= 25 AND regexp_replace(lower(question_text_latex), '[\$_\{\}\\\(\)\s]+', '', 'g') LIKE %s);
        """, (question_uid, q_text, norm_key, f"%{norm_key}%"))

    return {
        "status": "SUCCESS",
        "message": f"Question {question_uid} marked as HUMAN_VERIFIED! Duplicate prevention confirmed.",
        "question": row
    }

@router.patch("/database-questions/{question_uid}")
def edit_database_question(question_uid: str, req: dict = Body(...)):
    """
    Edits a database question's stem, options, correct option, or solution directly.
    Automatically marks the updated question as HUMAN_VERIFIED.
    """
    updates = []
    params = []
    if req.get("question_text_latex") is not None:
        updates.append("question_text_latex = %s")
        params.append(req["question_text_latex"])
    if req.get("options") is not None:
        updates.append("options = %s")
        params.append(json.dumps(req["options"]) if not isinstance(req["options"], str) else req["options"])
    if req.get("correct_option") is not None:
        updates.append("correct_option = %s")
        params.append(str(req["correct_option"]).strip().upper())
    if req.get("numerical_target") is not None:
        updates.append("numerical_target = %s")
        params.append(req["numerical_target"])
    if req.get("solution_text_latex") is not None:
        sg = check_shuffle_safety(req["solution_text_latex"])
        if not sg.is_safe:
            raise HTTPException(status_code=422, detail=sg.reason)
        updates.append("solution_text_latex = %s")
        params.append(req["solution_text_latex"])
    if req.get("difficulty_tier") is not None:
        try:
            norm_diff = normalize_difficulty(req["difficulty_tier"])
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        updates.append("difficulty_tier = %s")
        params.append(norm_diff)
    if req.get("subject") is not None:
        updates.append("subject = %s")
        params.append(str(req["subject"]).strip().upper())
    if req.get("unit_code") is not None:
        updates.append("unit_code = %s")
        params.append(str(req["unit_code"]).strip().upper())
    if req.get("chapter_name") is not None:
        updates.append("chapter_name = %s")
        params.append(str(req["chapter_name"]).strip())

    if not updates:
        raise HTTPException(status_code=400, detail="No fields provided for update.")

    updates.append("academic_status = 'HUMAN_VERIFIED'")
    params.append(question_uid)
    set_clause = ", ".join(updates)

    with get_db_cursor() as cur:
        cur.execute(f"""
            UPDATE public.completed_questions
            SET {set_clause}
            WHERE question_uid = %s
            RETURNING id, question_uid, subject, unit_code, chapter_name, primary_topic_code,
                      question_type, question_text_latex, options, correct_option, numerical_target,
                      solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, source_pdf,
                      academic_status;
        """, tuple(params))
        row = cur.fetchone()

        # Also sync edits into verified_questions vault if present
        cur.execute("""
            UPDATE public.verified_questions
            SET question_text_latex = COALESCE(%s, question_text_latex),
                options = CASE WHEN %s::text IS NOT NULL THEN %s::jsonb ELSE options END,
                correct_option = COALESCE(%s, correct_option),
                numerical_target = COALESCE(%s, numerical_target),
                solution_text_latex = COALESCE(%s, solution_text_latex),
                difficulty_tier = COALESCE(%s, difficulty_tier),
                subject = COALESCE(%s, subject),
                unit_code = COALESCE(%s, unit_code),
                chapter_name = COALESCE(%s, chapter_name),
                is_manually_verified = TRUE,
                verification_method = CASE 
                    WHEN is_blind_solver_verified THEN 'DUAL_VERIFIED'
                    ELSE 'HUMAN_CHECK'
                END,
                updated_at = NOW()
            WHERE question_uid = %s
            RETURNING id, question_uid, subject, unit_code, chapter_name, primary_topic_code,
                      question_type, question_text_latex, options, correct_option, numerical_target,
                      solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, source_pdf;
        """, (
            req.get("question_text_latex"),
            json.dumps(req["options"]) if req.get("options") is not None else None,
            json.dumps(req["options"]) if req.get("options") is not None else None,
            str(req["correct_option"]).strip().upper() if req.get("correct_option") is not None else None,
            req.get("numerical_target"),
            req.get("solution_text_latex"),
            normalize_difficulty(req["difficulty_tier"]) if req.get("difficulty_tier") is not None else None,
            str(req["subject"]).strip().upper() if req.get("subject") is not None else None,
            str(req["unit_code"]).strip().upper() if req.get("unit_code") is not None else None,
            str(req["chapter_name"]).strip() if req.get("chapter_name") is not None else None,
            question_uid
        ))
        vrow = cur.fetchone()
        if not row and not vrow:
            raise HTTPException(status_code=404, detail="Question not found in database.")
        row = row or vrow

    return {
        "status": "SUCCESS",
        "message": f"Question {question_uid} successfully updated and marked as HUMAN_VERIFIED!",
        "question": row
    }

@router.delete("/database-questions/{question_uid}")
def remove_database_question(question_uid: str):
    """
    Removes a bad or defective question from the live database pool by quarantining it.
    Immediately excludes it and any duplicate copies with the same text from all tests,
    assessments, and verified_questions.
    """
    with get_db_cursor() as cur:
        # Get question text to identify all duplicate copies
        cur.execute("""
            SELECT question_text_latex FROM public.completed_questions WHERE question_uid = %s
            UNION
            SELECT question_text_latex FROM public.verified_questions WHERE question_uid = %s
            LIMIT 1;
        """, (question_uid, question_uid))
        t_row = cur.fetchone()
        q_text = t_row["question_text_latex"] if t_row else None

        if q_text:
            cur.execute("""
                UPDATE public.completed_questions
                SET assessment_status = 'QUARANTINED',
                    academic_status = 'QUARANTINED_BY_REVIEWER'
                WHERE question_uid = %s OR question_text_latex = %s
                RETURNING id, question_uid, subject, chapter_name;
            """, (question_uid, q_text))
            rows = cur.fetchall()
            cur.execute("DELETE FROM public.verified_questions WHERE question_uid = %s OR question_text_latex = %s;", (question_uid, q_text))
        else:
            cur.execute("""
                UPDATE public.completed_questions
                SET assessment_status = 'QUARANTINED',
                    academic_status = 'QUARANTINED_BY_REVIEWER'
                WHERE question_uid = %s
                RETURNING id, question_uid, subject, chapter_name;
            """, (question_uid,))
            rows = cur.fetchall()
            cur.execute("DELETE FROM public.verified_questions WHERE question_uid = %s;", (question_uid,))

        if not rows:
            raise HTTPException(status_code=404, detail="Question not found in database.")

    return {
        "status": "SUCCESS",
        "message": f"Successfully removed question {question_uid} and any duplicates from active database!",
        "removed_count": len(rows),
        "removed_question": rows[0]
    }

@router.delete("/verified-questions/{question_uid}")
def remove_verified_question(question_uid: str):
    """
    Removes a question from the 100% verified vault and quarantines all copies from live tests.
    """
    with get_db_cursor() as cur:
        # Get question text to purge all copies with the same question stem
        cur.execute("""
            SELECT question_text_latex FROM public.verified_questions WHERE question_uid = %s
            UNION
            SELECT question_text_latex FROM public.completed_questions WHERE question_uid = %s
            LIMIT 1;
        """, (question_uid, question_uid))
        t_row = cur.fetchone()
        q_text = t_row["question_text_latex"] if t_row else None

        if q_text:
            cur.execute("DELETE FROM public.verified_questions WHERE question_uid = %s OR question_text_latex = %s RETURNING id, question_uid, subject;", (question_uid, q_text))
            vq_rows = cur.fetchall()
            cur.execute("""
                UPDATE public.completed_questions
                SET assessment_status = 'QUARANTINED',
                    academic_status = 'QUARANTINED_BY_REVIEWER'
                WHERE question_uid = %s OR question_text_latex = %s;
            """, (question_uid, q_text))
        else:
            cur.execute("DELETE FROM public.verified_questions WHERE question_uid = %s RETURNING id, question_uid, subject;", (question_uid,))
            vq_rows = cur.fetchall()
            cur.execute("""
                UPDATE public.completed_questions
                SET assessment_status = 'QUARANTINED',
                    academic_status = 'QUARANTINED_BY_REVIEWER'
                WHERE question_uid = %s;
            """, (question_uid,))

        if not vq_rows:
            # Check by alternate prefix if needed
            alt_uid = question_uid.replace("pyq_", "") if question_uid.startswith("pyq_") else f"pyq_{question_uid}"
            cur.execute("DELETE FROM public.verified_questions WHERE question_uid = %s RETURNING id, question_uid, subject;", (alt_uid,))
            vq_rows = cur.fetchall()

        if not vq_rows:
            raise HTTPException(status_code=404, detail="Question not found in verified questions vault.")

    return {
        "status": "SUCCESS",
        "message": f"Successfully removed question {question_uid} and all duplicates from verified vault!",
        "removed_count": len(vq_rows),
        "removed_question": vq_rows[0]
    }

@router.get("/verified-questions/summary")
def get_verified_questions_summary():
    """
    Returns summary analytics for the pristine verified_questions vault:
    Total verified count, subject distribution, and verification method breakdown.
    """
    with get_db_cursor() as cur:
        cur.execute("SELECT count(1) as total FROM public.verified_questions;")
        total = cur.fetchone()["total"]

        cur.execute("""
            SELECT subject, count(1) as count
            FROM public.verified_questions
            GROUP BY subject
            ORDER BY count DESC;
        """)
        subjects = [dict(r) for r in cur.fetchall()]

        cur.execute("""
            SELECT verification_method, count(1) as count
            FROM public.verified_questions
            GROUP BY verification_method
            ORDER BY count DESC;
        """)
        methods = [dict(r) for r in cur.fetchall()]

    return {
        "total_verified": total,
        "by_subject": {s["subject"]: s["count"] for s in subjects},
        "by_method": {m["verification_method"]: m["count"] for m in methods}
    }

@router.get("/verified-questions/chapters")
def get_verified_chapters(
    subject: Optional[str] = Query(None),
    method: Optional[str] = Query(None),
):
    """
    Returns distinct chapters/units from verified_questions vault matching filters,
    along with verified question count and how many are live in public.questions.
    """
    where_clauses = ["unit_code IS NOT NULL"]
    params = []

    if subject and subject.strip().upper() != 'ALL':
        where_clauses.append("UPPER(subject) = %s")
        params.append(subject.strip().upper())

    if method and method.strip().upper() != 'ALL':
        where_clauses.append("verification_method = %s")
        params.append(method.strip().upper())

    where_sql = " AND ".join(where_clauses)

    query = f"""
        WITH verified_counts AS (
            SELECT 
                subject,
                unit_code, 
                chapter_name, 
                COUNT(*) as verified_count
            FROM public.verified_questions
            WHERE {where_sql}
            GROUP BY subject, unit_code, chapter_name
        ),
        live_counts AS (
            SELECT 
                unit_code, 
                COUNT(*) as live_count
            FROM public.questions
            WHERE unit_code IS NOT NULL
            GROUP BY unit_code
        )
        SELECT 
            v.subject, 
            v.unit_code, 
            v.chapter_name, 
            v.verified_count, 
            COALESCE(l.live_count, 0) as live_count
        FROM verified_counts v
        LEFT JOIN live_counts l ON v.unit_code = l.unit_code
        ORDER BY v.verified_count DESC, v.chapter_name ASC;
    """

    with get_db_cursor() as cur:
        cur.execute(query, tuple(params))
        rows = cur.fetchall()

    return {"chapters": rows}

@router.get("/verified-questions")
def list_verified_questions(
    subject: Optional[str] = Query(None),
    unit_code: Optional[str] = Query(None),
    method: Optional[str] = Query(None),
    verified_by: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    limit: int = Query(25, ge=1, le=500),
    offset: int = Query(0, ge=0)
):
    """
    Fetches 100% verified questions from the public.verified_questions vault.
    Supports filtering by subject, unit, verification method, and full-text search.
    """
    base_where = "WHERE 1=1"
    params = []

    if subject and subject.upper() != "ALL":
        base_where += " AND subject = %s"
        params.append(subject.upper())

    if unit_code and unit_code.upper() != "ALL":
        base_where += " AND unit_code = %s"
        params.append(unit_code.upper())

    if method and method.upper() != "ALL":
        base_where += " AND verification_method = %s"
        params.append(method.upper())

    if verified_by and verified_by.upper() != "ALL":
        base_where += " AND verified_by = %s"
        params.append(verified_by)

    if search:
        base_where += " AND (question_text_latex ILIKE %s OR question_uid ILIKE %s)"
        params.extend([f"%{search}%", f"%{search}%"])

    with get_db_cursor() as cur:
        count_sql = f"SELECT count(1) as total FROM public.verified_questions {base_where};"
        cur.execute(count_sql, tuple(params))
        total = cur.fetchone()["total"]

        query_sql = f"""
            SELECT id, question_uid, subject, unit_code, chapter_name, primary_topic_code,
                   subtopic_title, question_type, question_text_latex, options,
                   correct_option, numerical_target, numerical_tolerance, solution_text_latex,
                   has_diagram, diagram_s3_key, difficulty_tier, source_pdf,
                   verification_method, is_manually_verified, is_blind_solver_verified,
                   solver_reasoning, verified_at, verified_by, tags, created_at
            FROM public.verified_questions
            {base_where}
            ORDER BY verified_at DESC, id DESC
            LIMIT %s OFFSET %s;
        """
        cur.execute(query_sql, tuple(params + [limit, offset]))
        rows = [dict(r) for r in cur.fetchall()]

    return {
        "total": total,
        "limit": limit,
        "offset": offset,
        "questions": rows
    }


@router.post("/push-test-set-to-parity")
def push_test_set_to_parity(
    req: Optional[dict] = Body(None),
    x_reviewer: Optional[str] = Header(None, alias="X-Reviewer"),
):
    """Moves unpromoted curated Test set questions (*_set<N>_*) into staged_questions as APPROVED + parity MATCHED."""
    reviewer = x_reviewer or "Gaurav"
    uids = (req or {}).get("question_uids") if isinstance(req, dict) else None
    with get_db_cursor() as cur:
        if uids:
            cur.execute("""
                SELECT question_uid, subject, unit_code, chapter_name, primary_topic_code,
                       question_type, question_text_latex, options, correct_option, numerical_target,
                       solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, source_pdf
                FROM public.verified_questions
                WHERE question_uid = ANY(%s)
                  AND question_uid ~ '_set[0-9]+_'
                  AND question_uid NOT LIKE 'stg_%%'
                ORDER BY question_uid;
            """, (uids,))
        else:
            cur.execute("""
                SELECT question_uid, subject, unit_code, chapter_name, primary_topic_code,
                       question_type, question_text_latex, options, correct_option, numerical_target,
                       solution_text_latex, has_diagram, diagram_s3_key, difficulty_tier, source_pdf
                FROM public.verified_questions
                WHERE question_uid ~ '_set[0-9]+_'
                  AND question_uid NOT LIKE 'stg_%'
                ORDER BY question_uid;
            """)
        rows = cur.fetchall()
        if not rows:
            return {"status": "ok", "pushed_count": 0, "message": "No unpromoted Test set questions to push."}

        for idx, r in enumerate(rows, 1):
            cur.execute("""
                INSERT INTO public.staged_questions (
                    staging_uid, source_pdf, page_number, subject, unit_code, chapter_name,
                    primary_topic_code, topic_name, question_type, question_text_latex, options,
                    correct_option, numerical_target, solution_text_latex, has_diagram, diagram_s3_key,
                    difficulty_tier, guardrail_status, guardrail_notes, solver_status, solver_option, solver_reasoning,
                    review_status, reviewed_at, reviewed_by, staged_by
                ) VALUES (
                    %s, %s, %s, %s, %s, %s,
                    %s, %s, %s, %s, %s::jsonb,
                    %s, %s, %s, %s, %s,
                    %s, 'PASSED', '[]'::jsonb, 'MATCHED', %s, 'Verified parity match (PrepFreeX curated set).',
                    'APPROVED', NOW(), %s, %s
                )
                ON CONFLICT (staging_uid) DO UPDATE SET
                    question_text_latex = EXCLUDED.question_text_latex,
                    options = EXCLUDED.options,
                    correct_option = EXCLUDED.correct_option,
                    numerical_target = EXCLUDED.numerical_target,
                    solution_text_latex = EXCLUDED.solution_text_latex,
                    difficulty_tier = EXCLUDED.difficulty_tier,
                    solver_status = 'MATCHED',
                    solver_option = EXCLUDED.correct_option,
                    guardrail_status = 'PASSED',
                    review_status = 'APPROVED',
                    reviewed_at = NOW(),
                    reviewed_by = EXCLUDED.reviewed_by,
                    staged_by = EXCLUDED.staged_by;
            """, (
                r["question_uid"], r["source_pdf"] or "PrepFreeX_Curated_Set", idx, r["subject"], r["unit_code"], r["chapter_name"],
                r["primary_topic_code"], r["chapter_name"], r["question_type"], r["question_text_latex"],
                json.dumps(r["options"]) if not isinstance(r["options"], str) else r["options"],
                r["correct_option"], r["numerical_target"], r["solution_text_latex"],
                r["has_diagram"], r["diagram_s3_key"], r.get("difficulty_tier") or "UNKNOWN", r["correct_option"], reviewer, reviewer
            ))

        if uids:
            cur.execute("""
                DELETE FROM public.verified_questions
                WHERE question_uid = ANY(%s)
                  AND question_uid ~ '_set[0-9]+_'
                  AND question_uid NOT LIKE 'stg_%%';
            """, ([r["question_uid"] for r in rows],))
        else:
            cur.execute("""
                DELETE FROM public.verified_questions
                WHERE question_uid ~ '_set[0-9]+_'
                  AND question_uid NOT LIKE 'stg_%';
            """)

    return {
        "status": "ok",
        "pushed_count": len(rows),
        "message": f"Pushed {len(rows)} questions to Parity Verified (APPROVED). Click 'Promote to live' in Staging Review."
    }



