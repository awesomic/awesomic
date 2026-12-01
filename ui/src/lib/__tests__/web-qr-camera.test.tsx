import { afterEach, describe, expect, test } from "bun:test";
import { QRCodeSVG } from "qrcode.react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildQrLoginUrl } from "../qr-login-code";
import {
  cameraErrorMessage,
  canScanWithWebCamera,
  loadQrDecoder,
  QR_SCAN_FRAME_WIDTH,
  scanFrameSize,
} from "../web-qr-camera";

const originalWindow = (globalThis as Record<string, unknown>).window;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function browser(secure: boolean, getUserMedia: unknown) {
  Object.assign(globalThis, { window: { isSecureContext: secure } });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: getUserMedia === undefined ? undefined : { getUserMedia } },
  });
}

afterEach(() => {
  Object.assign(globalThis, { window: originalWindow });
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
});

describe("canScanWithWebCamera", () => {
  test("only a secure page with getUserMedia may ask for the camera", () => {
    browser(true, () => undefined);
    expect(canScanWithWebCamera()).toBe(true);
    browser(false, () => undefined);
    expect(canScanWithWebCamera()).toBe(false);
    browser(true, undefined);
    expect(canScanWithWebCamera()).toBe(false);
  });
});

describe("cameraErrorMessage", () => {
  const named = (name: string) => Object.assign(new Error("x"), { name });

  test("names the fix for each way the camera can refuse", () => {
    expect(cameraErrorMessage(named("NotAllowedError"))).toContain("Allow camera access");
    expect(cameraErrorMessage(named("SecurityError"))).toContain("Allow camera access");
    expect(cameraErrorMessage(named("NotFoundError"))).toBe("This device has no camera to scan with.");
    expect(cameraErrorMessage(named("OverconstrainedError"))).toBe("This device has no camera to scan with.");
    expect(cameraErrorMessage(named("NotReadableError"))).toContain("Another app is using the camera");
  });

  test("anything else, including a failed decoder load, is a plain try again", () => {
    expect(cameraErrorMessage(new TypeError("Failed to fetch dynamically imported module"))).toBe(
      "Couldn't open the camera. Try again.",
    );
    expect(cameraErrorMessage("nope")).toBe("Couldn't open the camera. Try again.");
  });
});

describe("scanFrameSize", () => {
  test("shrinks a large camera frame to the decode width, keeping its shape", () => {
    expect(scanFrameSize(1920, 1080)).toEqual({ width: QR_SCAN_FRAME_WIDTH, height: 360 });
  });

  test("never upscales a small frame, and waits while the camera reports no size", () => {
    expect(scanFrameSize(480, 640)).toEqual({ width: 480, height: 640 });
    expect(scanFrameSize(0, 0)).toBeNull();
  });
});

/** Rasterizes the exact QR the login page draws (same component, same options) into RGBA pixels. */
function renderQrPixels(value: string, moduleSize = 4, quiet = 4) {
  const svg = renderToStaticMarkup(<QRCodeSVG value={value} size={192} marginSize={0} />);
  const modules = Number(/viewBox="0 0 (\d+) /.exec(svg)?.[1]);
  const dark = /fill="#000000" d="([^"]+)"/.exec(svg)?.[1] ?? "";
  const side = (modules + quiet * 2) * moduleSize;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const [, x, y, run] of dark.matchAll(/M(\d+)[ ,](\d+)\s*h(\d+)/g)) {
    for (let column = Number(x); column < Number(x) + Number(run); column += 1) {
      for (let dy = 0; dy < moduleSize; dy += 1) {
        for (let dx = 0; dx < moduleSize; dx += 1) {
          const px = (column + quiet) * moduleSize + dx;
          const py = (Number(y) + quiet) * moduleSize + dy;
          pixels.fill(0, (py * side + px) * 4, (py * side + px) * 4 + 3);
        }
      }
    }
  }
  return { pixels, side };
}

describe("loadQrDecoder", () => {
  test("reads back the sign-in link exactly as the login page draws it", async () => {
    const link = buildQrLoginUrl("https://studio.awesomic.com", "request", "Z".repeat(43));
    const { pixels, side } = renderQrPixels(link);
    const decode = await loadQrDecoder();
    expect(decode(pixels, side, side)?.data).toBe(link);
  });
});
