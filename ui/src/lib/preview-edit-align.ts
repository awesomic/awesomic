export type BlockAlign = "left" | "center" | "right";

export interface BlockAlignMargins {
  marginLeft: string;
  marginRight: string;
}

const AUTO = "auto";

export function alignToMargins(align: BlockAlign): BlockAlignMargins {
  switch (align) {
    case "center":
      return { marginLeft: AUTO, marginRight: AUTO };
    case "right":
      return { marginLeft: AUTO, marginRight: "0px" };
    default:
      return { marginLeft: "0px", marginRight: AUTO };
  }
}

function toPx(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === AUTO) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve the active block alignment from a selector's left/right margins.
 *
 * The exact case is when the value carries the literal `auto` (what this editor
 * writes): both auto → center, left auto → right, right auto → left. For a
 * computed style (where the browser has already resolved `auto` to px) we fall
 * back to a heuristic: near-equal positive margins read as centered, a heavier
 * left margin as right-aligned, everything else as left.
 */
export function detectBlockAlign(marginLeft: string, marginRight: string): BlockAlign {
  const leftAuto = marginLeft.trim() === AUTO;
  const rightAuto = marginRight.trim() === AUTO;
  if (leftAuto && rightAuto) return "center";
  if (leftAuto) return "right";
  if (rightAuto) return "left";

  const l = toPx(marginLeft);
  const r = toPx(marginRight);
  if (l === null || r === null) return "left";
  if (l > 1 && r > 1 && Math.abs(l - r) <= 1) return "center";
  if (l - r > 1) return "right";
  return "left";
}
