import { Check, Loader2, Pencil, RotateCcw } from "lucide-react";
import { type PointerEvent, type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui";

const CANVAS_WIDTH = 960;
const CANVAS_HEIGHT = 540;
const STROKE_PX = 7;

function maskFileName(sourceName: string): string {
  const stem = sourceName
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/^-+|-+$/g, "");
  return `${stem || "image"}-mask.png`;
}

/**
 * Tracks how the source image was laid out inside the visible canvas
 * (centered, scaled to fit). We use this to map pointer events from
 * canvas pixels back into image-native pixels for the offscreen mask.
 *
 * The mask is rendered at the image's natural resolution so the model
 * gets a pixel-aligned mask — sending a 960×540 mask for a 1920×1080
 * image would force the provider to resize and lose edge fidelity.
 */
interface ImagePlacement {
  naturalWidth: number;
  naturalHeight: number;
  offsetX: number;
  offsetY: number;
  scale: number;
}

interface AnnotationResult {
  maskFile: File | null;
}

interface ImageAnnotationDialogProps {
  open: boolean;
  imageUrl: string | null;
  sourceName: string;
  onOpenChange: (open: boolean) => void;
  onSave: (result: AnnotationResult) => void;
}

export function ImageAnnotationDialog({
  open,
  imageUrl,
  sourceName,
  onOpenChange,
  onSave,
}: ImageAnnotationDialogProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const placementRef = useRef<ImagePlacement | null>(null);
  const drawingRef = useRef(false);
  const imageReadyRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [canvasReadyKey, setCanvasReadyKey] = useState(0);
  const [hasStrokes, setHasStrokes] = useState(false);

  const setCanvasNode = useCallback((node: HTMLCanvasElement | null): void => {
    canvasRef.current = node;
    if (node) setCanvasReadyKey((key) => key + 1);
  }, []);

  useEffect(() => {
    // These ticks intentionally re-run image setup after canvas mount/reset.
    void canvasReadyKey;
    void reloadKey;
    if (!open || !imageUrl) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let cancelled = false;
    imageReadyRef.current = false;
    setLoading(true);
    setError(null);
    setHasStrokes(false);

    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      if (!img.naturalWidth || !img.naturalHeight) {
        setError("Could not read image dimensions for annotation.");
        setLoading(false);
        return;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const scale = Math.min(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
      const width = img.naturalWidth * scale;
      const height = img.naturalHeight * scale;
      const x = (canvas.width - width) / 2;
      const y = (canvas.height - height) / 2;
      ctx.drawImage(img, x, y, width, height);
      placementRef.current = {
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        offsetX: x,
        offsetY: y,
        scale,
      };
      // Build the offscreen mask canvas at the image's native dimensions
      // — black everywhere, will be painted white where the user draws.
      const mask = document.createElement("canvas");
      mask.width = img.naturalWidth;
      mask.height = img.naturalHeight;
      const maskCtx = mask.getContext("2d");
      if (maskCtx) {
        maskCtx.fillStyle = "#000000";
        maskCtx.fillRect(0, 0, mask.width, mask.height);
      }
      maskCanvasRef.current = mask;
      imageReadyRef.current = true;
      setLoading(false);
    };
    img.onerror = () => {
      if (cancelled) return;
      setError("Could not load image for annotation.");
      setLoading(false);
    };
    if (imageUrl.startsWith("http")) {
      const sourceOrigin = new URL(imageUrl, window.location.href).origin;
      if (sourceOrigin !== window.location.origin) img.crossOrigin = "anonymous";
    }
    img.src = imageUrl;

    return () => {
      cancelled = true;
    };
  }, [canvasReadyKey, imageUrl, open, reloadKey]);

  const drawOnImage = useCallback(
    (event: PointerEvent<HTMLCanvasElement>, start = false): void => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      const mask = maskCanvasRef.current;
      const maskCtx = mask?.getContext("2d");
      const placement = placementRef.current;
      if (!canvas || !ctx || !mask || !maskCtx || !placement || loading || !imageReadyRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
      const y = ((event.clientY - rect.top) / rect.height) * canvas.height;
      // Map canvas-space stroke into image-native space for the mask.
      const ix = (x - placement.offsetX) / placement.scale;
      const iy = (y - placement.offsetY) / placement.scale;
      const maskLineWidth = STROKE_PX / placement.scale;

      ctx.lineWidth = STROKE_PX;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#e11d48";
      maskCtx.lineWidth = maskLineWidth;
      maskCtx.lineCap = "round";
      maskCtx.lineJoin = "round";
      maskCtx.strokeStyle = "#ffffff";

      if (start) {
        drawingRef.current = true;
        ctx.beginPath();
        ctx.moveTo(x, y);
        maskCtx.beginPath();
        maskCtx.moveTo(ix, iy);
        canvas.setPointerCapture(event.pointerId);
        return;
      }
      if (!drawingRef.current) return;
      ctx.lineTo(x, y);
      ctx.stroke();
      maskCtx.lineTo(ix, iy);
      maskCtx.stroke();
      if (!hasStrokes) setHasStrokes(true);
    },
    [hasStrokes, loading],
  );

  const save = useCallback(() => {
    const mask = maskCanvasRef.current;
    if (!hasStrokes || !mask) {
      // No strokes drawn — close without a mask. Caller treats this as
      // "user cancelled marking a region", source stays unchanged.
      onSave({ maskFile: null });
      onOpenChange(false);
      return;
    }
    mask.toBlob((blob) => {
      if (!blob) {
        setError("Could not export annotation mask.");
        return;
      }
      onSave({ maskFile: new File([blob], maskFileName(sourceName), { type: "image/png" }) });
      onOpenChange(false);
    }, "image/png");
  }, [hasStrokes, onOpenChange, onSave, sourceName]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl p-0">
        <DialogHeader className="border-b border-border px-5 py-4">
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="size-4" />
            Mark the area to edit
          </DialogTitle>
          <DialogDescription>
            Draw over the regions you want changed. We'll send a precise mask so the rest of the image stays untouched.
          </DialogDescription>
        </DialogHeader>
        <div className="p-5">
          <div className="relative overflow-hidden rounded-md border border-border bg-muted">
            <canvas
              ref={setCanvasNode}
              width={CANVAS_WIDTH}
              height={CANVAS_HEIGHT}
              className="aspect-video w-full touch-none"
              onPointerDown={(event) => drawOnImage(event, true)}
              onPointerMove={(event) => drawOnImage(event)}
              onPointerUp={() => {
                drawingRef.current = false;
              }}
              onPointerCancel={() => {
                drawingRef.current = false;
              }}
              aria-label="Draw mask on image"
            />
            {loading ? (
              <div className="absolute inset-0 flex items-center justify-center bg-background/80">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : null}
          </div>
          {error ? <p className="mt-2 text-sm text-error">{error}</p> : null}
        </div>
        <DialogFooter className="border-t border-border px-5 py-4">
          <Button type="button" variant="ghost" onClick={() => setReloadKey((key) => key + 1)} disabled={loading}>
            <RotateCcw className="mr-2 size-4" />
            Reset
          </Button>
          <Button type="button" onClick={save} disabled={loading || Boolean(error)}>
            <Check className="mr-2 size-4" />
            {hasStrokes ? "Save mask" : "Done"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
