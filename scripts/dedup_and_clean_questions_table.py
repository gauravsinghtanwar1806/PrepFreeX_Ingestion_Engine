"""
Dry-run / Cleanup script for public.questions (9,366 rows):
1. Checks schema & FKs referencing public.questions.
2. Deletes rows matching public.verified_questions (by UID or normalized stem).
3. Deletes internal duplicates within public.questions (keeping best 1 copy).
4. Deletes broken questions or wrong KaTeX (unbalanced $, raw LaTeX outside math,
   unmatched braces, missing options/answers, omission placeholders).
"""

from __future__ import annotations
import sys
import re
import json
import difflib
from collections import defaultdict
import psycopg

from engines.shared.config import settings
import scripts.ingest_2024_chapters as base24

OMISSION_WORDS = (
    "omitted", "(definition omitted)", "[image]", "image omitted",
    "refer image", "graph omitted", "diagram omitted", "placeholder",
    "[solute", "[compound", "[blank", "[value", "[missing",
)

def norm_stem(text: str) -> str:
    s = re.sub(r"\\(?:text|mathrm|mathbf|mathbb)\{([^}]*)\}", r"\1", text or "")
    return re.sub(r"[^a-z0-9]", "", s.lower())[:120]

def norm_prefix(text: str) -> str:
    return norm_stem(text)[:75]

def has_unmatched_braces_in_math(s: str) -> bool:
    for m in re.finditer(r"\$\$([\s\S]*?)\$\$|\$([^$]*)\$", s or ""):
        body = m.group(1) if m.group(1) is not None else m.group(2)
        cleaned = body.replace(r"\{", "").replace(r"\}", "")
        depth = 0
        for ch in cleaned:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth < 0:
                    return True
        if depth != 0:
            return True
    return False

def is_broken_or_bad_katex(stem: str, qtype: str, opts_raw, copt, nt, has_diag: bool, diag_key: str | None) -> str | None:
    if not stem or len(stem.strip()) < 20:
        return "empty_or_short_stem"
    if "\x08" in stem or "\\ce{" in stem:
        return "bad_latex_escape_or_ce"
    low = stem.lower()
    for w in OMISSION_WORDS:
        if w in low:
            return f"omission_placeholder:{w}"
    if not base24.has_balanced_math_delimiters(stem):
        return "unbalanced_math_stem"
    if base24.has_raw_latex_outside_math(stem):
        return "raw_latex_outside_math_stem"
    if has_unmatched_braces_in_math(stem):
        return "unmatched_braces_stem"

    qt = (qtype or "SINGLE_CHOICE").upper()
    is_num = ("NUM" in qt or "INT" in qt)
    if is_num:
        if nt is None and (not copt or not str(copt).strip()):
            return "missing_numerical_answer"
    else:
        opts = opts_raw if isinstance(opts_raw, list) else json.loads(opts_raw or "[]")
        if len(opts) != 4:
            return f"bad_options_count:{len(opts)}"
        texts = []
        for o in opts:
            ot = (o if isinstance(o, str) else (o.get("text") or "")).strip()
            o_img = None if isinstance(o, str) else o.get("image_s3_key")
            if not ot and not o_img:
                return "empty_option"
            if ot:
                if "\\ce{" in ot:
                    return "bad_ce_in_option"
                if not base24.has_balanced_math_delimiters(ot):
                    return "unbalanced_math_option"
                if base24.has_raw_latex_outside_math(ot):
                    return "raw_latex_outside_math_option"
                if has_unmatched_braces_in_math(ot):
                    return "unmatched_braces_option"
            texts.append(ot or str(o_img))
        if len(set(texts)) != 4:
            return "duplicate_options"
        if not copt or str(copt).strip().upper() not in ("A", "B", "C", "D", "1", "2", "3", "4"):
            return f"missing_or_invalid_correct_option:{copt}"

    return None

