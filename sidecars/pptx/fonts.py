"""
PowerPoint-safe font allowlist — Python mirror of
`worker-engine/src/export/font-allowlist.ts`.

Keep these two files in sync. Tested in `tests/test_fonts.py`; an extra TS test
asserts the constants match (`__tests__/font-allowlist-parity.test.ts` reads
this file as text and verifies set equality).
"""

from __future__ import annotations


PPT_SAFE_FONTS: tuple[str, ...] = (
    # Sans-serif
    "Arial",
    "Calibri",
    "Verdana",
    "Tahoma",
    # Serif
    "Times New Roman",
    "Georgia",
    "Cambria",
    # Mono
    "Courier New",
    "Consolas",
)

# Calibri is PowerPoint's own default body font.
DEFAULT_PPT_FONT: str = "Calibri"


def resolve_safe_font(font_family: str | None) -> str:
    """Resolve a fontFamily string to a safe value.

    Accepts a CSS font stack (`"Arial, sans-serif"`) and picks the first
    allowlisted token. Falls back to `DEFAULT_PPT_FONT` if no token is in the
    allowlist. Matching is case-insensitive; canonical casing is returned.
    """
    if not isinstance(font_family, str) or not font_family.strip():
        return DEFAULT_PPT_FONT
    tokens = [t.strip().strip('"').strip("'") for t in font_family.split(",")]
    safe_lower = {f.lower(): f for f in PPT_SAFE_FONTS}
    for token in tokens:
        if not token:
            continue
        match = safe_lower.get(token.lower())
        if match:
            return match
    return DEFAULT_PPT_FONT


def is_allowed_font(font_family: str | None) -> bool:
    if not isinstance(font_family, str) or not font_family.strip():
        return False
    first = font_family.split(",")[0].strip().strip('"').strip("'")
    if not first:
        return False
    return any(first.lower() == f.lower() for f in PPT_SAFE_FONTS)
