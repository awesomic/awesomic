"""
Tests for sidecars/pptx/render.py.

Run from `sidecars/pptx/`:
    pip install -r requirements.txt pytest
    python -m pytest tests/

The tests load the produced PPTX bytes back through python-pptx (the same
library that wrote them) so we verify slide count, element kinds, and font
size conversion deterministically — no PowerPoint-on-CI rendering loop.
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import pytest
from pptx import Presentation

# Make `render` importable when running pytest from sidecars/pptx/.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from render import RenderError, render_pptx  # noqa: E402


# 1×1 transparent PNG, base64-encoded — minimum valid image payload.
PNG_1X1_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)


def test_empty_slides_raises_render_error() -> None:
    with pytest.raises(RenderError):
        render_pptx({"slides": []})


def test_missing_slides_key_raises_render_error() -> None:
    with pytest.raises(RenderError):
        render_pptx({})


def test_text_only_slide_produces_one_textbox() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "text",
                        "x": 100,
                        "y": 200,
                        "width": 1720,
                        "height": 120,
                        "content": "Hello",
                        "fontFamily": "Inter",
                        "fontSize": 48,
                        "fontWeight": 700,
                        "color": "#1a1a1a",
                    }
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))

    assert len(pres.slides) == 1
    slide = pres.slides[0]
    text_shapes = [s for s in slide.shapes if s.has_text_frame]
    assert len(text_shapes) == 1
    run = text_shapes[0].text_frame.paragraphs[0].runs[0]
    assert run.text == "Hello"
    # Font size: 48 px @ 96 dpi == 36 pt.
    assert run.font.size is not None
    assert abs(run.font.size.pt - 36) < 0.01
    assert run.font.bold is True


def test_image_slide_produces_picture() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "image",
                        "x": 0,
                        "y": 0,
                        "width": 100,
                        "height": 100,
                        "src": PNG_1X1_DATA_URL,
                    }
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    pictures = [s for s in pres.slides[0].shapes if s.shape_type == 13]  # MSO_SHAPE_TYPE.PICTURE
    assert len(pictures) == 1


def test_multi_line_content_creates_multiple_paragraphs() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "text",
                        "x": 0,
                        "y": 0,
                        "width": 800,
                        "height": 200,
                        "content": "Line 1\nLine 2\nLine 3",
                        "fontSize": 32,
                    }
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    paragraphs = pres.slides[0].shapes[0].text_frame.paragraphs
    assert len(paragraphs) == 3
    assert paragraphs[0].runs[0].text == "Line 1"
    assert paragraphs[2].runs[0].text == "Line 3"


def test_unknown_element_type_is_skipped_not_fatal() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {"type": "unknown_kind", "x": 0, "y": 0, "width": 100, "height": 100},
                    {
                        "type": "text",
                        "x": 0,
                        "y": 0,
                        "width": 800,
                        "height": 60,
                        "content": "still here",
                        "fontSize": 24,
                    },
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    # Unknown was dropped, text still rendered.
    text_shapes = [s for s in pres.slides[0].shapes if s.has_text_frame]
    assert len(text_shapes) == 1
    assert text_shapes[0].text_frame.paragraphs[0].runs[0].text == "still here"


def test_multiple_slides() -> None:
    spec = {
        "slides": [
            {"width": 1920, "height": 1080, "elements": []},
            {"width": 1920, "height": 1080, "elements": []},
            {"width": 1920, "height": 1080, "elements": []},
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    assert len(pres.slides) == 3


def test_invalid_data_url_image_is_skipped_not_fatal() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {"type": "image", "x": 0, "y": 0, "width": 100, "height": 100, "src": "data:image/png;base64,!!!not_b64"},
                ],
            }
        ]
    }
    # Should not raise — the per-element guard skips the broken image and
    # the deck is still produced (one slide, no shapes).
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    assert len(pres.slides) == 1


def test_full_bleed_image_only_slide_renders_one_picture() -> None:
    """Read-only PPTX (Phase 1) sends one full-bleed image per slide.

    Locks the contract that this payload shape — no text, single picture
    spanning the slide viewport — produces a deck whose only shape is a
    Picture covering the whole slide. If python-pptx ever stops accepting
    a Picture at native slide width/height, this regresses loudly.
    """
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "image",
                        "x": 0,
                        "y": 0,
                        "width": 1920,
                        "height": 1080,
                        "src": PNG_1X1_DATA_URL,
                    }
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    assert len(pres.slides) == 1
    pictures = [s for s in pres.slides[0].shapes if s.shape_type == 13]
    assert len(pictures) == 1
    text_shapes = [s for s in pres.slides[0].shapes if s.has_text_frame]
    assert len(text_shapes) == 0


def test_invalid_color_falls_back_to_default() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "text",
                        "x": 0,
                        "y": 0,
                        "width": 200,
                        "height": 50,
                        "content": "test",
                        "color": "not-a-color",
                    }
                ],
            }
        ]
    }
    # Just confirm it doesn't raise — invalid colors should be silently
    # ignored, leaving the font color at the python-pptx default.
    render_pptx(spec)


# ---------------------------------------------------------------------------
# Editable-PPTX fidelity uplift (Phase 3)
# ---------------------------------------------------------------------------


def test_rect_element_produces_solid_fill_rectangle() -> None:
    """A rect element renders as a Shape with solid fill at the given colour."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "rect",
                        "x": 100,
                        "y": 200,
                        "width": 300,
                        "height": 80,
                        "fillColor": "#c1440e",
                    }
                ],
            }
        ]
    }
    pptx_bytes = render_pptx(spec)
    pres = Presentation(io.BytesIO(pptx_bytes))
    shapes = list(pres.slides[0].shapes)
    assert len(shapes) == 1
    shape = shapes[0]
    # MSO_SHAPE_TYPE.AUTO_SHAPE == 1
    assert shape.shape_type == 1
    # Solid fill at the requested colour.
    from pptx.dml.color import RGBColor

    assert shape.fill.fore_color.rgb == RGBColor.from_string("C1440E")


