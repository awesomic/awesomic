"""
PPTX render core — slide spec dict → .pptx bytes.

Coordinate system:
    Worker sends positions in CSS pixels at 96 dpi (the Playwright viewport
    space). PowerPoint uses EMU (English Metric Units): 914,400 EMU per inch,
    96 dpi → 9525 EMU per CSS pixel. We convert at every shape add.

Slide canvas:
    Defaults to 1920 × 1080 px (PowerPoint 16:9 widescreen at 144 dpi, or
    equivalently the design viewport the worker renders presentations in).
    The first slide's `width`/`height` define the deck's slide size.

Failure mode:
    Per-element rendering errors are logged and skipped — a missing image
    must not blow up the whole deck. Spec-level failures (no slides, malformed
    body) raise RenderError → server.py maps to 422.
"""

from __future__ import annotations

import base64
import logging
from io import BytesIO
from typing import Any

from lxml import etree
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import PP_ALIGN
from pptx.oxml.ns import qn
from pptx.util import Emu, Pt

from fonts import resolve_safe_font

log = logging.getLogger("pptx-render")

# 1 CSS pixel @ 96 dpi == 9,525 EMU.
PX_TO_EMU = 9525
# 1 CSS pixel @ 96 dpi == 0.75 pt.
PX_TO_PT = 0.75

DEFAULT_SLIDE_WIDTH_PX = 1920
DEFAULT_SLIDE_HEIGHT_PX = 1080

# python-pptx layout indices: [0] title, [1] title+content, …, [6] blank.
BLANK_LAYOUT_INDEX = 6


class RenderError(Exception):
    """Spec-level failure that should propagate to the HTTP caller."""


def render_pptx(spec: dict[str, Any]) -> bytes:
    slides = spec.get("slides")
    if not isinstance(slides, list) or len(slides) == 0:
        raise RenderError("spec.slides must be a non-empty list")

    # Read-only mode: every shape gets `<a:spLocks .../>` (or `<a:picLocks/>`
    # for pictures) so PowerPoint forbids move/resize/text-edit. The user can
    # still scroll, click, copy text — just not mutate the layout. This is the
    # right "read-only" semantic for a deck whose source-of-truth is the
    # SlideSpec; the visual stays pixel-identical to the editable export.
    lock_shapes = bool(spec.get("lockShapes"))

    pres = Presentation()

    first = slides[0] if isinstance(slides[0], dict) else {}
    w_px = _as_positive_int(first.get("width"), DEFAULT_SLIDE_WIDTH_PX)
    h_px = _as_positive_int(first.get("height"), DEFAULT_SLIDE_HEIGHT_PX)
    pres.slide_width = Emu(w_px * PX_TO_EMU)
    pres.slide_height = Emu(h_px * PX_TO_EMU)

    blank_layout = pres.slide_layouts[BLANK_LAYOUT_INDEX]

    for index, slide_spec in enumerate(slides):
        if not isinstance(slide_spec, dict):
            log.warning("slide %d is not an object — skipping", index)
            continue
        slide = pres.slides.add_slide(blank_layout)
        bg_hex = slide_spec.get("backgroundColor")
        if isinstance(bg_hex, str):
            try:
                _apply_slide_background(slide, bg_hex)
            except Exception:
                # Background failure shouldn't kill the slide.
                log.exception("slide background failed on slide %d", index)
        elements = slide_spec.get("elements") or []
        if not isinstance(elements, list):
            log.warning("slide %d elements is not a list — skipping", index)
            continue
        for el in elements:
            if not isinstance(el, dict):
                continue
            try:
                shape = _add_element(slide, el)
            except Exception:
                # Per-element failures must NOT abort the whole render —
                # the deck is still useful even with one missing image.
                log.exception("element render failed on slide %d", index)
                continue
            if lock_shapes and shape is not None:
                try:
                    _lock_shape(shape)
                except Exception:
                    # Lock failure on one shape is recoverable — the other
                    # shapes still get locked, deck still renders.
                    log.exception("shape-lock failed on slide %d", index)

    out = BytesIO()
    pres.save(out)
    return out.getvalue()


