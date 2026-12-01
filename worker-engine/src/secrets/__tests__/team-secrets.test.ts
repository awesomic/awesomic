import { afterEach, describe, expect, test } from "bun:test";
import {
  _resetTeamSecretKeyCacheForTests,
  decryptTeamSecret,
  encryptTeamSecret,
  isTeamSecretCryptoConfigured,
  lastFourOfTeamSecret,
} from "../team-secrets.ts";

describe("team secret crypto", () => {
  afterEach(() => {
    delete process.env.SOMIC_SECRET_ENC_KEY;
    _resetTeamSecretKeyCacheForTests();
  });

  test("round-trips encrypted team secrets without exposing plaintext", () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    _resetTeamSecretKeyCacheForTests();

    const ciphertext = encryptTeamSecret("sk-live-secret");
    expect(ciphertext).toStartWith("v1:");
    expect(ciphertext).not.toContain("sk-live-secret");
    expect(decryptTeamSecret(ciphertext)).toBe("sk-live-secret");
    expect(lastFourOfTeamSecret("sk-live-secret")).toBe("cret");
  });

  test("reports missing encryption key as not configured", () => {
    expect(isTeamSecretCryptoConfigured()).toBe(false);
  });
});