def test_rect_with_opacity_emits_alpha_in_xml() -> None:
    """rect with opacity < 1 carries an `<a:alpha>` element under the solid fill."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "rect",
                        "x": 0,
                        "y": 0,
                        "width": 200,
                        "height": 60,
                        "fillColor": "#ff0000",
                        "opacity": 0.4,
                    }
                ],
            }
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    shape = pres.slides[0].shapes[0]
    # `<a:alpha>` injected under `<a:solidFill>/<a:srgbClr>`. We assert via
    # raw XML rather than python-pptx (which exposes no high-level alpha API).
    xml = shape.fill._xPr.xml
    assert "alpha" in xml
    assert 'val="40000"' in xml  # 0.4 → 40000 per-mille


def test_rect_with_invalid_fill_color_is_skipped() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {"type": "rect", "x": 0, "y": 0, "width": 100, "height": 50, "fillColor": "not-a-color"},
                    {
                        "type": "text",
                        "x": 0,
                        "y": 0,
                        "width": 200,
                        "height": 60,
                        "content": "still here",
                        "fontSize": 24,
                    },
                ],
            }
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    # The rect is dropped (invalid fill); only the text shape survives.
    shapes = list(pres.slides[0].shapes)
    assert len(shapes) == 1
    assert shapes[0].has_text_frame


def test_image_with_opacity_emits_alpha_mod_fix() -> None:
    """image with opacity < 1 carries an `<a:alphaModFix>` blip transform."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "image",
                        "x": 0,
                        "y": 0,
                        "width": 200,
                        "height": 200,
                        "src": PNG_1X1_DATA_URL,
                        "opacity": 0.13,
                    }
                ],
            }
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    picture = pres.slides[0].shapes[0]
    xml = picture._element.xml
    assert "alphaModFix" in xml
    # 0.13 → 13000 per-mille (rounded).
    assert 'amt="13000"' in xml


def test_slide_background_color_applies() -> None:
    """SlideSpec.backgroundColor sets a solid fill on the slide background."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "backgroundColor": "#0a0a0f",
                "elements": [],
            }
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    slide = pres.slides[0]
    # The background is exposed via `slide.background.fill.fore_color`.
    from pptx.dml.color import RGBColor

    assert slide.background.fill.fore_color.rgb == RGBColor.from_string("0A0A0F")


def test_invalid_slide_background_falls_back_silently() -> None:
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "backgroundColor": "not-a-color",
                "elements": [],
            }
        ]
    }
    # Should not raise — invalid backgrounds leave the slide at the layout default.
    render_pptx(spec)


def test_unknown_rect_opacity_does_not_kill_render() -> None:
    """Out-of-range opacities are ignored, the rect still paints."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "rect",
                        "x": 0,
                        "y": 0,
                        "width": 100,
                        "height": 50,
                        "fillColor": "#00ff00",
                        "opacity": 99,  # absurd
                    }
                ],
            }
        ]
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    shape = pres.slides[0].shapes[0]
    # No alpha emitted, but the shape still painted at full opacity.
    assert "alpha" not in shape.fill._xPr.xml or 'val="100000"' in shape.fill._xPr.xml


