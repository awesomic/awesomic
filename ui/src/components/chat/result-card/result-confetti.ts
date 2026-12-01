/**
 * The small celebration on the first result a chat shows: a few pieces in three
 * theme colours pop up from the top of the card, drift, and fall away. Quiet on
 * purpose; it never runs for a person who asked their system for less motion.
 */

/** Theme colours only (three, so it reads as one accent, not a party). */
export const CONFETTI_COLORS = ["bg-chart-1", "bg-chart-2", "bg-chart-4"] as const;

export const CONFETTI_PIECES = 22;
export const CONFETTI_DURATION_MS = 1700;

export interface ConfettiPiece {
  color: (typeof CONFETTI_COLORS)[number];
  /** A dot, or a short strip. */
  round: boolean;
  /** Pixels sideways, up to the peak, and down to where it fades. Negative `rise` is up. */
  drift: number;
  rise: number;
  fall: number;
  /** Degrees turned over the whole flight. */
  spin: number;
  /** Milliseconds before this piece starts, so the burst is not one flat puff. */
  delay: number;
}

/** The pieces of one burst; `random` is injected so a test can pin it. */
export function buildConfettiPieces(random: () => number = Math.random): ConfettiPiece[] {
  return Array.from({ length: CONFETTI_PIECES }, (_, index) => {
    // Fan upward: sideways spread is wide, the rise modest.
    const direction = random() < 0.5 ? -1 : 1;
    return {
      color: CONFETTI_COLORS[index % CONFETTI_COLORS.length] as (typeof CONFETTI_COLORS)[number],
      round: index % 3 === 0,
      drift: direction * (30 + random() * 150),
      rise: -(40 + random() * 70),
      fall: 150 + random() * 110,
      spin: direction * (180 + random() * 360),
      delay: random() * 120,
    };
  });
}

/** Web Animations keyframes for one piece: pop out, hang a moment, fall and fade. */
export function confettiKeyframes(piece: ConfettiPiece): Keyframe[] {
  const at = (x: number, y: number, turn: number) => `translate(${x}px, ${y}px) rotate(${turn}deg)`;
  return [
    { transform: at(0, 0, 0), opacity: 0, offset: 0 },
    { transform: at(piece.drift * 0.7, piece.rise, piece.spin * 0.4), opacity: 1, offset: 0.25 },
    { transform: at(piece.drift * 0.9, piece.rise + piece.fall * 0.35, piece.spin * 0.7), opacity: 1, offset: 0.6 },
    { transform: at(piece.drift, piece.rise + piece.fall, piece.spin), opacity: 0, offset: 1 },
  ];
}
