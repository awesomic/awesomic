import { afterEach, describe, expect, mock, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  claimQrOffer,
  completeQrRequest,
  createQrOffer,
  createQrRequest,
  getQrOfferStatus,
  getQrRequestStatus,
  inspectQrApproval,
  isQrApproverSignedOut,
  isQrCodeGone,
  isQrRateLimited,
  QR_POLL_SECRET_HEADER,
  submitQrApproval,
} = await import("../qr-login");

const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; init: RequestInit }> = [];

function respond(status: number, body: unknown) {
  calls.length = 0;
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

const TICKET = { requestId: "req-1", pollSecret: "secret-1", number: "42", expiresAt: 0 };

describe("QR sign-in API", () => {
  test("creates a request and reads the wire in camelCase with a 2-digit number and epoch expiry", async () => {
    respond(201, {
      request_id: "req-1",
      poll_secret: "secret-1",
      code: "x",
      number: 7,
      expires_at: "2026-10-23T10:00:00.000Z",
    });
    const created = await createQrRequest();
    expect(created).toEqual({
      requestId: "req-1",
      pollSecret: "secret-1",
      code: "x",
      number: "07",
      expiresAt: Date.parse("2026-10-23T10:00:00.000Z"),
    });
    expect(calls[0]?.url).toEndWith("/auth/qr/requests");
    expect(calls[0]?.init.method).toBe("POST");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test("polls with the secret in a header, never in the address", async () => {
    respond(200, { status: "approved", account: { email: "ana@example.com", name: "Ana" } });
    expect(await getQrRequestStatus(TICKET)).toEqual({
      status: "approved",
      account: { email: "ana@example.com", name: "Ana" },
    });
    expect(calls[0]?.url).toEndWith("/auth/qr/requests/req-1");
    expect(calls[0]?.url).not.toContain("secret-1");
    expect(new Headers(calls[0]?.init.headers).get(QR_POLL_SECRET_HEADER)).toBe("secret-1");
  });

  test("sends exact snake_case bodies for claim, complete, inspect and approve", async () => {
    respond(201, { request_id: "r", poll_secret: "p", number: 55, expires_at: "2026-10-23T10:00:00.000Z" });
    await claimQrOffer("offer-code");
    expect(calls[0]?.init.body).toBe('{"code":"offer-code"}');

    respond(200, { token: "t", user: { id: "u" } });
    await completeQrRequest(TICKET);
    expect(calls[0]?.url).toEndWith("/auth/qr/requests/req-1/complete");
    expect(calls[0]?.init.body).toBe('{"poll_secret":"secret-1"}');

    respond(200, { device_label: "Chrome · macOS", created_at: "2026-10-23T10:00:00.000Z", expires_at: "x" });
    expect(await inspectQrApproval("c")).toEqual({
      deviceLabel: "Chrome · macOS",
      createdAt: Date.parse("2026-10-23T10:00:00.000Z"),
    });

    respond(200, { status: "approved" });
    expect(await submitQrApproval("c", "07")).toBe("approved");
    expect(calls[0]?.init.body).toBe('{"code":"c","number":7}');
    respond(200, { status: "denied" });
    expect(await submitQrApproval("c", null)).toBe("denied");
    expect(calls[0]?.init.body).toBe('{"code":"c","number":null}');
  });

  test("offers: create once, then read the claim with its approve code", async () => {
    respond(201, {
      offer_id: "o-1",
      code: "x",
      expires_at: "2026-10-23T10:00:00Z",
    });
    expect((await createQrOffer()).offerId).toBe("o-1");
    respond(200, { status: "claimed", device_label: "Safari · iOS", approve_code: "a" });
    expect(await getQrOfferStatus("o-1")).toEqual({ status: "claimed", deviceLabel: "Safari · iOS", approveCode: "a" });
  });

  test("classifies the errors the screens explain", async () => {
    for (const [status, check] of [
      [404, isQrCodeGone],
      [429, isQrRateLimited],
      [410, isQrApproverSignedOut],
    ] as const) {
      respond(status, { error: "x" });
      const error = await createQrOffer().catch((caught: unknown) => caught);
      expect(check(error)).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    }
  });
});
