import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  _resetKeyCacheForTests,
  decryptSecret,
  encryptSecret,
  isSecretCryptoConfigured,
  lastFourOf,
} from "../secret-crypto";

const PRIOR_KEY = process.env.FIGMA_PAT_ENC_KEY;

beforeEach(() => {
  // 32 raw bytes encoded as base64 = 44 chars (with `=` padding).
  process.env.FIGMA_PAT_ENC_KEY = Buffer.alloc(32, 1).toString("base64");
  _resetKeyCacheForTests();
});

afterEach(() => {
  if (PRIOR_KEY === undefined) {
    delete process.env.FIGMA_PAT_ENC_KEY;
  } else {
    process.env.FIGMA_PAT_ENC_KEY = PRIOR_KEY;
  }
  _resetKeyCacheForTests();
});

describe("secret-crypto", () => {
  it("round-trips an encrypted secret", () => {
    const plaintext = "figd_abcDEF123-456_789";
    const enc = encryptSecret(plaintext);
    expect(enc.startsWith("v1:")).toBe(true);
    expect(decryptSecret(enc)).toBe(plaintext);
  });

  it("produces a different ciphertext each call (random IV)", () => {
    const a = encryptSecret("same");
    const b = encryptSecret("same");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe(decryptSecret(b));
  });

  it("rejects ciphertext without v1: prefix", () => {
    expect(() => decryptSecret("v0:foo:bar")).toThrow(/unknown version prefix/);
    expect(() => decryptSecret("no-prefix-at-all")).toThrow();
  });

  it("rejects malformed payload", () => {
    expect(() => decryptSecret("v1:only-one-part")).toThrow(/malformed payload/);
  });

  it("rejects tampered ciphertext (GCM auth tag mismatch)", () => {
    const enc = encryptSecret("super-secret");
    const [prefix, ivB64, payloadB64] = enc.split(":");
    if (!prefix || !ivB64 || !payloadB64) throw new Error("split failed");
    const tampered = Buffer.from(payloadB64, "base64");
    const first = tampered[0] ?? 0;
    tampered[0] = first ^ 0xff;
    const bad = `${prefix}:${ivB64}:${tampered.toString("base64")}`;
    expect(() => decryptSecret(bad)).toThrow();
  });

  it("isSecretCryptoConfigured returns false when env is missing", () => {
    delete process.env.FIGMA_PAT_ENC_KEY;
    _resetKeyCacheForTests();
    expect(isSecretCryptoConfigured()).toBe(false);
  });

  it("isSecretCryptoConfigured returns false on bad-length key", () => {
    process.env.FIGMA_PAT_ENC_KEY = "too-short";
    _resetKeyCacheForTests();
    expect(isSecretCryptoConfigured()).toBe(false);
  });

  it("accepts hex-encoded key", () => {
    process.env.FIGMA_PAT_ENC_KEY = Buffer.alloc(32, 9).toString("hex");
    _resetKeyCacheForTests();
    expect(isSecretCryptoConfigured()).toBe(true);
    const enc = encryptSecret("ok");
    expect(decryptSecret(enc)).toBe("ok");
  });

  it("accepts 32-char ASCII key", () => {
    process.env.FIGMA_PAT_ENC_KEY = "01234567890123456789012345678901";
    _resetKeyCacheForTests();
    expect(isSecretCryptoConfigured()).toBe(true);
  });

  it("lastFourOf returns the last four characters", () => {
    expect(lastFourOf("figd_abcdef1234")).toBe("1234");
    expect(lastFourOf("ab")).toBe("ab");
  });

  it("encryptSecret rejects empty input", () => {
    expect(() => encryptSecret("")).toThrow(/non-empty/);
  });
});
