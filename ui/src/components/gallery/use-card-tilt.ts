import { type PointerEvent, useCallback, useEffect, useRef } from "react";

const TILT_PROPERTIES = ["--tilt-x", "--tilt-y", "--tilt-z", "--pointer-x", "--pointer-y"] as const;

export function useCardTilt(maxDegrees = 5, depth = 14) {
  const ref = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const element = ref.current;
      if (!element || event.pointerType === "touch") return;
      const rect = element.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width - 0.5;
      const y = (event.clientY - rect.top) / rect.height - 0.5;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        element.style.setProperty("--tilt-x", `${(y * maxDegrees).toFixed(2)}deg`);
        element.style.setProperty("--tilt-y", `${(-x * maxDegrees).toFixed(2)}deg`);
        element.style.setProperty("--tilt-z", `${depth}px`);
        element.style.setProperty("--pointer-x", `${Math.round(event.clientX - rect.left)}px`);
        element.style.setProperty("--pointer-y", `${Math.round(event.clientY - rect.top)}px`);
      });
    },
    [depth, maxDegrees],
  );

  const onPointerLeave = useCallback(() => {
    const element = ref.current;
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    if (!element) return;
    for (const property of TILT_PROPERTIES) element.style.removeProperty(property);
  }, []);

  return { ref, onPointerMove, onPointerLeave };
}
