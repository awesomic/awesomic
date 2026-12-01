export interface PreviewTransform {
  x: number;
  y: number;
  rotate: number;
}

export const IDENTITY_TRANSFORM: PreviewTransform = { x: 0, y: 0, rotate: 0 };

function firstNumber(source: string, re: RegExp): number {
  const m = re.exec(source);
  if (!m) return 0;
  const n = Number.parseFloat(m[1] as string);
  return Number.isFinite(n) ? n : 0;
}

export function parseTransform(value: string | null | undefined): PreviewTransform {
  if (!value || value === "none") return { ...IDENTITY_TRANSFORM };
  const translate = /translate\(\s*(-?[\d.]+)px(?:\s*,\s*(-?[\d.]+)px)?\s*\)/.exec(value);
  let x = 0;
  let y = 0;
  if (translate) {
    x = Number.parseFloat(translate[1] as string) || 0;
    y = translate[2] !== undefined ? Number.parseFloat(translate[2]) || 0 : 0;
  } else {
    x = firstNumber(value, /translateX\(\s*(-?[\d.]+)px\s*\)/);
    y = firstNumber(value, /translateY\(\s*(-?[\d.]+)px\s*\)/);
  }
  const rotate = firstNumber(value, /rotate\(\s*(-?[\d.]+)deg\s*\)/);
  return { x, y, rotate };
}

export function composeTransform({ x, y, rotate }: PreviewTransform): string {
  const parts: string[] = [];
  if (x !== 0 || y !== 0) parts.push(`translate(${x}px, ${y}px)`);
  if (rotate !== 0) parts.push(`rotate(${rotate}deg)`);
  return parts.length > 0 ? parts.join(" ") : "none";
}
