import { type ReactElement, useEffect, useRef } from "react";
import { buildConfettiPieces, CONFETTI_DURATION_MS, confettiKeyframes } from "./result-confetti";

/** Replies already celebrated in this page, so scrolling or switching back never replays one. */
const celebrated = new Set<string>();

/**
 * Lays over the card it sits in and pops a few pieces of confetti the first
 * time the card is mostly on screen. Draws nothing when motion is reduced.
 */
export function ResultConfetti({ messageId }: { messageId: string }): ReactElement {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = host.current;
    if (!element || celebrated.has(messageId)) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        celebrated.add(messageId);
        for (const piece of buildConfettiPieces()) {
          const bit = document.createElement("span");
          bit.className = `absolute top-0 left-1/2 ${piece.color} ${piece.round ? "size-1.5 rounded-full" : "h-2.5 w-1 rounded-xs"}`;
          element.appendChild(bit);
          const animation = bit.animate(confettiKeyframes(piece), {
            duration: CONFETTI_DURATION_MS,
            delay: piece.delay,
            easing: "cubic-bezier(0.2, 0.7, 0.4, 1)",
            fill: "both",
          });
          animation.onfinish = () => bit.remove();
        }
      },
      { threshold: 0.5 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [messageId]);

  return <div ref={host} aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 overflow-visible" />;
}
