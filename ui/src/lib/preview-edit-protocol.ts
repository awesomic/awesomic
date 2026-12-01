/**
 * Visual-editor postMessage protocol (§52 PR-1 foundation).
 *
 * The artifact preview iframe is sandboxed `allow-scripts` only (opaque
 * cross-origin), so the parent cannot read or mutate its DOM directly — every
 * edit crosses the cross-origin boundary as a `postMessage`. This module owns
 * the *named contracts* (§5 #12) for that channel plus parent-side typeguards
 * that parse each inbound reply at the boundary (§5 #14). The injected runtime
 * (`preview-arrow-relay.ts`) hardcodes the matching string literals inside its
 * `<script>` source — the same split comment-mode already uses.
 *
 * Direction of each message:
 *   parent → iframe : edit-getstyles (read on select), edit-apply (live mutate)
 *   iframe → parent : edit-styles (reply to getstyles)
 */

// parent → iframe: ask the runtime to report the selected element's styles/text.
export const PREVIEW_EDIT_GETSTYLES_MESSAGE = "somic:edit-getstyles";
// iframe → parent: reply to a getstyles request.
export const PREVIEW_EDIT_STYLES_MESSAGE = "somic:edit-styles";
// parent → iframe: apply one edit live (no reload).
export const PREVIEW_EDIT_APPLY_MESSAGE = "somic:edit-apply";
// parent → iframe: ask the runtime to announce itself (answered with edit-ready).
export const PREVIEW_EDIT_PING_MESSAGE = "somic:edit-ping";
// iframe → parent: the edit runtime is installed in the current document, and
// which saved-CSS scope this page currently renders at. Posted on install, in
// reply to a ping, and whenever the page crosses the scope breakpoint.
export const PREVIEW_EDIT_READY_MESSAGE = "somic:edit-ready";

/**
 * A desktop edit must NOT silently break the mobile layout (spike §52.3-ter Q3):
 * pages are class-based with author `@media` breakpoints, so an edit is wrapped
 * in a media query scoped to the editing viewport. These two bounds straddle the
 * Tailwind `md` breakpoint (768px) so the desktop and mobile scopes never
 * overlap. Wire-visible (they appear verbatim in the persisted source CSS), so
 * they are pinned by a characterization test.
 */
export const PREVIEW_EDIT_DESKTOP_MIN_WIDTH = 769;
export const PREVIEW_EDIT_MOBILE_MAX_WIDTH = 768;

export type PreviewEditViewport = "desktop" | "mobile";

/**
 * The media query that decides which saved scope a page renders. The runtime
 * evaluates exactly this inside the page, so the scope the editor writes is the
 * scope the page shows — even when the frame is 768px wide (Tablet) or a narrow
 * page is framed inside the Desktop view.
 */
export const PREVIEW_EDIT_DESKTOP_MEDIA_QUERY = `(min-width: ${PREVIEW_EDIT_DESKTOP_MIN_WIDTH}px)`;

/** iframe → parent ready/scope report. */
interface PreviewEditReady {
  scope: PreviewEditViewport;
  /** Ties the report to the `srcDoc` document that emitted it. */
  nonce: string;
}

/**
 * Foundation set of CSS properties the runtime reports back on select. The
 * later edit-mode panels (PR-3 typography, PR-4 appearance) read these to seed
 * their controls; kept as one named list so producer (runtime) and consumers
 * (panels) cannot drift. Extend here when a panel needs another property.
 */
export const PREVIEW_EDIT_QUERY_PROPERTIES = [
  "color",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "textAlign",
  "lineHeight",
  "letterSpacing",
  "opacity",
  "backgroundColor",
  "backgroundImage",
  "backgroundClip",
  "WebkitBackgroundClip",
  "WebkitTextFillColor",
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
  "transform",
  "width",
  "height",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginLeft",
  "marginRight",
] as const;

export type PreviewEditOp = "set-style" | "set-text" | "sync";

/** One viewport-scoped style declaration (structurally a `StyleEdit`). */
export interface PreviewEditStyleDecl {
  selector: string;
  property: string;
  value: string;
  viewport: PreviewEditViewport;
}

/** One desired text value for a selector. */
export interface PreviewEditTextDecl {
  selector: string;
  value: string;
}

/** One desired image `src` for a selector. */
export interface PreviewEditImageDecl {
  selector: string;
  value: string;
}

/** parent → iframe getstyles request payload. */
export interface PreviewEditGetStyles {
  requestId: string;
  selector: string;
}

/** iframe → parent reply: the selected element's tag, text + resolved styles. */
export interface PreviewEditStyles {
  requestId: string;
  selector: string;
  tag: string;
  text: string;
  /** Resolved (computed) values for `PREVIEW_EDIT_QUERY_PROPERTIES`. */
  computed: Record<string, string>;
  /** The element's own inline `style` attribute text (may be empty). */
  inlineCss: string;
  /**
   * The element's single direct text-node value when it has exactly one, else
   * null. Only single-text-node elements are safely text-editable (we'd never
   * blindly rewrite an element mixing text with `<span>`/`<br>`/icons), so the
   * panel shows a text-content control iff this is non-null.
   */
  editableText: string | null;
  /**
   * The element's current `src` when it is an `<img>`, else null. Note this is
   * the *inlined* value the preview runtime sees post-load (data: URL or token
   * URL), used only as the live-restore baseline for undo — the persisted source
   * swap re-reads the original ref from the source by selector.
   */
  imageSrc: string | null;
}

