import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { fitStoryStage, STORY_STAGE, type StoryStageFit } from "@/lib/onboarding/welcome-stories";

export function MobileScaledMedia({ children }: { children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<StoryStageFit>({ scale: 1, stageHeight: STORY_STAGE.maxHeight });

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const update = () => setFit(fitStoryStage(frame.clientWidth, frame.clientHeight));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={frameRef} className="relative aspect-[3/4] min-h-0 w-full shrink">
      <div
        className="relative mx-auto overflow-hidden rounded-xl"
        style={{ width: STORY_STAGE.width * fit.scale, height: fit.stageHeight * fit.scale }}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{ width: STORY_STAGE.width, height: fit.stageHeight, transform: `scale(${fit.scale})` }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
