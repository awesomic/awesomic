/**
 * Tests for the Claude Code handoff token signer/verifier.
 *
 * Invariants:
 *   - sign + verify roundtrip yields the original payload.
 *   - HMAC mismatch (tampered signature OR payload) → bad_signature.
 *   - Tokens past `expiresAt` → expired, even with a valid signature.
 *   - Signing without EXPORT_HANDOFF_SECRET set throws fast.
 *   - Verifying with no secret configured returns bad_signature (does not leak
 *     env state via a separate code path).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  HANDOFF_TOKEN_TTL_MS,
  HandoffSecretMissingError,
  signHandoffToken,
  verifyHandoffToken,
} from "../handoff-token.ts";

// Low-entropy fixture so gitleaks' generic-api-key heuristic doesn't flag the
// test file. Length is what matters for HandoffSecretMissingError's >=32 gate.
const TEST_SECRET = "a".repeat(40);

let originalSecret: string | undefined;

beforeEach(() => {
  originalSecret = process.env.EXPORT_HANDOFF_SECRET;
  process.env.EXPORT_HANDOFF_SECRET = TEST_SECRET;
});

afterEach(() => {
  if (originalSecret === undefined) {
    delete process.env.EXPORT_HANDOFF_SECRET;
  } else {
    process.env.EXPORT_HANDOFF_SECRET = originalSecret;
  }
});

describe("signHandoffToken / verifyHandoffToken", () => {
  it("roundtrips a valid payload", () => {
    const payload = {
      runId: "11111111-1111-1111-1111-111111111111",
      exportId: "handoff-abc",
      expiresAt: Date.now() + HANDOFF_TOKEN_TTL_MS,
    };
    const token = signHandoffToken(payload);
    const result = verifyHandoffToken(token);

    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
    expect(result.payload.runId).toBe(payload.runId);
    expect(result.payload.exportId).toBe(payload.exportId);
    expect(result.payload.expiresAt).toBe(payload.expiresAt);
  });

  it("the token format is `<base64url-payload>.<base64url-sig>`", () => {
    const token = signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 });
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("rejects an empty / malformed token shape", () => {
    expect(verifyHandoffToken("")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyHandoffToken("no-dot-here")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyHandoffToken(".trailing-only")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyHandoffToken("leading-only.")).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects a tampered signature", () => {
    const token = signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 });
    const [payload, _sig] = token.split(".");
    const tampered = `${payload}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect(verifyHandoffToken(tampered)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a tampered payload (signature was bound to original payload)", () => {
    const token = signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 });
    const [_payload, sig] = token.split(".");
    // Replace the payload with a different one — sig still references the
    // original payload, so verification must fail.
    const otherPayloadB64 = Buffer.from(JSON.stringify({ runId: "evil", exportId: "evil", expiresAt: 9 }))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(verifyHandoffToken(`${otherPayloadB64}.${sig}`)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects an expired token even when correctly signed", () => {
    const token = signHandoffToken({
      runId: "r",
      exportId: "e",
      expiresAt: Date.now() - 1, // already expired
    });
    expect(verifyHandoffToken(token)).toEqual({ ok: false, reason: "expired" });
  });

  it("throws HandoffSecretMissingError when signing without the env var", () => {
    delete process.env.EXPORT_HANDOFF_SECRET;
    expect(() => signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 })).toThrow(
      HandoffSecretMissingError,
    );
  });

  it("throws when secret is set but too short (< 32 chars)", () => {
    process.env.EXPORT_HANDOFF_SECRET = "short";
    expect(() => signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 })).toThrow(
      HandoffSecretMissingError,
    );
  });

  it("verify returns bad_signature when no secret configured (does not leak missing-config)", () => {
    const token = signHandoffToken({ runId: "r", exportId: "e", expiresAt: Date.now() + 60_000 });
    delete process.env.EXPORT_HANDOFF_SECRET;
    expect(verifyHandoffToken(token)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a token whose payload is valid base64url but not valid JSON", async () => {
    // Sign a real token first so the signature is valid for the raw payload;
    // then replace payload with garbage that's still base64url-decodable.
    const garbageB64 = Buffer.from("not json").toString("base64").replace(/=+$/, "");
    // Compute a sig for *this* garbage payload using the test secret directly.
    const { createHmac } = await import("node:crypto");
    const sig = createHmac("sha256", TEST_SECRET)
      .update(garbageB64)
      .digest()
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(verifyHandoffToken(`${garbageB64}.${sig}`)).toEqual({ ok: false, reason: "malformed" });
  });
});