# ---------------------------------------------------------------------------
# Element dispatch
# ---------------------------------------------------------------------------


def _add_element(slide, el: dict[str, Any]):
    """Dispatch to the per-type adder. Returns the created shape (or None
    when the element was skipped or unknown) so callers can apply post-add
    transforms like shape-locking."""
    el_type = el.get("type")
    if el_type == "text":
        return _add_text(slide, el)
    if el_type == "image":
        return _add_image(slide, el)
    if el_type == "rect":
        return _add_rect(slide, el)
    # Unknown types are silently dropped — forward-compat for new element kinds.
    return None


def _apply_slide_background(slide, hex_color: str) -> None:
    """Set the slide's background fill to a solid colour.

    python-pptx' high-level API supports `slide.background.fill.solid()` only
    when the slide layout doesn't already specify a fill. Use the OOXML path
    so callers can override even on the standard blank layout.
    """
    rgb = _parse_hex_color(hex_color)
    if rgb is None:
        return
    bg = slide.background
    fill = bg.fill
    fill.solid()
    fill.fore_color.rgb = rgb


def _add_rect(slide, el: dict[str, Any]):
    """Paint a solid-fill rectangle. Used for div backgrounds (callout boxes,
    decorative panels, slide-level coloured strips). Returns the shape, or
    None if the element was skipped (invalid fill colour).
    """
    fill_hex = el.get("fillColor")
    rgb = _parse_hex_color(fill_hex) if isinstance(fill_hex, str) else None
    if rgb is None:
        return None
    shape = slide.shapes.add_shape(
        MSO_SHAPE.RECTANGLE,
        Emu(_as_int(el.get("x"), 0) * PX_TO_EMU),
        Emu(_as_int(el.get("y"), 0) * PX_TO_EMU),
        Emu(_as_positive_int(el.get("width"), 200) * PX_TO_EMU),
        Emu(_as_positive_int(el.get("height"), 60) * PX_TO_EMU),
    )
    shape.fill.solid()
    shape.fill.fore_color.rgb = rgb
    # Default rectangles ship with a 1-pt outline. Decorative panels rarely
    # want one — opt out so the rect blends with the slide.
    shape.line.fill.background()
    opacity = _coerce_opacity(el.get("opacity"))
    if opacity is not None:
        _set_solid_fill_alpha(shape, opacity)
    return shape


def _add_text(slide, el: dict[str, Any]):
    """Add a textbox shape. Returns the shape, or None for empty content."""
    content = el.get("content")
    if not isinstance(content, str) or content.strip() == "":
        return None

    box = slide.shapes.add_textbox(
        Emu(_as_int(el.get("x"), 0) * PX_TO_EMU),
        Emu(_as_int(el.get("y"), 0) * PX_TO_EMU),
        Emu(_as_positive_int(el.get("width"), 200) * PX_TO_EMU),
        Emu(_as_positive_int(el.get("height"), 60) * PX_TO_EMU),
    )
    tf = box.text_frame
    tf.word_wrap = True
    # No autofit — preserve the position/size the worker computed.

    # First paragraph is created by the textbox; subsequent lines need explicit
    # paragraph splits so multi-line content renders the way it does on the
    # web page.
    lines = content.split("\n")
    paragraphs = [tf.paragraphs[0]]
    for _ in lines[1:]:
        paragraphs.append(tf.add_paragraph())

    for line, p in zip(lines, paragraphs, strict=True):
        run = p.add_run()
        run.text = line
        _apply_font(run.font, el)
        align = el.get("align")
        if align in _ALIGN_MAP:
            p.alignment = _ALIGN_MAP[align]
    return box


_ALIGN_MAP = {
    "left": PP_ALIGN.LEFT,
    "right": PP_ALIGN.RIGHT,
    "center": PP_ALIGN.CENTER,
    "justify": PP_ALIGN.JUSTIFY,
}


