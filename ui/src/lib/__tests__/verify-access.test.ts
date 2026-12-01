import { beforeEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { ApiError } = await import("../../api/client");
const {
  forgetVerifyAccessEmail,
  isAccessVerificationRequired,
  maskEmail,
  studioPasswordLinkSent,
  readVerifyAccessEmail,
  rememberVerifyAccessEmail,
  verifyAccessLinkState,
} = await import("../verify-access");

beforeEach(() => {
  installStoragePolyfills();
});

describe("maskEmail", () => {
  test("keeps the first letter and the domain", () => {
    expect(maskEmail("subscriptions@acme.com")).toBe("s•••@acme.com");
    expect(maskEmail("  a@b.co ")).toBe("a•••@b.co");
  });

  test("masks anything that is not an address whole", () => {
    expect(maskEmail("no-at-sign")).toBe("•••");
    expect(maskEmail("@domain.com")).toBe("•••");
    expect(maskEmail("user@")).toBe("•••");
  });
});

describe("verifyAccessLinkState", () => {
  // The page says "we sent a link" only on `sent`; a failed claim email reads `not_sent`.
  test("follows the worker's link_sent for a pending claim and promises nothing otherwise", () => {
    expect(verifyAccessLinkState({ verifyAccess: true, linkSent: true })).toBe("sent");
    expect(verifyAccessLinkState({ verifyAccess: true, linkSent: false })).toBe("not_sent");
    expect(verifyAccessLinkState({ verifyAccess: true, linkSent: null })).toBe("unknown");
    expect(verifyAccessLinkState({ verifyAccess: false, linkSent: null })).toBe("unknown");
    expect(verifyAccessLinkState({ verifyAccess: false, linkSent: true })).toBe("unknown");
  });
});

describe("isAccessVerificationRequired", () => {
  test("only the worker's verify-access refusal counts", () => {
    expect(
      isAccessVerificationRequired(new ApiError({ status: 403, body: { code: "ACCESS_VERIFICATION_REQUIRED" } })),
    ).toBe(true);
    expect(isAccessVerificationRequired(new ApiError({ status: 403, body: { code: "FORBIDDEN" } }))).toBe(false);
    expect(
      isAccessVerificationRequired(new ApiError({ status: 401, body: { code: "ACCESS_VERIFICATION_REQUIRED" } })),
    ).toBe(false);
    expect(isAccessVerificationRequired(new Error("ACCESS_VERIFICATION_REQUIRED"))).toBe(false);
  });
});

describe("the remembered email", () => {
  test("is kept for the tab and forgotten on request", () => {
    expect(readVerifyAccessEmail()).toBeNull();
    rememberVerifyAccessEmail(" owner@acme.com ");
    expect(readVerifyAccessEmail()).toBe("owner@acme.com");
    rememberVerifyAccessEmail(null);
    expect(readVerifyAccessEmail()).toBe("owner@acme.com");
    forgetVerifyAccessEmail();
    expect(readVerifyAccessEmail()).toBeNull();
  });
});

describe("studioPasswordLinkSent", () => {
  test("reads the worker's link-sent answer once, and nothing else", () => {
    const body = { code: "STUDIO_PASSWORD_LINK_SENT", message: "We sent a link." };
    expect(studioPasswordLinkSent(new ApiError({ status: 403, body }))).toEqual({
      message: "We sent a link.",
      resetUrl: null,
    });
    expect(
      studioPasswordLinkSent(new ApiError({ status: 403, body: { ...body, reset_url: "http://localhost/r" } })),
    ).toEqual({ message: "We sent a link.", resetUrl: "http://localhost/r" });
    expect(studioPasswordLinkSent(new ApiError({ status: 401, body }))).toBeNull();
    expect(
      studioPasswordLinkSent(new ApiError({ status: 403, body: { code: "ACCESS_VERIFICATION_REQUIRED" } })),
    ).toBeNull();
    expect(studioPasswordLinkSent(new Error("network"))).toBeNull();
  });
});
