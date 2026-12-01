import { useEffect, useRef } from "react";
import { barLength, binIndexForBar, resolveBarLayout } from "./voice-equalizer";

interface VoiceEqualizerProps {
  analyser: AnalyserNode | null;
  className?: string;
}

const BAR_WIDTH = 2;
const BAR_GAP = 4;
const BAR_MIN = 2;
const MAX_BAR_HEIGHT = 40;

// Recording waveform, Gemini-style: a tidy row of thin frequency bars mirrored
// around the vertical center, spanning the full width, driven by the mic's
// frequency spectrum. Idle audio collapses each bar to a faint dot.
export function VoiceEqualizer({ analyser, className }: VoiceEqualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const frequencies = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    let frame = 0;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      // Clamp the CSS size before it drives the backing store. A <canvas> is a
      // replaced element: if a caller's CSS ever lets the width/height attribute
      // (intrinsic size) win over the layout box, clientWidth feeds back into
      // canvas.width every frame and explodes. The clamp keeps that bounded.
      const cssWidth = Math.min(canvas.clientWidth, 4096);
      const cssHeight = Math.min(canvas.clientHeight, 256);
      const pxWidth = Math.max(1, Math.round(cssWidth * dpr));
      const pxHeight = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
        canvas.width = pxWidth;
        canvas.height = pxHeight;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      if (analyser && frequencies) analyser.getByteFrequencyData(frequencies);

      const mid = cssHeight / 2;
      const maxLength = Math.min(MAX_BAR_HEIGHT, cssHeight * 0.6);
      const layout = resolveBarLayout(cssWidth, BAR_WIDTH, BAR_GAP);
      ctx.strokeStyle = getComputedStyle(canvas).color;
      ctx.lineWidth = BAR_WIDTH;
      ctx.lineCap = "round";
      for (let i = 0; i < layout.count; i += 1) {
        const magnitude = frequencies
          ? (frequencies[binIndexForBar(i, layout.count, frequencies.length)] ?? 0) / 255
          : 0;
        const length = barLength(magnitude, maxLength, BAR_MIN);
        const x = layout.startX + i * layout.pitch + BAR_WIDTH / 2;
        ctx.beginPath();
        ctx.moveTo(x, mid - length / 2);
        ctx.lineTo(x, mid + length / 2);
        ctx.stroke();
      }

      if (!reducedMotion) frame = requestAnimationFrame(draw);
    };

    draw();
    return () => cancelAnimationFrame(frame);
  }, [analyser]);

  return <canvas ref={canvasRef} className={className} role="presentation" />;
}
