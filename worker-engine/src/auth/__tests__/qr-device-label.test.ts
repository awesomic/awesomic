import { describe, expect, test } from "bun:test";
import { deviceLabelFromUserAgent, QR_DEVICE_LABEL_MAX_LENGTH } from "../qr-device-label.ts";

const UAS = {
  chromeMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  safariIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  iosWebView:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  androidWebView:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  edgeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
  chromeIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1",
  desktopShell:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Electron/32.0.0 Safari/537.36",
};

describe("deviceLabelFromUserAgent", () => {
  test.each([
    [UAS.chromeMac, "Chrome · macOS"],
    [UAS.safariIphone, "Safari · iPhone"],
    [UAS.iosWebView, "Awesomic app · iPhone"],
    [UAS.androidWebView, "Awesomic app · Android"],
    [UAS.chromeAndroid, "Chrome · Android"],
    [UAS.edgeWindows, "Edge · Windows"],
    [UAS.firefoxLinux, "Firefox · Linux"],
    [UAS.chromeIos, "Chrome · iPhone"],
    [UAS.desktopShell, "Awesomic app · macOS"],
  ])("labels %s", (ua, label) => {
    expect(deviceLabelFromUserAgent(ua)).toBe(label);
  });

  test("falls back for a missing or unknown agent", () => {
    expect(deviceLabelFromUserAgent(null)).toBe("Unknown device");
    expect(deviceLabelFromUserAgent("")).toBe("Unknown device");
    expect(deviceLabelFromUserAgent("curl/8.0")).toBe("Unknown device");
  });

  test("never exceeds the label limit", () => {
    expect(deviceLabelFromUserAgent(`${UAS.chromeMac}${"x".repeat(5000)}`).length).toBeLessThanOrEqual(
      QR_DEVICE_LABEL_MAX_LENGTH,
    );
  });
});
