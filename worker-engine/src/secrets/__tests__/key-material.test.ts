import { describe, expect, test } from "bun:test";
import {
  decodeSomicSecretEncryptionKey,
  deriveSomicSecretSubkey,
  deriveSomicSecretSubkeyFromKeyMaterial,
} from "../key-material.ts";

const RAW_KEY = "12345678901234567890123456789012";

describe("SOMIC secret key material", () => {
  test.each([
    RAW_KEY,
    Buffer.from(RAW_KEY, "utf8").toString("hex"),
    Buffer.from(RAW_KEY, "utf8").toString("base64"),
  ])("strictly decodes an existing 32-byte key convention", (encoded) => {
    expect(decodeSomicSecretEncryptionKey(encoded)).toEqual(Buffer.from(RAW_KEY, "utf8"));
  });

  test.each([
    "short",
    ` ${RAW_KEY}`,
    `${RAW_KEY} `,
    Buffer.from(RAW_KEY, "utf8").toString("base64").replace(/=$/, ""),
    `${Buffer.from(RAW_KEY, "utf8").toString("base64")}=`,
    "é".repeat(32),
  ])("rejects malformed or non-32-byte key material", (encoded) => {
    expect(() => decodeSomicSecretEncryptionKey(encoded)).toThrow(
      "SOMIC_SECRET_ENC_KEY must be strict raw, hex, or base64 encoding of exactly 32 bytes",
    );
  });

  test("rejects missing key material distinctly", () => {
    expect(() => decodeSomicSecretEncryptionKey("")).toThrow("SOMIC_SECRET_ENC_KEY is not configured");
  });

  test("derives stable domain-separated HKDF subkeys", () => {
    const receipt = deriveSomicSecretSubkey(RAW_KEY, "somic/chat-context-receipt/v2");
    const deletion = deriveSomicSecretSubkey(RAW_KEY, "somic/chat-context-delete-marker/v3");

    expect(receipt).toHaveLength(32);
    expect(deletion).toHaveLength(32);
    expect(receipt).not.toEqual(deletion);
    expect(deriveSomicSecretSubkey(RAW_KEY, "somic/chat-context-receipt/v2")).toEqual(receipt);
    expect(deriveSomicSecretSubkeyFromKeyMaterial(Buffer.from(RAW_KEY), "somic/chat-context-receipt/v2")).toEqual(
      receipt,
    );
    expect(() => deriveSomicSecretSubkeyFromKeyMaterial(Buffer.alloc(31), "somic/chat-context-receipt/v2")).toThrow(
      "SOMIC secret key material must be exactly 32 bytes",
    );
  });
});
