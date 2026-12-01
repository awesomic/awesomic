const VH_RE = /(\d+(?:\.\d+)?)(vh|dvh|svh|lvh)\b/g;
const MIN_HEIGHT_VH_RE = /(min-height|min-block-size)\s*:\s*[^;]*vh[^;]*(;|$)/gi;

export const MIN_HEIGHT_VH_PATTERN = MIN_HEIGHT_VH_RE;
export const VH_UNIT_PATTERN = VH_RE;

export function vhToPx(value: string, refPx: number): string {
  return value.replace(VH_RE, (_match, num: string) => `${(parseFloat(num) / 100) * refPx}px`);
}

export function transformInlineCssText(cssText: string, refPx: number): string {
  return cssText
    .replace(MIN_HEIGHT_VH_RE, "$1:0$2")
    .replace(VH_RE, (_match, num: string) => `${(parseFloat(num) / 100) * refPx}px`);
}

export function isMinHeightProperty(prop: string): boolean {
  return prop === "min-height" || prop === "min-block-size";
}
