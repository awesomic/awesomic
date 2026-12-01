"""
PPTX sidecar HTTP server.

Endpoints:
    GET  /health        — liveness check, returns {"status": "healthy"}.
    POST /render-pptx   — JSON slide spec in, binary .pptx out.

Error envelope:
    413 {"error": "...", "code": "payload_too_large"}  — request body too large
    422 {"error": "...", "code": "render_error"}       — spec-level failure
    400 {"error": "...", "code": "bad_request"}        — non-JSON body
    500 {"error": "...", "code": "internal_error"}     — unexpected
The worker (`pptx-sidecar-client.ts`) maps these to renderer errors.

We intentionally accept the JSON body as a free-form dict instead of
constraining via Pydantic models — the slide spec evolves with the worker's
slide-spec builder, and `render.py` defends each field access with explicit
type guards. Forward-compat for new element kinds drops in cleanly.
"""

from __future__ import annotations

import json as _json
import logging

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from render import render_pptx, RenderError

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("pptx-sidecar")

app = FastAPI(title="Awesomic PPTX sidecar", version="1.0.0")

PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

# Body size cap. Each slide is a base64 PNG of a 1920x1080 screenshot (~200-500
# KB compressed, ~270-700 KB after base64). 50 MB budget covers a 75-slide deck
# with headroom; anything bigger is either pathological or a bug. Below this
# cap the sidecar returns 413 instead of OOMing inside the 512 MB container.
MAX_BODY_BYTES = 50 * 1024 * 1024
# Hard caps for the native-PPTX path where the LLM emits SlideSpec JSON. The
# worker's slide-spec builder (DOM-walk path) caps rect/raster per slide; the
# native path passes LLM-emitted JSON through with looser validation, so we
# enforce these floors here.
MAX_SLIDES = 200
MAX_ELEMENTS_PER_SLIDE = 500


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "healthy"}


@app.post("/render-pptx")
async def render(request: Request) -> Response:
    # Reject oversize bodies before parsing JSON. Trust Content-Length when
    # present; otherwise read into memory but cap. Falls through to streaming
    # if the header lies (FastAPI already buffers, so this is belt + braces).
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            declared = int(content_length)
        except ValueError:
            declared = None
        if declared is not None and declared > MAX_BODY_BYTES:
            log.warning("body too large: declared=%d cap=%d", declared, MAX_BODY_BYTES)
            return JSONResponse(
                status_code=413,
                content={
                    "error": f"Body exceeds {MAX_BODY_BYTES} bytes",
                    "code": "payload_too_large",
                },
            )

    try:
        body = await request.body()
    except Exception as err:
        log.warning("body read failed: %s", err)
        return JSONResponse(
            status_code=400,
            content={"error": "Failed to read request body", "code": "bad_request"},
        )
    if len(body) > MAX_BODY_BYTES:
        log.warning("body too large: actual=%d cap=%d", len(body), MAX_BODY_BYTES)
        return JSONResponse(
            status_code=413,
            content={
                "error": f"Body exceeds {MAX_BODY_BYTES} bytes",
                "code": "payload_too_large",
            },
        )

    try:
        spec = _json.loads(body)
    except Exception as err:
        log.warning("invalid JSON body: %s", err)
        return JSONResponse(
            status_code=400,
            content={"error": "Body must be valid JSON", "code": "bad_request"},
        )
    if not isinstance(spec, dict):
        return JSONResponse(
            status_code=400,
            content={"error": "Body must be a JSON object", "code": "bad_request"},
        )

    # Per-spec caps for the native-PPTX path. The screenshot path always
    # produces exactly one image-element per slide, so these only fire when
    # an LLM-emitted SlideSpec exceeds a reasonable bound.
    slides = spec.get("slides")
    if isinstance(slides, list):
        if len(slides) > MAX_SLIDES:
            return JSONResponse(
                status_code=422,
                content={
                    "error": f"Too many slides: {len(slides)} > {MAX_SLIDES}",
                    "code": "render_error",
                },
            )
        for i, slide in enumerate(slides):
            if not isinstance(slide, dict):
                continue
            elements = slide.get("elements")
            if isinstance(elements, list) and len(elements) > MAX_ELEMENTS_PER_SLIDE:
                return JSONResponse(
                    status_code=422,
                    content={
                        "error": (
                            f"Slide {i + 1}: too many elements: "
                            f"{len(elements)} > {MAX_ELEMENTS_PER_SLIDE}"
                        ),
                        "code": "render_error",
                    },
                )

    try:
        pptx_bytes = render_pptx(spec)
    except RenderError as err:
        log.warning("render error: %s", err)
        return JSONResponse(
            status_code=422,
            content={"error": str(err), "code": "render_error"},
        )
    except Exception as err:
        log.exception("unexpected render failure")
        return JSONResponse(
            status_code=500,
            content={"error": str(err), "code": "internal_error"},
        )

    return Response(content=pptx_bytes, media_type=PPTX_MEDIA_TYPE)