def main():
    apply_delete = "--delete" in sys.argv
    with psycopg.connect(settings.database_url) as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT tc.table_name, kcu.column_name, rc.delete_rule
                FROM information_schema.table_constraints tc
                JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
                JOIN information_schema.referential_constraints rc ON tc.constraint_name = rc.constraint_name
                JOIN information_schema.constraint_column_usage ccu ON rc.unique_constraint_name = ccu.constraint_name
                WHERE ccu.table_name = 'questions' AND ccu.table_schema = 'public'
            """)
            fks = cur.fetchall()
            print("FKs referencing public.questions:", fks)

            cur.execute("SELECT question_uid, unit_code, question_text_latex FROM public.verified_questions")
            ver_rows = cur.fetchall()

            cur.execute("""
                SELECT id, question_uid, subject, unit_code, question_type,
                       question_text_latex, options, correct_option, numerical_target,
                       solution_text_latex, has_diagram, diagram_s3_key
                FROM public.questions
                ORDER BY id
            """)
            q_rows = cur.fetchall()

    print(f"Loaded {len(ver_rows)} verified_questions and {len(q_rows)} public.questions.")

    ver_uids = {r[0] for r in ver_rows if r[0]}
    ver_norms = set()
    ver_by_unit = defaultdict(list)
    for uid, uc, st in ver_rows:
        if not st:
            continue
        ns = norm_stem(st)
        if ns:
            ver_norms.add(ns)
            if uc:
                ver_by_unit[uc].append(ns)
        pfx = norm_prefix(st)
        if len(pfx) >= 45:
            ver_norms.add(pfx)

    del_verified_match = []
    del_broken = []
    broken_reasons = defaultdict(int)
    survivors_after_ver_and_broken = []

    for row in q_rows:
        qid, uid, subj, uc, qtype, stem, opts, copt, nt, sol, has_diag, diag_key = row
        # 1. Matches verified_questions?
        ns = norm_stem(stem or "")
        pfx = norm_prefix(stem or "")
        is_ver_match = False
        if uid and uid in ver_uids:
            is_ver_match = True
        elif ns and ns in ver_norms:
            is_ver_match = True
        elif len(pfx) >= 45 and pfx in ver_norms:
            is_ver_match = True
        elif ns and uc:
            for vns in ver_by_unit.get(uc, []):
                if abs(len(ns) - len(vns)) <= 15 and ns[:10] == vns[:10]:
                    sm = difflib.SequenceMatcher(None, ns, vns)
                    if sm.quick_ratio() > 0.78 and sm.ratio() > 0.78:
                        is_ver_match = True
                        break
        if is_ver_match:
            del_verified_match.append((qid, uid, subj, (stem or "")[:70]))
            continue

        # 2. Broken / wrong KaTeX?
        reason = is_broken_or_bad_katex(stem or "", qtype, opts, copt, nt, bool(has_diag), diag_key)
        if reason:
            del_broken.append((qid, reason, subj, (stem or "")[:70]))
            broken_reasons[reason.split(":")[0]] += 1
            continue

        survivors_after_ver_and_broken.append(row)

    # 3. Internal duplicates among survivors (keep best copy: has solution, lowest id)
    survivors_after_ver_and_broken.sort(key=lambda r: (0 if (r[9] and len(r[9].strip()) > 10) else 1, r[0]))
    seen_norms = set()
    seen_by_unit = defaultdict(list)
    del_internal_dup = []
    final_keep = []

    for row in survivors_after_ver_and_broken:
        qid, uid, subj, uc, qtype, stem, opts, copt, nt, sol, has_diag, diag_key = row
        ns = norm_stem(stem or "")
        pfx = norm_prefix(stem or "")
        dup = False
        if ns in seen_norms or (len(pfx) >= 45 and pfx in seen_norms):
            dup = True
        elif uc:
            for old_ns in seen_by_unit.get(uc, []):
                if abs(len(ns) - len(old_ns)) <= 12 and ns[:10] == old_ns[:10]:
                    sm = difflib.SequenceMatcher(None, ns, old_ns)
                    if sm.quick_ratio() > 0.85 and sm.ratio() > 0.85:
                        dup = True
                        break
        if dup:
            del_internal_dup.append((qid, uid, subj, (stem or "")[:70]))
        else:
            seen_norms.add(ns)
            if len(pfx) >= 45:
                seen_norms.add(pfx)
            if uc:
                seen_by_unit[uc].append(ns)
            final_keep.append(row)

    all_delete_ids = [r[0] for r in del_verified_match] + [r[0] for r in del_broken] + [r[0] for r in del_internal_dup]
    print("\n=== SCAN SUMMARY ===")
    print(f"Matches verified_questions : {len(del_verified_match)}")
    print(f"Internal duplicates        : {len(del_internal_dup)}")
    print(f"Broken / wrong KaTeX       : {len(del_broken)}")
    for k, v in sorted(broken_reasons.items(), key=lambda x: -x[1]):
        print(f"  - {k}: {v}")
    print(f"TOTAL TO DELETE            : {len(all_delete_ids)}")
    print(f"REMAINING CLEAN UNIQUE     : {len(final_keep)}")

    if apply_delete and all_delete_ids:
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                # Delete in batches
                cur.execute("DELETE FROM public.questions WHERE id = ANY(%s)", (all_delete_ids,))
                deleted = cur.rowcount
            conn.commit()
        print(f"\nDELETED {deleted} rows from public.questions!")
    elif not apply_delete:
        print("\nDry-run mode only. Re-run with --delete to execute deletions.")

if __name__ == "__main__":
    main()
