import { type ReactElement, useEffect, useRef, useState } from "react";
import { SlideStaticFrame } from "@/components/canvas/SlideStaticFrame";
import { Button } from "@/components/ui";
import { SLIDE_ARTBOARD_16_9 } from "@/lib/presentation-canvas-helpers";
import type { TurnResultKind } from "../../../api/turn-result";

/** Where a site renders before it scales down to the card, so it shows its desktop layout. */
const SITE_ARTBOARD = { width: 1280, height: 800 } as const;

function artboardFor(kind: TurnResultKind): { width: number; height: number } {
  return kind === "slides" ? SLIDE_ARTBOARD_16_9 : SITE_ARTBOARD;
}

interface ResultPreviewProps {
  sessionId: string;
  kind: "website" | "slides";
  path: string;
  label: string;
  onOpen: () => void;
}

/**
 * The picture of a site or deck: the page itself, rendered at desktop width and
 * scaled to the card. It mounts only while near the screen, so a long chat of
 * results never holds a page per card; scrolling away frees it.
 */
export function ResultPreview({ sessionId, kind, path, label, onOpen }: ResultPreviewProps): ReactElement {
  const frameRef = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(0);
  const [nearScreen, setNearScreen] = useState(false);
  const artboard = artboardFor(kind);

  useEffect(() => {
    const node = frameRef.current;
    if (!node) return;
    setWidth(node.clientWidth);
    const resize = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    resize.observe(node);
    const visibility = new IntersectionObserver(([entry]) => setNearScreen(entry?.isIntersecting ?? false), {
      rootMargin: "200px",
    });
    visibility.observe(node);
    return () => {
      resize.disconnect();
      visibility.disconnect();
    };
  }, []);

  return (
    <Button
      ref={frameRef}
      type="button"
      variant="media"
      size="media"
      onClick={onOpen}
      aria-label={`Open preview: ${label}`}
      style={{ aspectRatio: `${artboard.width} / ${artboard.height}` }}
      className="group/result relative block w-full cursor-pointer"
    >
      {nearScreen && width > 0 ? (
        <SlideStaticFrame
          sessionId={sessionId}
          path={path}
          label={label}
          artboard={artboard}
          zoom={width / artboard.width}
          refreshKey={0}
          mode="live"
        />
      ) : (
        <span className="block size-full animate-pulse bg-muted" />
      )}
      <span className="pointer-events-none absolute right-3 bottom-3 rounded-full bg-foreground/80 px-3 py-1.5 text-xs text-background opacity-0 transition-opacity group-hover/result:opacity-100 group-focus-visible/result:opacity-100">
        Click to open preview
      </span>
    </Button>
  );
}
