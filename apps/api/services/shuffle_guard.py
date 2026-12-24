"""Contextual shuffle-safety guardrail for question solutions.

Distinguishes genuine dynamic answer-option references (including math-wrapped
letters, numeric option indices, positional references, and bare answer-letter
declarations) from legitimate scientific/mathematical labels (e.g., 'Vitamin B',
'Point A', 'Case B', 'Group A', 'Statement I is true').
"""
from __future__ import annotations

import re
from dataclasses import dataclass

VALID_DIFFICULTIES = {"EASY", "MEDIUM", "HARD"}

# Explicit answer-option references (never suppressed by nearby scientific labels):
# Matches: Option B, option $B$, Option (B), Option (2), choice [C], alternative D
_OPTION_LETTER_RE = re.compile(
    r"\b(?:option|choice|alternative)\s*[:(\[$]*\s*(?:\\text\{)?([A-D1-4])\}?\s*[\]$)]?(?=\b|[\s.,;:!?])",
    re.IGNORECASE,
)

# Positional option/choice/expression references:
# Matches: first/second/third/fourth/last/next/previous/above/below/following/preceding/former/latter
# followed by option/choice/alternative/expression
_OPTION_POS_RE = re.compile(
    r"\b(?:the\s+)?(?:first|second|third|fourth|last|next|previous|above|below|following|preceding|former|latter)\s+(?:option|choice|alternative|expression)\b",
    re.IGNORECASE,
)

# Bare answer-letter declarations:
# Matches: "Hence (C) is correct", "Only B is correct", "Answer is D", "correct option is A"
# Keep case-sensitive for bare letters after "so/thus/therefore/hence" so math variables like "so $a = 2$" never false-positive.
_ANSWER_IS_LETTER_RE = re.compile(
    r"(?:(?i:\b(?:correct\s+(?:answer|option|choice)\s+(?:is|=)|answer\s*(?:is|:|=)\s*))\(?\$?(?:\\text\{)?([A-D])\}?\$?\)?(?=\b|[\s.,;:!?]|$)"
    r"|(?i:\b(?:hence|therefore|thus|so|only)\s+)\(?\$?(?:\\text\{)?([A-D])\}?\$?\)?(?i:\s+is\s+correct))"
)

# Ambiguous positional answer references (flagged for contextual review):
_AMBIGUOUS_POS_RE = re.compile(
    r"\b(?:the\s+)?(?:first|second|third|fourth|last|next|previous)\s+(?:answer|one)\b",
    re.IGNORECASE,
)

# Legitimate scientific/mathematical contexts (used ONLY when checking bare-letter patterns, never explicit Option/Choice)
_SCIENTIFIC_EXCLUSION_RE = re.compile(
    r"\b(?:vitamin|group|block|blood\s+group|point|line|plane|set|matrix|vector|atom|sample|vessel|bulb|car|train|particle|body|person|state|phase|curve|graph|ellipse|circle|region|part)\s+[A-D]\b",
    re.IGNORECASE,
)


@dataclass
class ShuffleGuardResult:
    is_safe: bool
    flagged_phrases: list[str]
    ambiguous_phrases: list[str]
    reason: str


def check_shuffle_safety(solution_text: str | None) -> ShuffleGuardResult:
    """Return ShuffleGuardResult indicating whether solution text is safe under option shuffling."""
    if not solution_text or not solution_text.strip():
        return ShuffleGuardResult(True, [], [], "empty_solution")

    flagged: list[str] = []
    ambiguous: list[str] = []

    # 1. Explicit Option/Choice/Alternative references are NEVER suppressed by nearby scientific labels
    for m in _OPTION_LETTER_RE.finditer(solution_text):
        flagged.append(m.group(0).strip())

    # 2. Positional option/choice/expression references
    for m in _OPTION_POS_RE.finditer(solution_text):
        flagged.append(m.group(0).strip())

    # 3. Bare answer-letter declarations (e.g. "Hence (C) is correct", "Only B is correct", "Answer is D")
    for m in _ANSWER_IS_LETTER_RE.finditer(solution_text):
        # Ensure the matched letter itself isn't preceded directly by a scientific noun like "Hence Point A is..."
        prefix = solution_text[max(0, m.start() - 12):m.start() + len(m.group(0))]
        if not _SCIENTIFIC_EXCLUSION_RE.search(prefix) or "is correct" in m.group(0).lower() or "answer" in m.group(0).lower():
            flagged.append(m.group(0).strip())

    # 4. Ambiguous positional references flagged for contextual review
    for m in _AMBIGUOUS_POS_RE.finditer(solution_text):
        ambiguous.append(m.group(0).strip())

    if flagged or ambiguous:
        unique_flagged = list(dict.fromkeys(flagged))
        unique_ambig = list(dict.fromkeys(ambiguous))
        all_items = unique_flagged + [f"[AMBIGUOUS] {a}" for a in unique_ambig]
        return ShuffleGuardResult(
            is_safe=False,
            flagged_phrases=unique_flagged,
            ambiguous_phrases=unique_ambig,
            reason=f"Solution contains shuffle-unsafe option reference(s): {', '.join(all_items)}",
        )
    return ShuffleGuardResult(True, [], [], "ok")


def normalize_difficulty(val: str | None, *, allow_unknown: bool = False) -> str:
    """Validate difficulty_tier without silently coercing unknown/invalid values to MEDIUM."""
    if val is None or not str(val).strip():
        if allow_unknown:
            return "UNKNOWN"
        raise ValueError("difficulty_tier is required (EASY, MEDIUM, HARD)")
    norm = str(val).strip().upper()
    if norm in VALID_DIFFICULTIES:
        return norm
    if allow_unknown and norm == "UNKNOWN":
        return "UNKNOWN"
    raise ValueError(f"Invalid difficulty_tier '{val}'. Must be EASY, MEDIUM, or HARD.")
