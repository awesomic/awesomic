"""
Tests for sidecars/pptx/fonts.py.

Mirror of `worker-engine/src/export/__tests__/font-allowlist.test.ts`.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fonts import (  # noqa: E402
    DEFAULT_PPT_FONT,
    PPT_SAFE_FONTS,
    is_allowed_font,
    resolve_safe_font,
)


# ---------------------------------------------------------------------------
# Allowlist shape
# ---------------------------------------------------------------------------


def test_nine_fonts_all_unique() -> None:
    assert len(PPT_SAFE_FONTS) == 9
    assert len(set(PPT_SAFE_FONTS)) == 9


def test_default_is_in_the_allowlist() -> None:
    assert DEFAULT_PPT_FONT in PPT_SAFE_FONTS


def test_default_is_calibri() -> None:
    assert DEFAULT_PPT_FONT == "Calibri"


# ---------------------------------------------------------------------------
# resolve_safe_font
# ---------------------------------------------------------------------------


def test_resolve_nullish_returns_default() -> None:
    assert resolve_safe_font(None) == "Calibri"
    assert resolve_safe_font("") == "Calibri"
    assert resolve_safe_font("   ") == "Calibri"


def test_resolve_exact_allowlist_match() -> None:
    assert resolve_safe_font("Arial") == "Arial"
    assert resolve_safe_font("Georgia") == "Georgia"


def test_resolve_case_insensitive_returns_canonical() -> None:
    assert resolve_safe_font("arial") == "Arial"
    assert resolve_safe_font("TIMES NEW ROMAN") == "Times New Roman"


def test_resolve_picks_first_allowlisted_token_in_stack() -> None:
    assert resolve_safe_font("Arial, sans-serif") == "Arial"
    assert resolve_safe_font("Inter, Calibri, sans-serif") == "Calibri"
    assert resolve_safe_font('"Helvetica Neue", Arial, sans-serif') == "Arial"


def test_resolve_no_match_returns_default() -> None:
    assert resolve_safe_font("Inter, sans-serif") == "Calibri"
    assert resolve_safe_font("Comic Sans MS") == "Calibri"


# ---------------------------------------------------------------------------
# is_allowed_font
# ---------------------------------------------------------------------------


def test_is_allowed_font_true_for_first_token() -> None:
    assert is_allowed_font("Arial") is True
    assert is_allowed_font("arial, sans-serif") is True
    assert is_allowed_font('"Times New Roman"') is True


def test_is_allowed_font_false_for_unknown_or_empty() -> None:
    assert is_allowed_font(None) is False
    assert is_allowed_font("") is False
    assert is_allowed_font("Inter") is False
    assert is_allowed_font("Comic Sans MS") is False
