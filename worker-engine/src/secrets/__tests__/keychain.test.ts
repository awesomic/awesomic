import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { decryptKeychainValue, encryptKeychainValue, type KeychainCipherIdentity } from "../keychain.ts";

const IDENTITY: KeychainCipherIdentity = {
  id: "11111111-1111-4111-8111-111111111111",
  scopeType: "project",
  scopeId: "22222222-2222-4222-8222-222222222222",
  name: "STRIPE_KEY",
};
const FAKE_VALUE = "fake-keychain-value-for-tests-only";
let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

describe("keychain value encryption", () => {
  test("round-trips and never stores the plaintext", () => {
    const envelope = encryptKeychainValue(IDENTITY, FAKE_VALUE);
    expect(envelope.startsWith("v1:")).toBe(true);
    expect(envelope).not.toContain(FAKE_VALUE);
    expect(encryptKeychainValue(IDENTITY, FAKE_VALUE)).not.toBe(envelope);
    expect(decryptKeychainValue(IDENTITY, envelope)).toBe(FAKE_VALUE);
  });

  test.each([
    ["id", { id: "33333333-3333-4333-8333-333333333333" }],
    ["scope type", { scopeType: "team" }],
    ["scope id", { scopeId: "44444444-4444-4444-8444-444444444444" }],
    ["name", { name: "OTHER_KEY" }],
  ])("a ciphertext moved to another %s does not decrypt", (_label, change) => {
    const envelope = encryptKeychainValue(IDENTITY, FAKE_VALUE);
    expect(() => decryptKeychainValue({ ...IDENTITY, ...change }, envelope)).toThrow();
  });

  test("a different master key does not decrypt", () => {
    const envelope = encryptKeychainValue(IDENTITY, FAKE_VALUE);
    process.env.SOMIC_SECRET_ENC_KEY = "1".repeat(64);
    expect(() => decryptKeychainValue(IDENTITY, envelope)).toThrow();
  });

  test("malformed envelopes and a missing key are refused", () => {
    expect(() => decryptKeychainValue(IDENTITY, "v2:abc:def")).toThrow("unknown version prefix");
    expect(() => decryptKeychainValue(IDENTITY, "v1:abc")).toThrow("malformed envelope");
    expect(() => encryptKeychainValue(IDENTITY, "")).toThrow("non-empty");
    delete process.env.SOMIC_SECRET_ENC_KEY;
    expect(() => encryptKeychainValue(IDENTITY, FAKE_VALUE)).toThrow("SOMIC_SECRET_ENC_KEY is not configured");
  });
});
