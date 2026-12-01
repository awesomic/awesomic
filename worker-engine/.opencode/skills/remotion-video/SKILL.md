---
name: remotion-video
description: Create editable Studio video timelines from project content, or render explicitly requested standalone Remotion videos.
---

# Remotion Video

Use this skill when the user asks for a programmatic video, animated promo,
motion graphic, product walkthrough, or video generated from project content.

## Editable Studio timeline

For the current project's Video editor, write `video/composition.json` using
ordinary workspace file tools. Read the existing document first and preserve
unrelated layers and user edits. Read [editable-timeline.md](editable-timeline.md)
beside this skill for the complete native text/shape schema and workflow;
the same guide is supplied in canonical project system context.
Built-in text and shapes require neither paid footage nor standalone app
installation. Do not run wrapper `init` or `doctor` for this job.
Canonical project scope takes priority over legacy graph guidance. Only when
there is no canonical project context and system context selects a legacy
native graph, follow its scoped graph tools instead of replacing the graph
with a timeline document.

## Standalone Remotion workflow

Use the following workflow only for an explicit separate Remotion source
project or standalone rendered file, not an editable Studio timeline. Its
existing app gate and runtime checks still apply.

1. Run `init` through the scoped wrapper to create `./remotion` and `./videos`.

```bash
bun "${SOMIC_AGENT_CAPABILITY_ROOT:-.}/.opencode/skills/remotion-video/render-video.ts" init
```

2. Stage all source assets under `remotion/public/`.
3. Write or edit compositions in `remotion/src/`; use `staticFile()` for all assets.
4. Render only through the wrapper:

```bash
bun "${SOMIC_AGENT_CAPABILITY_ROOT:-.}/.opencode/skills/remotion-video/render-video.ts" render --composition Demo
```

5. After render, extract 2-3 key frames through the wrapper and visually review
   them before reporting done:

```bash
bun "${SOMIC_AGENT_CAPABILITY_ROOT:-.}/.opencode/skills/remotion-video/render-video.ts" still --composition Demo --frame 42 --out images/demo-frame.png
```

6. Add the output mp4 to `somic-artifacts.json` downloads and include a poster
   image if embedding the video in HTML.

## Failure Diagnostics

Run `doctor` only after `init`, `render`, or `still` fails:

```bash
bun "${SOMIC_AGENT_CAPABILITY_ROOT:-.}/.opencode/skills/remotion-video/render-video.ts" doctor
```

Only if `doctor` reports that the Video Studio app gate is disabled, tell the
user to enable Video Studio at `/apps/video-studio`. Do not bypass the gate.
If the wrapper path is missing or Bun reports `Module not found`, report a
runtime capability-delivery failure instead; that error does not mean the app
is disabled.

For probe/convert jobs that feed a Remotion render, still prefer the bundled
passthrough from the `remotion/` project dir, so the tool matches the renderer:

```bash
bun run node_modules/@remotion/cli/remotion-cli.js ffmpeg ...
```

Remotion's render codec support is limited to H.264, H.265, VP8, VP9, and
ProRes. For GIF output, use `remotion render --codec gif`.

## Rules

- Use the editable timeline above for programmatic/branded motion in Studio.
- Use an available generated-footage tool only when footage is requested.
- In standalone Remotion source, do not use remote asset URLs; Chrome bypasses
  proxies and sandboxed runtimes may have no external egress. Native timeline
  media keeps its accepted version-pinned project URL as described above.
- Keep output under the wrapper cap. If it fails for size, reduce duration,
  dimensions, or bitrate.
- Treat wrapper JSON as the contract. A successful render prints `output_path`,
  `bytes`, `profile`, and timing.