def _apply_font(font, el: dict[str, Any]) -> None:
    family = el.get("fontFamily")
    # Always coerce to a PPT-safe font. If the LLM emitted an unknown family,
    # fall back to Calibri (PPT's default) so the slide renders identically on
    # any PowerPoint install — no font-substitution roulette.
    font.name = resolve_safe_font(family if isinstance(family, str) else None)

    size_px = el.get("fontSize")
    if isinstance(size_px, (int, float)) and size_px > 0:
        font.size = Pt(float(size_px) * PX_TO_PT)

    weight = el.get("fontWeight")
    if isinstance(weight, (int, float)):
        font.bold = weight >= 600
    elif isinstance(weight, str) and weight.lower() in {"bold", "bolder"}:
        font.bold = True

    italic = el.get("fontStyle")
    if italic == "italic":
        font.italic = True

    color = el.get("color")
    if isinstance(color, str):
        rgb = _parse_hex_color(color)
        if rgb is not None:
            font.color.rgb = rgb


def _parse_hex_color(value: str) -> RGBColor | None:
    s = value.strip()
    if s.startswith("#"):
        s = s[1:]
    # `#abc` → `#aabbcc`.
    if len(s) == 3 and all(c in "0123456789abcdefABCDEF" for c in s):
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6 or not all(c in "0123456789abcdefABCDEF" for c in s):
        return None
    try:
        return RGBColor.from_string(s.upper())
    except ValueError:
        return None


def _add_image(slide, el: dict[str, Any]):
    """Add a picture shape from a data URL. Returns the picture, or None on
    invalid src / non-data URL / decode failure."""
    src = el.get("src")
    if not isinstance(src, str) or not src.startswith("data:"):
        # Only data URLs are accepted in v1. The worker inlines images before
        # sending the spec so the sidecar stays network-isolated.
        return None
    try:
        _, encoded = src.split(",", 1)
    except ValueError:
        return None
    try:
        image_bytes = base64.b64decode(encoded, validate=False)
    except Exception:
        return None
    if not image_bytes:
        return None

    picture = slide.shapes.add_picture(
        BytesIO(image_bytes),
        Emu(_as_int(el.get("x"), 0) * PX_TO_EMU),
        Emu(_as_int(el.get("y"), 0) * PX_TO_EMU),
        width=Emu(_as_positive_int(el.get("width"), 200) * PX_TO_EMU),
        height=Emu(_as_positive_int(el.get("height"), 200) * PX_TO_EMU),
    )
    opacity = _coerce_opacity(el.get("opacity"))
    if opacity is not None:
        _set_picture_alpha(picture, opacity)
    return picture


