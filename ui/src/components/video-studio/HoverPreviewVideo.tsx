import { useCallback, useRef } from "react";

interface HoverPreviewVideoProps {
  src: string;
  className?: string;
}

/**
 * A muted clip preview that plays only while the pointer is over it. Node clips
 * must NOT autoplay-loop on the canvas: many nodes playing at once is visually
 * noisy, and (because React does not reliably apply the JSX `muted` attribute to
 * a `<video>` before autoplay begins) an autoplaying clip can leak audio. We
 * therefore keep the element paused on the first frame and drive play/pause from
 * pointer enter/leave, forcing `muted` imperatively right before playback.
 */
export function HoverPreviewVideo({ src, className }: HoverPreviewVideoProps) {
  const ref = useRef<HTMLVideoElement>(null);

  const handleEnter = useCallback(() => {
    const video = ref.current;
    if (!video) return;
    video.muted = true; // guarantee silence even if the JSX attribute missed on mount
    void video.play().catch(() => {
      // Autoplay/gesture rejections are non-fatal — the clip just stays paused.
    });
  }, []);

  const handleLeave = useCallback(() => {
    const video = ref.current;
    if (!video) return;
    video.pause();
    video.currentTime = 0; // reset to the first frame so the node shows a stable poster
  }, []);

  return (
    <video
      ref={ref}
      src={src}
      muted
      loop
      playsInline
      preload="metadata"
      className={className}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    />
  );
}