/**
 * parent → iframe live-apply payload. `set-style` carries one CSS declaration
 * scoped to a viewport (runtime injects a media-scoped rule); `set-text`
 * replaces the element's text while preserving nested markup; `sync` replaces
 * the *entire* live edit state (all style rules + all text values) in one shot,
 * so the live preview is a pure function of the editor store — undo/redo just
 * re-syncs and the runtime never has to track per-edit removals.
 */
export type PreviewEditApply =
  | {
      selector: string;
      op: "set-style";
      property: string;
      value: string;
      viewport: PreviewEditViewport;
    }
  | {
      selector: string;
      op: "set-text";
      value: string;
    }
  | {
      op: "sync";
      styles: PreviewEditStyleDecl[];
      texts: PreviewEditTextDecl[];
      images: PreviewEditImageDecl[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Parent-side guard for the iframe→parent ready/scope report. The iframe keeps
 * its WindowProxy across `srcDoc` navigations, so source-window validation alone
 * cannot distinguish the current document from a delayed previous one.
 */
export function isPreviewEditReadyMessage(
  data: unknown,
  expectedDocumentNonce: string | undefined,
): data is PreviewEditReady & { type: string } {
  if (!isRecord(data)) return false;
  if (data.type !== PREVIEW_EDIT_READY_MESSAGE) return false;
  return (
    (data.scope === "desktop" || data.scope === "mobile") &&
    typeof data.nonce === "string" &&
    data.nonce === expectedDocumentNonce
  );
}

/** Parent-side guard for the iframe→parent getstyles reply (§5 #14). */
export function isPreviewEditStylesMessage(data: unknown): data is PreviewEditStyles & { type: string } {
  if (!isRecord(data)) return false;
  if (data.type !== PREVIEW_EDIT_STYLES_MESSAGE) return false;
  if (typeof data.requestId !== "string" || data.requestId.length === 0) return false;
  if (typeof data.selector !== "string" || data.selector.length === 0) return false;
  if (typeof data.tag !== "string") return false;
  if (typeof data.text !== "string") return false;
  if (typeof data.inlineCss !== "string") return false;
  if (!(data.editableText === null || typeof data.editableText === "string")) return false;
  if (!(data.imageSrc === null || typeof data.imageSrc === "string")) return false;
  if (!isRecord(data.computed)) return false;
  return Object.values(data.computed).every((v) => typeof v === "string");
}

function isStyleDecl(value: unknown): value is PreviewEditStyleDecl {
  if (!isRecord(value)) return false;
  return (
    typeof value.selector === "string" &&
    value.selector.length > 0 &&
    typeof value.property === "string" &&
    value.property.length > 0 &&
    typeof value.value === "string" &&
    (value.viewport === "desktop" || value.viewport === "mobile")
  );
}

function isTextDecl(value: unknown): value is PreviewEditTextDecl {
  if (!isRecord(value)) return false;
  return typeof value.selector === "string" && value.selector.length > 0 && typeof value.value === "string";
}

function isImageDecl(value: unknown): value is PreviewEditImageDecl {
  if (!isRecord(value)) return false;
  return typeof value.selector === "string" && value.selector.length > 0 && typeof value.value === "string";
}

/**
 * Guard for an edit-apply payload. The runtime hardcodes its own matching
 * checks inside the injected script, but the parent validates here before
 * posting so a malformed op never reaches the wire.
 */
export function isPreviewEditApply(value: unknown): value is PreviewEditApply {
  if (!isRecord(value)) return false;
  if (value.op === "sync") {
    return (
      Array.isArray(value.styles) &&
      value.styles.every(isStyleDecl) &&
      Array.isArray(value.texts) &&
      value.texts.every(isTextDecl) &&
      Array.isArray(value.images) &&
      value.images.every(isImageDecl)
    );
  }
  if (typeof value.selector !== "string" || value.selector.length === 0) return false;
  if (value.op === "set-text") {
    return typeof value.value === "string";
  }
  if (value.op === "set-style") {
    return (
      typeof value.property === "string" &&
      value.property.length > 0 &&
      typeof value.value === "string" &&
      (value.viewport === "desktop" || value.viewport === "mobile")
    );
  }
  return false;
}

/**
 * Echo-suppression decision (spike §52.3-ter Q5). Our own source write triggers
 * the workspace FS-watcher → `file_write` SSE → preview `refreshKey` bump →
 * iframe reload, which would flash and drop the live edit. While edit-mode is
 * active for a file, refresh bumps for *that* file are suppressed (the live
 * iframe copy is the source of truth); one clean reload happens on exit.
 *
 * `frameSourceKnown` is false while the shown frame's source is forgotten
 * (`useRenderedPreviewSourceStore`): its edit session ended and the frame
 * awaits the reload that makes it editable again.
 */
export function shouldSuppressPreviewRefresh(
  editedPath: string | null,
  changedPath: string,
  active: boolean,
  frameSourceKnown = true,
): boolean {
  if (!active) return false;
  if (!editedPath) return false;
  // A frame still showing an ended session's live edits must reload, even in a
  // new session, before its page can be edited again.
  if (!frameSourceKnown) return false;
  return editedPath === changedPath;
}
