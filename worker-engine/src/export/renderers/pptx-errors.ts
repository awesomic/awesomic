/**
 * Discrete error classes the export route handler maps to specific HTTP
 * status codes via `code` discriminators. Shared between the editable and
 * read-only PPTX renderers so the same error never gets declared twice.
 */

export class PptxRequiresPresentationError extends Error {
  readonly code = "pptx_requires_presentation" as const;
  constructor() {
    super("PPTX export is only available for presentations");
    this.name = "PptxRequiresPresentationError";
  }
}