def _as_int(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return int(value)
    return default


def _as_positive_int(value: Any, default: int) -> int:
    n = _as_int(value, default)
    return n if n > 0 else default


def _coerce_opacity(value: Any) -> float | None:
    """Coerce a 0..1 opacity value or None. Returns None for missing / invalid /
    fully-opaque (1.0) — caller skips alpha emission in those cases."""
    if isinstance(value, bool):
        return None
    if not isinstance(value, (int, float)):
        return None
    f = float(value)
    if not (0.0 <= f < 1.0):
        return None
    return f


# OOXML alpha is encoded as a per-mille integer in [0, 100000]. 100000 = fully
# opaque. python-pptx doesn't expose alpha for solid fills or pictures via its
# high-level API; we manipulate the underlying lxml elements directly via
# qn() (which carries the drawingml namespace).


def _opacity_to_a_val(opacity: float) -> int:
    return int(round(max(0.0, min(1.0, opacity)) * 100000))


def _set_solid_fill_alpha(shape, opacity: float) -> None:
    """Inject `<a:alpha val="..."/>` into the shape's solid fill colour."""
    sp_pr = shape.fill._xPr.find(qn("a:solidFill"))
    if sp_pr is None:
        return
    color_elem = sp_pr.find(qn("a:srgbClr"))
    if color_elem is None:
        return
    # Remove any existing alpha child so we don't duplicate.
    for existing in color_elem.findall(qn("a:alpha")):
        color_elem.remove(existing)
    alpha = etree.SubElement(color_elem, qn("a:alpha"))
    alpha.set("val", str(_opacity_to_a_val(opacity)))


def _set_picture_alpha(picture, opacity: float) -> None:
    """Inject an alphaModFix transform into the picture's blipFill so the
    image renders at reduced opacity. Mirrors what PowerPoint writes when the
    user drags the Transparency slider."""
    blip_fill = picture._element.find(".//" + qn("p:blipFill"))
    if blip_fill is None:
        return
    blip = blip_fill.find(qn("a:blip"))
    if blip is None:
        return
    for existing in blip.findall(qn("a:alphaModFix")):
        blip.remove(existing)
    alpha_mod = etree.SubElement(blip, qn("a:alphaModFix"))
    alpha_mod.set("amt", str(_opacity_to_a_val(opacity)))


# ---------------------------------------------------------------------------
# Shape-locks (read-only PPTX)
# ---------------------------------------------------------------------------
#
# OOXML expresses element-level lockdown as a single child of `cNvSpPr`
# (autoshapes, textboxes) or `cNvPicPr` (pictures). The locks listed here
# match what PowerPoint ships when a user picks "Lock Aspect Ratio + Lock
# Position" from the right-click menu and toggles "Forbid Edits" on the
# selection. The combined effect: deck stays visually identical, but no
# element can be moved/resized/edited from within the host app.
#
# We keep `noSelect` OFF on purpose — users still need to click shapes to
# scroll, copy text, or read the slide content. The only thing locked is
# layout mutation.

_SP_LOCK_ATTRS = {
    "noMove": "1",
    "noResize": "1",
    "noEditPoints": "1",
    "noAdjustHandles": "1",
    "noChangeArrowheads": "1",
    "noChangeShapeType": "1",
    "noTextEdit": "1",
}

# Pictures use a different lock element; mostly the same options minus
# `noTextEdit` (no text frame to lock) plus `noCrop`/`noChangeAspect`.
_PIC_LOCK_ATTRS = {
    "noMove": "1",
    "noResize": "1",
    "noEditPoints": "1",
    "noAdjustHandles": "1",
    "noChangeArrowheads": "1",
    "noChangeShapeType": "1",
    "noChangeAspect": "1",
    "noCrop": "1",
}


def _lock_shape(shape) -> None:
    """Append `<a:spLocks/>` (or `<a:picLocks/>` for pictures) to the shape's
    non-visual properties, locking layout mutation in PowerPoint while leaving
    the visual rendering untouched."""
    sp_el = shape._element
    # `<p:nvSpPr><p:cNvSpPr><a:spLocks/>` for shapes/textboxes.
    # `<p:nvPicPr><p:cNvPicPr><a:picLocks/>` for pictures.
    nv_sp_pr = sp_el.find(qn("p:nvSpPr"))
    if nv_sp_pr is not None:
        c_nv = nv_sp_pr.find(qn("p:cNvSpPr"))
        if c_nv is None:
            return
        _replace_locks_child(c_nv, qn("a:spLocks"), _SP_LOCK_ATTRS)
        return

    nv_pic_pr = sp_el.find(qn("p:nvPicPr"))
    if nv_pic_pr is not None:
        c_nv = nv_pic_pr.find(qn("p:cNvPicPr"))
        if c_nv is None:
            return
        _replace_locks_child(c_nv, qn("a:picLocks"), _PIC_LOCK_ATTRS)
        return

    # Unknown shape kind (group, connector, etc.) — silently skip rather
    # than guess at the right lock element.


def _replace_locks_child(parent, locks_qname: str, attrs: dict[str, str]) -> None:
    """Remove any existing locks child with this tag, then append a fresh one
    with `attrs`. Idempotent across repeated render calls if a future caller
    re-locks the same shape."""
    for existing in parent.findall(locks_qname):
        parent.remove(existing)
    locks = etree.SubElement(parent, locks_qname)
    for key, value in attrs.items():
        locks.set(key, value)
