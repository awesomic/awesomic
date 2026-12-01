// Pure math for the recording equalizer — a tidy row of thin frequency bars
// (Gemini-style), mirrored around the vertical center and stretched to the
// full composer width.

export interface BarLayout {
  count: number;
  pitch: number;
  startX: number;
}

// Fit as many bars of `barWidth` (with `gap` between) as the width allows, then
// center the row so leftover space splits evenly on both sides.
export function resolveBarLayout(width: number, barWidth: number, gap: number): BarLayout {
  const pitch = barWidth + gap;
  if (width <= 0 || pitch <= 0) return { count: 0, pitch, startX: 0 };
  const count = Math.max(1, Math.floor((width + gap) / pitch));
  const used = count * pitch - gap;
  return { count, pitch, startX: Math.max(0, (width - used) / 2) };
}

// Map bar i (left→right) onto a frequency bin (low→high). Voice energy lives in
// the lower part of the spectrum, so only the lower `spectrumFraction` is used.
export function binIndexForBar(barIndex: number, barCount: number, binCount: number, spectrumFraction = 0.6): number {
  if (barCount <= 1 || binCount <= 0) return 0;
  const usable = Math.max(1, Math.floor(binCount * spectrumFraction));
  const idx = Math.round((barIndex / (barCount - 1)) * (usable - 1));
  return Math.min(usable - 1, Math.max(0, idx));
}

// Bar length for a 0…1 magnitude, kept between a floor (idle "dots") and a max.
export function barLength(magnitude: number, maxLength: number, minLength: number): number {
  const clamped = Math.min(1, Math.max(0, magnitude));
  return Math.max(minLength, clamped * maxLength);
}
