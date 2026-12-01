---
name: artifact-planning
description: Decide whether a request should be answered in chat or produce files, choose the right artifact shape, and write somic-artifacts.json when multiple previews exist.
---

# Artifact Planning

Artifact type follows the user request. Do not force work into a landing page, presentation deck, or marketing funnel unless the user asked for that format.

## Decision model

- Simple question or explanation -> answer in chat, no files.
- Prompt, copy, rewrite, summary, and chat-only research -> return the usable result in chat or through the delegated subagent result.
- Persist only when the user explicitly asks for a file, artifact, or project change. An explicit filename or request to save, create, update, or attach a file is persistence intent.
- Do not create `report.md` or another file only because a response is polished or could be called a written deliverable.
- Requested persistent written deliverable -> `report.md`, `notes.md`, `spec.md`, or the requested filename.
- Data deliverable -> `data.csv`, `results.json`, `query.sql`, plus `analysis.md` when explanation matters.
- Code deliverable -> source files using the requested language/framework.
- Interactive browser tool -> `index.html` with complete HTML/CSS/JS.
- Website -> `index.html`, optionally `pages/<slug>.html`.
- Presentation -> `<deck-folder>/slides/slide-NN/index.html` plus shared tokens.
- Image/video -> local files in a project-convention media directory.

For imagegen output, inspect the actual project structure and choose
`output_dir` from the project/framework storage convention, keeping it
consistent for the session. If no convention is discoverable, omit `output_dir`:
image tools default to `images/`, while `generate_video` defaults to `videos/`.
Presentation media stays within the selected deck folder; nested decks pass a
bundle-local directory instead of relying on workspace-root defaults. Never select `.studio`, other dot-segments,
`artifacts/deploys`, or `node_modules`. Keep `edit_image` beside the
source image unless the user asks otherwise. Use each returned workspace path
with the browser/framework reference appropriate to the project (a `public/`
storage path can be served without that prefix). If a semantic copy is needed,
use `cp`, never `mv`, so transcript previews retain the tool-result path.

An explicit artifact handoff for downstream building may use named coordination files such as `research-brief.md` or `content-strategy.md`. A delegated chat-only research or copy task must not create those handoff files.

## Preview contract

The UI can preview HTML, markdown, images, videos, PDFs, and selected data/code files. Prefer simple filenames:

- `index.html` for single previewable HTML.
- `slides/slide-01/index.html` for decks.
- `report.md` or `analysis.md` for written output.
- `data.csv` / `results.json` for data output.

When CHAT CONTEXT ROOT is present, write the root `somic-artifacts.json` there
and make every path relative to WORKSPACE ROOT. Otherwise write it at the
artifact bundle folder root and keep every path bundle-relative. Never use
absolute paths.

```json
{
  "preferredPath": "index.html",
  "previews": [
    { "path": "index.html", "kind": "html", "label": "App" }
  ],
  "downloads": [
    { "path": "report.md", "label": "Report" }
  ]
}
```

For presentations, every canonical `slides/slide-NN/index.html` preview must use
`"kind": "slide"` (never generic `"html"`) so Studio can build the filmstrip and
slide switcher:

```json
{
  "preferredPath": "slides/slide-01/index.html",
  "previews": [
    { "path": "slides/slide-01/index.html", "kind": "slide", "label": "01 - Cover" }
  ]
}
```

## Preview-ready raster contract

Files in the workspace may be large, but raster images embedded in an HTML or
slide preview must be web-ready before you reference them:

1. Generate for the intended display slot. Pass an explicit imagegen `size`;
   normally keep the long edge at or below 1920 px instead of asking for 4K.
2. Before embedding, inspect `size_bytes` from imagegen (or run `stat` for an
   imported raster). The preview copy must be at most 2,000,000 bytes.
3. If the source is larger, preserve the original for download/reference and
   create an optimized derivative. Use an image processor proven available by
   the runtime capability report: resize the long edge to at most 1920 px,
   strip metadata, and encode WebP/JPEG around quality 82. Keep PNG only when
   transparency is required. Re-check the derivative's byte size once.
4. If no processor is available, regenerate once with a smaller explicit
   `size`; if that still exceeds the budget, use a CSS/HTML visual fallback.
   Do not embed the oversized original and hope the preview eventually loads.

Point the artifact HTML at the optimized derivative. This avoids a multi-second
blank/broken-looking preview without mutating the user's source file.

## Anti-drift rules

- A calculator is a calculator, not a CTA page.
- A CSV analysis is a data task, not a deck unless asked.
- A code edit is a code edit, not a visual redesign.
- A deck is slides, not `index.html`.
- If no file is needed, do not create a placeholder artifact.
