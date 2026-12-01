import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { fitWelcomeStage, WELCOME_STAGE_WIDTH } from "./new-task-onboarding-surface";

/**
 * The welcome scenes are drawn for a 436px stage. On a touch tablet the dialog
 * is wider, and laid out at that width the scenes spread apart and the prompt
 * card sat in a corner; scaled as a whole they keep the composition they were
 * drawn with, just larger — the way the phone stories scale them.
 */
export function ScaledWelcomeStage({ children }: { children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [frame, setFrame] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const element = frameRef.current;
    if (!element) return;
    const update = () => setFrame({ width: element.clientWidth, height: element.clientHeight });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fit = fitWelcomeStage(frame.width, frame.height);
  return (
    <div ref={frameRef} className="relative size-full overflow-hidden rounded-xl">
      {frame.width > 0 ? (
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{ width: WELCOME_STAGE_WIDTH, height: fit.stageHeight, transform: `scale(${fit.scale})` }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}
