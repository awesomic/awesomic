import { describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { holdQrApproval, QR_HELD_APPROVAL_MS, takeHeldQrApproval } = await import("../qr-held-approval");
const { STORAGE_KEYS } = await import("../storage-keys");

describe("held QR approval", () => {
  test("hands the scanned code back once", () => {
    holdQrApproval("code-1", 1_000);
    expect(takeHeldQrApproval(2_000)).toBe("code-1");
    expect(takeHeldQrApproval(2_000)).toBeNull();
  });

  test("survives a full-page social sign-in round trip: it lives in this tab's session storage", () => {
    holdQrApproval("code-3", 1_000);
    expect(sessionStorage.getItem(STORAGE_KEYS.qrHeldApproval)).toContain("code-3");
    expect(takeHeldQrApproval(2_000)).toBe("code-3");
    expect(sessionStorage.getItem(STORAGE_KEYS.qrHeldApproval)).toBeNull();
  });

  test("never outlives the sign-in request it came from, and ignores a malformed value", () => {
    holdQrApproval("code-2", 1_000);
    expect(takeHeldQrApproval(1_000 + QR_HELD_APPROVAL_MS)).toBeNull();
    sessionStorage.setItem(STORAGE_KEYS.qrHeldApproval, "{not json");
    expect(takeHeldQrApproval(2_000)).toBeNull();
  });
});