# ---------------------------------------------------------------------------
# Shape locks (read-only PPTX path)
# ---------------------------------------------------------------------------


def test_lock_shapes_flag_emits_sp_locks_on_text_and_rect() -> None:
    """`lockShapes: true` adds `<a:spLocks/>` to textboxes and rectangles."""
    spec = {
        "lockShapes": True,
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "text",
                        "x": 100,
                        "y": 100,
                        "width": 800,
                        "height": 100,
                        "content": "Locked headline",
                        "fontSize": 64,
                    },
                    {
                        "type": "rect",
                        "x": 0,
                        "y": 1000,
                        "width": 1920,
                        "height": 80,
                        "fillColor": "#3B82F6",
                    },
                ],
            }
        ],
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    shapes = list(pres.slides[0].shapes)
    assert len(shapes) == 2
    for shape in shapes:
        xml = shape._element.xml
        assert "<a:spLocks" in xml, f"shape missing <a:spLocks/>: {xml[:200]}"
        # Critical attributes: layout mutation forbidden but selection still
        # allowed (no `noSelect="1"`).
        assert 'noMove="1"' in xml
        assert 'noResize="1"' in xml
        assert 'noTextEdit="1"' in xml or shape.shape_type != 17  # textbox MSO_SHAPE_TYPE
        assert 'noSelect="1"' not in xml


def test_lock_shapes_flag_emits_pic_locks_on_image() -> None:
    """`lockShapes: true` adds `<a:picLocks/>` to picture shapes (different
    OOXML element from spLocks)."""
    spec = {
        "lockShapes": True,
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "image",
                        "x": 0,
                        "y": 0,
                        "width": 1920,
                        "height": 1080,
                        "src": PNG_1X1_DATA_URL,
                    }
                ],
            }
        ],
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    picture = pres.slides[0].shapes[0]
    xml = picture._element.xml
    # Pictures use picLocks, not spLocks.
    assert "<a:picLocks" in xml, f"picture missing <a:picLocks/>: {xml[:200]}"
    assert "<a:spLocks" not in xml
    assert 'noMove="1"' in xml
    assert 'noResize="1"' in xml
    assert 'noChangeAspect="1"' in xml


def test_lock_shapes_default_off_no_locks_emitted() -> None:
    """Default behaviour (no `lockShapes` key) does NOT emit any locks —
    editable PPTX must keep its mutability."""
    spec = {
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "text",
                        "x": 100,
                        "y": 100,
                        "width": 800,
                        "height": 100,
                        "content": "Editable headline",
                        "fontSize": 64,
                    },
                    {
                        "type": "image",
                        "x": 200,
                        "y": 200,
                        "width": 400,
                        "height": 300,
                        "src": PNG_1X1_DATA_URL,
                    },
                ],
            }
        ],
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    for shape in pres.slides[0].shapes:
        xml = shape._element.xml
        # python-pptx emits a default `<a:picLocks noChangeAspect="1"/>` on
        # every picture, so we can't assert "no picLocks at all". What we CAN
        # assert is that the editable path never sets the layout-mutation
        # attributes that lockShapes adds (`noMove`, `noResize`, `noTextEdit`).
        assert "<a:spLocks" not in xml, "editable shape unexpectedly has spLocks"
        assert 'noMove="1"' not in xml, "editable shape unexpectedly carries noMove"
        assert 'noResize="1"' not in xml, "editable shape unexpectedly carries noResize"
        assert 'noTextEdit="1"' not in xml, "editable shape unexpectedly carries noTextEdit"


def test_lock_shapes_explicit_false_no_locks_emitted() -> None:
    """`lockShapes: false` is identical to omitting the flag — no locks."""
    spec = {
        "lockShapes": False,
        "slides": [
            {
                "width": 1920,
                "height": 1080,
                "elements": [
                    {
                        "type": "rect",
                        "x": 0,
                        "y": 0,
                        "width": 200,
                        "height": 60,
                        "fillColor": "#ff0000",
                    }
                ],
            }
        ],
    }
    pres = Presentation(io.BytesIO(render_pptx(spec)))
    xml = pres.slides[0].shapes[0]._element.xml
    assert "<a:spLocks" not in xml
