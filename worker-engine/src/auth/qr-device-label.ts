/**
 * A short human label for the device that asked to be signed in by QR code
 * ("Chrome · macOS", "Safari · iPhone", "Awesomic app · Android"), shown on the
 * approving device. It is a hint read from a caller-controlled User-Agent, never
 * an identity: the number match is what protects the sign-in.
 *
 * Our shells add no User-Agent marker of their own, so "Awesomic app" is inferred
 * from the embedded-browser shape: an Electron UA (the desktop shell), an Android
 * WebView (`; wv)`), or an iOS WebKit UA without the `Safari/` token. Another
 * app's in-app browser can share that shape; the label stays a hint.
 */

export const QR_DEVICE_LABEL_MAX_LENGTH = 60;
const UNKNOWN_DEVICE_LABEL = "Unknown device";

function detectOs(ua: string): string | null {
  if (/iPhone|iPod/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Macintosh|Mac OS X/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

function detectBrowser(ua: string, os: string | null): string | null {
  if (/Electron\//.test(ua)) return "Awesomic app";
  if (os === "Android" && /; wv\)/.test(ua)) return "Awesomic app";
  if (/Edg(e|A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/CriOS\/|Chrome\//.test(ua)) return "Chrome";
  if ((os === "iPhone" || os === "iPad") && !/Safari\//.test(ua)) return "Awesomic app";
  if (/Safari\//.test(ua)) return "Safari";
  return null;
}

export function deviceLabelFromUserAgent(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").slice(0, 1024);
  const os = detectOs(ua);
  const browser = detectBrowser(ua, os);
  const label = [browser, os].filter((part): part is string => part !== null).join(" · ") || UNKNOWN_DEVICE_LABEL;
  return label.slice(0, QR_DEVICE_LABEL_MAX_LENGTH);
}
