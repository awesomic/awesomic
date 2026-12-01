import { describe, expect, test } from "bun:test";
import { buildSignInRouteEntries } from "../server-route-sign-in-entries.ts";

describe("sign-in route registry", () => {
  test("mounts direct social login, the native sign-in exchange, verify-access, QR sign-in and devices with the access each side needs", () => {
    const handler = async () => new Response(null);
    const entries = buildSignInRouteEntries(new Proxy({}, { get: () => handler })).filter(
      (entry) => entry !== false && entry != null,
    );
    expect(entries.map(({ id, method, path, access }) => [id, method, path, access])).toEqual([
      ["auth.google.start", "GET", "/auth/google/start", "public"],
      ["auth.google.callback", "GET", "/auth/google/callback", "public"],
      ["auth.linkedin.start", "GET", "/auth/linkedin/start", "public"],
      ["auth.linkedin.callback", "GET", "/auth/linkedin/callback", "public"],
      ["auth.facebook.start", "GET", "/auth/facebook/start", "public"],
      ["auth.facebook.callback", "GET", "/auth/facebook/callback", "public"],
      ["auth.native.exchange", "POST", "/auth/native/exchange", "public"],
      ["auth.email-confirm", "POST", "/auth/email-confirm", "public"],
      ["auth.verify-access.status", "POST", "/auth/verify-access/status", "public"],
      ["auth.verify-access.resend", "POST", "/auth/verify-access/resend", "public"],
      ["auth.qr.requests.create", "POST", "/auth/qr/requests", "public"],
      ["auth.qr.requests.claim", "POST", "/auth/qr/requests/claim", "public"],
      ["auth.qr.requests.status", "GET", "/auth/qr/requests/:id", "public"],
      ["auth.qr.requests.complete", "POST", "/auth/qr/requests/:id/complete", "public"],
      ["auth.qr.approvals.inspect", "POST", "/auth/qr/approvals/inspect", "auth"],
      ["auth.qr.approvals.decide", "POST", "/auth/qr/approvals", "auth"],
      ["auth.qr.offers.create", "POST", "/auth/qr/offers", "auth"],
      ["auth.qr.offers.inspect", "POST", "/auth/qr/offers/inspect", "public"],
      ["auth.qr.offers.status", "GET", "/auth/qr/offers/:id", "auth"],
      ["auth.sessions.list", "GET", "/auth/sessions", "auth"],
      ["auth.sessions.revoke", "DELETE", "/auth/sessions/:id", "auth"],
      ["auth.sessions.sign-out-others", "POST", "/auth/sessions/sign-out-others", "auth"],
    ]);
  });
});
