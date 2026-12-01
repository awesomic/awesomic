import { describe, expect, test } from "bun:test";
import { SESSION_ISSUING_PATHS } from "@/api/middleware/cross-site-write-guard.ts";
import {
  drawQrMatchNumber,
  mintQrSecret,
  QR_LOGIN_COMPLETE_PATH,
  QR_LOGIN_PATHS,
  qrLoginKeys,
  sha256Hex,
} from "../qr-login.ts";

describe("QR sign-in helpers", () => {
  test("mints 32-byte base64url secrets that never repeat", () => {
    const secrets = new Set(Array.from({ length: 50 }, mintQrSecret));
    expect(secrets.size).toBe(50);
    for (const secret of secrets) expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("hashes to sha256 hex", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("draws two-digit numbers only", () => {
    for (let i = 0; i < 500; i += 1) {
      const n = drawQrMatchNumber();
      expect(Number.isInteger(n) && n >= 10 && n <= 99).toBe(true);
    }
  });

  test("namespaces every key by the app origin, so Studio and Super never share codes", () => {
    const studio = qrLoginKeys("https://studio.example.test/");
    const superKeys = qrLoginKeys("https://super.example.test");
    expect(studio.prefix).toBe("qr:https://studio.example.test:");
    for (const key of [
      studio.request("id"),
      studio.approve("h"),
      studio.offer("id"),
      studio.offerCode("h"),
      studio.ready("id"),
      studio.offerRatePrefix,
    ]) {
      expect(key.startsWith(studio.prefix)).toBe(true);
    }
    expect(studio.request("id")).not.toBe(superKeys.request("id"));
  });

  test("the complete route is guarded as a session-issuing path", () => {
    expect(QR_LOGIN_PATHS.complete).toBe(QR_LOGIN_COMPLETE_PATH);
    expect(SESSION_ISSUING_PATHS.has(QR_LOGIN_COMPLETE_PATH)).toBe(true);
  });
});
