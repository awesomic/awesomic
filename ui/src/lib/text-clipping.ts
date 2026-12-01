/**
 * Whether a `truncate`d element is actually cutting its text off.
 *
 * Sub-pixel layout rounds `scrollWidth` up, so text that fits exactly still
 * reports one more pixel than `clientWidth`. Anything inside that pixel is
 * noise, not a clipped glyph.
 */
export function isHorizontallyClipped(scrollWidth: number, clientWidth: number): boolean {
  return scrollWidth - clientWidth > 1;
}
