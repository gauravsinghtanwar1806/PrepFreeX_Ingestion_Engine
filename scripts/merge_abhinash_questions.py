"""
Idempotent migration script to merge Abhinash's exported questions and images
into PrepFreeX (public.verified_questions + Neon Object Storage).
"""
import json
import os
import re
import sys
import zipfile
from collections import defaultdict
import psycopg

from engines.shared.config import settings
from engines.shared.storage import S3ObjectStorage
import scripts.dedup_and_clean_questions_table as dclean

IMG_SRC_RE = re.compile(
    r"<img\b[^>]*src=['\"][^'\"]*jee-clean-vault/([^'\"\s>?]+)(?:\?[^'\"]*)?['\"][^>]*>",
    re.IGNORECASE,
)
NUM_TO_LET = {"1": "A", "2": "B", "3": "C", "4": "D"}


def clean_html_latex(txt: str) -> str:
    if not txt:
        return ""
    t = IMG_SRC_RE.sub("", txt)
    t = re.sub(r"<br\s*/?>|</tr>", "\n", t, flags=re.IGNORECASE)
    t = re.sub(r"</t[dh]>", " | ", t, flags=re.IGNORECASE)
    t = re.sub(r"</?(?:b|strong|i|em|span|u)[^>]*>", "", t, flags=re.IGNORECASE)
    t = re.sub(r"</?(?:div|p|ul|li|table|thead|tbody|tr|th|td)[^>]*>", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\\\((.+?)\\\)", lambda m: "$" + m.group(1).strip() + "$", t, flags=re.DOTALL)
    t = re.sub(r"\\\[(.+?)\\\]", lambda m: "$$" + m.group(1).strip() + "$$", t, flags=re.DOTALL)
    t = re.sub(r" \|\s*\n", "\n", t)
    t = re.sub(r"[ \t]+\n", "\n", t)
    t = re.sub(r"\n[ \t]+", "\n", t)
    return re.sub(r" {2,}", " ", re.sub(r"\n{3,}", "\n\n", t)).strip()


def norm_qtype(raw_qt: str | None) -> str:
    qt = (raw_qt or "SINGLE_CHOICE").strip().upper()
    if qt in ("NUMERICAL", "NUMERICAL_VALUE", "INTEGER"):
        return "NUMERICAL_VALUE"
    return "SINGLE_CHOICE"


def main():
    db_url = os.environ.get("TARGET_DATABASE_URL") or settings.database_url
    s3_endpoint = os.environ.get("TARGET_S3_ENDPOINT") or settings.neon_endpoint_url_s3
    export_path = os.environ.get("FRIEND_EXPORT_JSON", r"c:\Users\HP\Downloads\friend_questions_export.json")
    zip_path = os.environ.get("FRIEND_IMAGES_ZIP", r"c:\Users\HP\Downloads\friend_images.zip")
    skip_upload = "--skip-upload" in sys.argv

    with open(export_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    all_rows = [(r, "questions") for r in data["questions"]] + [
        (r, "complete_paper_questions") for r in data["complete_paper_questions"]
    ]

    with zipfile.ZipFile(zip_path, "r") as zf:
        zip_files = {n: zf.read(n) for n in zf.namelist() if not n.endswith("/") and n != "manifest.json"}

    storage = S3ObjectStorage(
        endpoint_url=s3_endpoint,
        aws_access_key_id=os.getenv("AWS_ACCESS_KEY_ID"),
        aws_secret_access_key=os.getenv("AWS_SECRET_ACCESS_KEY"),
        region_name=settings.neon_region or os.getenv("AWS_REGION", "ap-southeast-1"),
        use_ssl=True,
        addressing_style="path",
    )
    bucket = settings.neon_storage_bucket

    if not skip_upload:
        uploaded = 0
        skipped_exists = 0
        for rel_key, raw_bytes in zip_files.items():
            obj_key = f"question-assets/abhinash/{rel_key}"
            if storage.exists(bucket, obj_key):
                skipped_exists += 1
                continue
            ctype = "image/png" if rel_key.lower().endswith(".png") else "image/jpeg"
            storage.put_object(bucket, obj_key, raw_bytes, content_type=ctype)
            uploaded += 1
        print(f"Images uploaded to {bucket} ({s3_endpoint}): {uploaded} new, {skipped_exists} already existed.")

    stats = defaultdict(int)
    to_insert = []
    inserted_norms = set()

    with psycopg.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute("ALTER TABLE public.verified_questions ADD COLUMN IF NOT EXISTS verified_by VARCHAR;")
            cur.execute("""
                UPDATE public.verified_questions
                SET verified_by = 'Gaurav'
                WHERE verified_by IS NULL
                  AND (is_manually_verified = true OR verification_method IN ('HUMAN_CHECK', 'DUAL_VERIFIED'));
            """)
            print(f"Backfilled verified_by='Gaurav' on {cur.rowcount} existing human-verified rows.")

            cur.execute("""
                SELECT ct.topic_code, ct.unit_code, su.unit_title, ct.topic_name
                FROM public.chapter_topics ct
                JOIN public.syllabus_units su ON su.unit_code = ct.unit_code
                WHERE ct.active = true
            """)
            canonical_topics = {r[0]: (r[1], r[2], r[3]) for r in cur.fetchall()}

            cur.execute("SELECT question_uid, question_text_latex FROM public.verified_questions")
            existing_uids = set()
            ver_norms = set()
            for uid, st in cur.fetchall():
                existing_uids.add(uid)
                ver_norms.add(dclean.norm_stem(st or ""))
                p = dclean.norm_prefix(st or "")
                if len(p) >= 45:
                    ver_norms.add(p)

            seen_friend = set()
            for row, src_tbl in all_rows:
                stem_raw = row.get("question_text_latex") or ""
                sol_raw = row.get("solution_text_latex") or ""
                stem_imgs = IMG_SRC_RE.findall(stem_raw)
                diag_rel = row.get("diagram_s3_key") or (stem_imgs[0] if stem_imgs else None)
                diag_key = f"question-assets/abhinash/{diag_rel}" if diag_rel else None

                stem_clean = clean_html_latex(stem_raw)
                sol_clean = clean_html_latex(sol_raw)
                ns = dclean.norm_stem(stem_clean)
                pfx = dclean.norm_prefix(stem_clean)
                if not ns:
                    stats["empty_stem"] += 1
                    continue
                if ns in seen_friend or (len(pfx) >= 45 and pfx in seen_friend):
                    stats["internal_dup_friend"] += 1
                    continue
                seen_friend.add(ns)
                if len(pfx) >= 45:
                    seen_friend.add(pfx)

                if ns in ver_norms or (len(pfx) >= 45 and pfx in ver_norms):
                    stats["dup_with_verified"] += 1
                    continue

                qtype = norm_qtype(row.get("question_type"))
                opts_out = []
                missing_img = False
                if diag_rel and diag_rel not in zip_files:
                    missing_img = True

                for i, o in enumerate(row.get("options") or []):
                    if isinstance(o, dict):
                        raw_ot = o.get("option_text") or o.get("text") or ""
                        o_imgs = IMG_SRC_RE.findall(raw_ot)
                        o_rel = o.get("image_s3_key") or (o_imgs[0] if o_imgs else None)
                        if o_rel and o_rel not in zip_files:
                            missing_img = True
                        raw_k = str(o.get("option_key") or o.get("key") or (i + 1)).strip().upper()
                        k = NUM_TO_LET.get(raw_k, raw_k)
                        opts_out.append({
                            "key": k,
                            "text": clean_html_latex(raw_ot),
                            "image_s3_key": f"question-assets/abhinash/{o_rel}" if o_rel else None,
                        })

                if missing_img:
                    stats["missing_zip_img"] += 1
                    continue

                copt = row.get("correct_option")
                if qtype == "SINGLE_CHOICE" and copt is not None:
                    cs = str(copt).strip().upper()
                    copt = NUM_TO_LET.get(cs, cs)
                elif qtype == "NUMERICAL_VALUE":
                    copt = None

                has_diag = bool(diag_key) or any(o.get("image_s3_key") for o in opts_out)
                katex_err = dclean.is_broken_or_bad_katex(
                    stem_clean,
                    "NUMERICAL" if qtype == "NUMERICAL_VALUE" else "SINGLE_CHOICE",
                    opts_out,
                    copt,
                    row.get("numerical_target"),
                    has_diag,
                    diag_key,
                )
                if katex_err:
                    stats[f"katex_skip:{katex_err}"] += 1
                    continue

                uid = row.get("question_uid") or f"ABH_{row.get('id')}"
                if uid in existing_uids:
                    uid = f"ABH_{uid}"
                existing_uids.add(uid)

                tags = row.get("tags") if isinstance(row.get("tags"), dict) else {}
                tags.update({
                    "abhinash_source_table": src_tbl,
                    "abhinash_source_id": row.get("id"),
                    "paper_name": row.get("paper_name"),
                    "source_year": row.get("source_year"),
                    "source_shift": row.get("source_shift"),
                })

                raw_sub = row.get("subtopic_id") or ""
                canon_tc = re.sub(r"^SUB_([A-Z]+)_([0-9]+)_([0-9]+)$", r"\1_U\2_T\3", raw_sub)
                uc_val, ch_val, sub_val = canonical_topics.get(
                    canon_tc, (row.get("unit_code"), row.get("chapter_name"), row.get("subtopic_title"))
                )
                tc_val = canon_tc if canon_tc in canonical_topics else raw_sub

                to_insert.append((
                    uid,
                    (row.get("subject") or "CHEMISTRY").upper(),
                    uc_val,
                    ch_val,
                    tc_val,
                    sub_val,
                    qtype,
                    stem_clean,
                    json.dumps(opts_out),
                    copt,
                    row.get("numerical_target"),
                    row.get("numerical_tolerance") or 0,
                    sol_clean,
                    has_diag,
                    diag_key,
                    row.get("difficulty_tier") or "MEDIUM",
                    row.get("source_pdf"),
                    json.dumps(tags),
                ))
                inserted_norms.add(ns)
                if len(pfx) >= 45:
                    inserted_norms.add(pfx)

            cur.executemany("""
                INSERT INTO public.verified_questions (
                    question_uid, subject, unit_code, chapter_name, primary_topic_code,
                    subtopic_title, question_type, question_text_latex, options,
                    correct_option, numerical_target, numerical_tolerance, solution_text_latex,
                    has_diagram, diagram_s3_key, difficulty_tier, source_pdf,
                    verification_method, is_manually_verified, is_blind_solver_verified,
                    verified_by, verified_at, tags
                ) VALUES (
                    %s, %s, %s, %s, %s,
                    %s, %s, %s, %s::jsonb,
                    %s, %s, %s, %s,
                    %s, %s, %s, %s,
                    'HUMAN_CHECK', true, false,
                    'Abhinash', NOW(), %s::jsonb
                )
                ON CONFLICT (question_uid) DO NOTHING
            """, to_insert)
            stats["inserted_verified"] = cur.rowcount

            # Remove matching unverified duplicates from public.questions
            cur.execute("SELECT id, question_text_latex FROM public.questions")
            dup_q_ids = []
            for qid, qstem in cur.fetchall():
                qns = dclean.norm_stem(qstem or "")
                qpfx = dclean.norm_prefix(qstem or "")
                if qns in inserted_norms or (len(qpfx) >= 45 and qpfx in inserted_norms):
                    dup_q_ids.append(qid)
            if dup_q_ids:
                cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (dup_q_ids,))
                stats["removed_from_public_questions"] = cur.rowcount
        conn.commit()

    print("Migration stats:", dict(stats))


if __name__ == "__main__":
    main()
