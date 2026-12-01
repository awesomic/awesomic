import { computePreviewScale } from "@/lib/preview-viewport";

/** Widest document the preview offers to open in Mobile (covers every phone, not tablets). */
const PHONE_LIKE_MAX_DOCUMENT_WIDTH = 430;

/**
 * Fixed CSS width a page declares in `<meta name="viewport" content="width=393">`,
 * or `null` for `device-width`, no width, or anything that is not a positive number.
 */
export function parseDeclaredViewportWidth(content: string | null | undefined): number | null {
  if (!content) return null;
  const match = /(?:^|[\s,;])width\s*=\s*(\d+(?:\.\d+)?)\s*(?:$|[\s,;])/i.exec(content);
  if (!match?.[1]) return null;
  const width = Math.round(Number(match[1]));
  return width > 0 ? width : null;
}

interface NarrowPreviewDocument {
  /** Width of the document itself, in CSS px. */
  width: number;
  /**
   * `true`: the page declared this width, so it lays out at it (as on its device).
   * `false`: the body measured this narrow at the desktop width, so the preview
   * keeps the desktop layout and crops to the body.
   */
  renderAtWidth: boolean;
  /**
   * Where the page's content ends, in CSS px, when it ends inside the viewport,
   * so the frame stops there instead of showing the page background below it;
   * `null` when the page is taller and should fill the panel and scroll.
   */
  height: number | null;
}

/** Gutter around a framed preview page when the panel has room for it. */
const FRAMED_PREVIEW_GUTTER = 16;

/**
 * Where the page's content ends, in CSS px, when its `<body>` ends inside the
 * viewport, so the frame can stop there instead of showing the page background
 * below it; `null` for a taller page (it fills the panel and scrolls) or before
 * a measurement. Once the frame has shrunk to it the body still ends at the
 * viewport bottom, so the answer stays put instead of flipping back to fill.
 */
export function resolvePreviewContentHeight(
  report: Pick<PreviewDocumentReport, "bodyBottom" | "clientHeight"> | null,
): number | null {
  if (!report || report.bodyBottom <= 0 || report.bodyBottom > report.clientHeight + 1) return null;
  return Math.ceil(report.bodyBottom);
}

/**
 * Scale of a page framed at `width` inside a `panelWidth` panel: 1:1 whenever it
 * fits (keeping up to a 16px gutter each side), else shrunk to the panel.
 */
export function framedPreviewScale(panelWidth: number, width: number): number {
  const gutter = Math.max(0, Math.min(FRAMED_PREVIEW_GUTTER, (panelWidth - width) / 2));
  return computePreviewScale(panelWidth - gutter * 2, width);
}

/**
 * Decides whether a document is narrower than the width it is rendered at
 * (Desktop or a device width), from what the page reports about itself: its declared viewport
 * width first, else its measured `<body>` extent. A page whose body fills the
 * width (a full-width background with a max-width column inside) is not narrow.
 */
export function resolveNarrowPreviewDocument({
  renderWidth,
  ...report
}: PreviewDocumentReport & { renderWidth: number }): NarrowPreviewDocument | null {
  const height = resolvePreviewContentHeight(report);
  const declared = parseDeclaredViewportWidth(report.viewportMeta);
  if (declared !== null) return declared < renderWidth ? { width: declared, renderAtWidth: true, height } : null;
  if (report.bodyExtent <= 0 || report.bodyExtent >= report.clientWidth - 1) return null;
  return { width: Math.ceil(report.bodyExtent), renderAtWidth: false, height };
}

export function isPhoneLikeDocumentWidth(width: number): boolean {
  return width <= PHONE_LIKE_MAX_DOCUMENT_WIDTH;
}

/** iframe → parent: what the previewed document says about its own width. */
export const PREVIEW_DOCUMENT_MESSAGE = "somic:preview-document";

export interface PreviewDocumentReport {
  viewportMeta: string | null;
  /** Right edge of `<body>` plus its right margin, in CSS px. */
  bodyExtent: number;
  /** Bottom of `<body>` plus its bottom margin, in document CSS px. */
  bodyBottom: number;
  clientWidth: number;
  clientHeight: number;
  /** Token of the document that sent it, matched against the iframe's `data-preview-document`. */
  nonce: string | null;
}

/** Guard for the untrusted iframe report; parsed once here, at the boundary. */
export function parsePreviewDocumentReport(data: unknown): PreviewDocumentReport | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== PREVIEW_DOCUMENT_MESSAGE) return null;
  const { viewportMeta, bodyExtent, bodyBottom, clientWidth, clientHeight, nonce } = d;
  if (viewportMeta !== null && typeof viewportMeta !== "string") return null;
  if (nonce !== null && typeof nonce !== "string") return null;
  const isSize = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!isSize(bodyExtent) || !isSize(bodyBottom) || !isSize(clientWidth) || !isSize(clientHeight)) return null;
  return {
    viewportMeta: viewportMeta === null ? null : viewportMeta.slice(0, 200),
    bodyExtent,
    bodyBottom,
    clientWidth,
    clientHeight,
    nonce: nonce === null ? null : nonce.slice(0, 100),
  };
}

/**
 * The report from a `message` event when it comes from this preview's iframe
 * and from the document the iframe holds now (its token matches the iframe's
 * `data-preview-document`). A late report from the previous document, still in
 * the same window while the next one loads, is rejected.
 */
export function acceptPreviewDocumentReport(
  data: unknown,
  source: unknown,
  frameWindow: unknown,
  frameDocumentToken: string | null | undefined,
): PreviewDocumentReport | null {
  if (!frameWindow || source !== frameWindow) return null;
  const report = parsePreviewDocumentReport(data);
  if (!report?.nonce || report.nonce !== frameDocumentToken) return null;
  return report;
}

export function isSamePreviewDocumentReport(a: PreviewDocumentReport | null, b: PreviewDocumentReport): boolean {
  return (
    a !== null &&
    a.viewportMeta === b.viewportMeta &&
    a.bodyExtent === b.bodyExtent &&
    a.bodyBottom === b.bodyBottom &&
    a.clientWidth === b.clientWidth &&
    a.clientHeight === b.clientHeight &&
    a.nonce === b.nonce
  );
}
