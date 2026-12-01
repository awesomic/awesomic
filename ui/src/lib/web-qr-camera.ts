/**
 * Scanning a sign-in QR code with the browser's own camera, for the web where
 * the app shell's native scanner is missing. The decoder (`jsqr`) loads only
 * when a scan starts.
 */

/** True when this page may ask for a camera: a secure page with getUserMedia. */
export function canScanWithWebCamera(): boolean {
  if (typeof window === "undefined" || !window.isSecureContext) return false;
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

/** What to tell the person when the camera would not open, by the browser's error name. */
export function cameraErrorMessage(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Allow camera access for this site in your browser, then try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "This device has no camera to scan with.";
    case "NotReadableError":
      return "Another app is using the camera. Close it and try again.";
    default:
      return "Couldn't open the camera. Try again.";
  }
}

/** The largest frame width decoded; a phone camera's full frame is slow to scan and no more accurate. */
export const QR_SCAN_FRAME_WIDTH = 640;

/** Frame size to decode, keeping the camera's aspect ratio and never upscaling. */
export function scanFrameSize(videoWidth: number, videoHeight: number): { width: number; height: number } | null {
  if (videoWidth <= 0 || videoHeight <= 0) return null;
  const scale = Math.min(1, QR_SCAN_FRAME_WIDTH / videoWidth);
  return { width: Math.round(videoWidth * scale), height: Math.round(videoHeight * scale) };
}

type Decoder = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;

let decoder: Promise<Decoder> | null = null;

/** The QR decoder, loaded once on first use. */
export function loadQrDecoder(): Promise<Decoder> {
  decoder ??= import("jsqr").then(
    ({ default: jsQR }) =>
      (data, width, height) =>
        jsQR(data, width, height, { inversionAttempts: "dontInvert" }),
    (error) => {
      // A failed chunk load (a deploy replaced it) must not stick: the next scan retries.
      decoder = null;
      throw error;
    },
  );
  return decoder;
}
