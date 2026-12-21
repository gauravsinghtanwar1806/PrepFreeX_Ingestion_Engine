"""Add difficulty_tier to staged_questions

Revision ID: c8f1a2d9e4b7
Revises: bcd02ae1f0b3
Create Date: 2026-12-17 19:30:00.000000
"""
from alembic import op
import sqlalchemy as sa

revision = "c8f1a2d9e4b7"
down_revision = "bcd02ae1f0b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "staged_questions",
        sa.Column("difficulty_tier", sa.String(length=20), nullable=True),
    )
    op.create_check_constraint(
        "ck_staged_questions_difficulty_tier",
        "staged_questions",
        "difficulty_tier IS NULL OR difficulty_tier IN ('EASY', 'MEDIUM', 'HARD', 'UNKNOWN')",
    )


def downgrade() -> None:
    op.drop_constraint(
        "ck_staged_questions_difficulty_tier",
        "staged_questions",
        type_="check",
    )
    op.drop_column("staged_questions", "difficulty_tier")
