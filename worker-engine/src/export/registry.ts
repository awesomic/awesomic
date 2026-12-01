/**
 * Renderer registry — single dispatch point for all export formats.
 *
 * Each renderer is registered by its format id. The registry is intentionally
 * mutable at module init time so each format file can self-register on import
 * (commit-2..5 add zip / pdf / standalone_html / claude_code_handoff). Until
 * then `dispatch` throws a 501-style error consumed by the route.
 */

import type { ExportFormat, ExportRenderer, ExportRenderInput, ExportRenderResult } from "./types.ts";

class NotImplementedError extends Error {
  readonly code = "export_not_implemented" as const;
  constructor(format: ExportFormat) {
    super(`Export format '${format}' is not implemented yet`);
    this.name = "NotImplementedError";
  }
}

const renderers = new Map<ExportFormat, ExportRenderer>();

export function registerRenderer(renderer: ExportRenderer): void {
  renderers.set(renderer.format, renderer);
}

export async function dispatch(format: ExportFormat, input: ExportRenderInput): Promise<ExportRenderResult> {
  const renderer = renderers.get(format);
  if (!renderer) throw new NotImplementedError(format);
  return renderer.render(input);
}

export { NotImplementedError };
