/**
 * Renderer barrel — importing this file triggers each renderer to self-register
 * on the export registry. Mount via `import "./renderers/index.ts"` from the
 * route or service entry point to ensure all formats are wired before the
 * first request arrives.
 *
 * Each format file calls `registerRenderer(...)` at module top-level. Side-
 * effect imports are intentional here.
 */

import "./claude-code-handoff.ts";
import "./pdf.ts";
import "./pptx-editable.ts";
import "./pptx-screens.ts";
import "./standalone-html.ts";
import "./zip.ts";
