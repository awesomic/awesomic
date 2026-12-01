// Pure HTML/URL string transforms for the preview pipeline. Dependency-free so
// they stay unit-testable; the effectful fetch/inline loader lives in
// `inlined-preview-html.ts`.

export function withBase(html: string, previewUrl: string): string {
  const baseTag = `<base href="${escapeAttr(previewUrl)}">`;
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${baseTag}`);
  }
  return `${baseTag}${html}`;
}

// Hold animations at their FINAL frame, never cancel them. `animation:none`
// leaves an element at its first frame, so the common authored entrance —
// fading in from `opacity: 0` — freezes fully transparent and the thumbnail
// renders as a blank white cell. A negative delay seeks past the animation,
// `forwards` retains the end state, and `paused` keeps it still.
const THUMBNAIL_FREEZE_STYLE =
  "<style>*,*::before,*::after{transition:none!important;animation-delay:-1s!important;animation-duration:1ms!important;animation-iteration-count:1!important;animation-fill-mode:forwards!important;animation-play-state:paused!important}</style>";

/**
 * Neutralize motion for a filmstrip thumbnail: strip `autoplay` (muted videos
 * play from the HTML attribute alone, no script needed) and pause CSS
 * animations/transitions. Combined with a script-less sandbox this keeps a
 * 60-slide deck — video-heavy or not — cheap and still.
 */
export function freezeThumbnailHtml(html: string): string {
  const stripped = html.replace(/\sautoplay(=(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "");
  if (/<head(\s[^>]*)?>/i.test(stripped)) {
    return stripped.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${THUMBNAIL_FREEZE_STYLE}`);
  }
  return `${THUMBNAIL_FREEZE_STYLE}${stripped}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
