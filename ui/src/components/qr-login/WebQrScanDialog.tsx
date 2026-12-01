import { useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  useIsMobile,
} from "@/components/ui";
import { cameraErrorMessage, loadQrDecoder, scanFrameSize } from "@/lib/web-qr-camera";

/** How often a camera frame is decoded; fast enough to feel instant, light on a phone. */
const SCAN_INTERVAL_MS = 150;

interface WebQrScanDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The first QR value read; the dialog has already closed the camera. */
  onScanned: (value: string) => void;
}

const TITLE = "Scan a sign-in code";
const DESCRIPTION = "Point your camera at the QR code on the device you want to sign in.";

/** The browser-camera scanner: a sheet on phones, a dialog elsewhere. The camera runs only while it is open. */
export function WebQrScanDialog({ open, onOpenChange, onScanned }: WebQrScanDialogProps) {
  const mobile = useIsMobile();
  const body = open ? <WebQrCameraScanner onScanned={onScanned} onClose={() => onOpenChange(false)} /> : null;
  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="pb-[max(1rem,var(--app-inset-bottom))]">
          <DrawerHeader>
            <DrawerTitle>{TITLE}</DrawerTitle>
            <DrawerDescription>{DESCRIPTION}</DrawerDescription>
          </DrawerHeader>
          <div className="px-4 pb-2">{body}</div>
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{TITLE}</DialogTitle>
          <DialogDescription>{DESCRIPTION}</DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}

/** The camera view and decode loop inside the dialog; exported for tests (the dialog shell needs a real DOM). */
export function WebQrCameraScanner({
  onScanned,
  onClose,
}: {
  onScanned: (value: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const scannedRef = useRef(onScanned);
  scannedRef.current = onScanned;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the trigger: Try again reopens the camera.
  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Set when the dialog closes or retries: nothing may touch state or keep the camera after that.
    let cancelled = false;
    const releaseCamera = () => {
      if (timer) clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };

    const fail = (cause: unknown) => {
      releaseCamera();
      if (!cancelled) setError(cameraErrorMessage(cause));
    };

    (async () => {
      try {
        // The camera first, kept in `stream` the moment it opens, so every exit below can turn it off.
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (cancelled) return releaseCamera();
        const decode = await loadQrDecoder();
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true });
        const video = videoRef.current;
        if (cancelled) return releaseCamera();
        if (!video || !context) throw new Error("The camera view could not be read");
        video.srcObject = stream;
        await video.play();

        const tick = () => {
          if (cancelled) return;
          try {
            const size = scanFrameSize(video.videoWidth, video.videoHeight);
            if (size) {
              canvas.width = size.width;
              canvas.height = size.height;
              context.drawImage(video, 0, 0, size.width, size.height);
              const frame = context.getImageData(0, 0, size.width, size.height);
              const found = decode(frame.data, size.width, size.height);
              if (found?.data) {
                cancelled = true;
                releaseCamera();
                closeRef.current();
                scannedRef.current(found.data);
                return;
              }
            }
          } catch (cause) {
            // A frame that cannot be read stops the scan out loud, never silently with the camera on.
            fail(cause);
            return;
          }
          timer = setTimeout(tick, SCAN_INTERVAL_MS);
        };
        tick();
      } catch (cause) {
        fail(cause);
      }
    })();

    return () => {
      cancelled = true;
      releaseCamera();
    };
  }, [attempt]);

  if (error) {
    return (
      <div className="flex flex-col gap-3 py-2">
        <p className="text-sm text-muted-foreground" role="alert">
          {error}
        </p>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setError(null);
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 py-2">
      <div className="relative aspect-square w-full overflow-hidden rounded-lg bg-muted">
        <video ref={videoRef} className="size-full object-cover" playsInline muted aria-label="Camera view" />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-[18%] rounded-lg border-2 border-background/80"
        />
      </div>
      <Button type="button" variant="ghost" onClick={onClose}>
        Cancel
      </Button>
    </div>
  );
}
