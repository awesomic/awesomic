import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { decryptBrowserLogin, decryptBrowserProfile, encryptBrowserLogin, encryptBrowserProfile } from "../crypto.ts";

const PROJECT = "44444444-4444-4444-8444-444444444444";
const USER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const LOGIN = {
  id: "55555555-5555-4555-8555-555555555555",
  scopeType: "project",
  scopeId: PROJECT,
  site: "github.com",
};
const PLAIN = Buffer.from('{"cookies":[{"name":"session","value":"fixture-cookie-value"}]}');

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

describe("browser profile and login encryption", () => {
  test("a profile round-trips and never stores the plaintext", () => {
    const sealed = encryptBrowserProfile({ projectId: PROJECT, userId: USER }, PLAIN);
    expect(sealed.includes(Buffer.from("fixture-cookie-value"))).toBe(false);
    expect(decryptBrowserProfile({ projectId: PROJECT, userId: USER }, sealed).equals(PLAIN)).toBe(true);
    // A fresh IV each time.
    expect(encryptBrowserProfile({ projectId: PROJECT, userId: USER }, PLAIN).equals(sealed)).toBe(false);
  });

  test("a profile copied onto another person's row does not decrypt", () => {
    const sealed = encryptBrowserProfile({ projectId: PROJECT, userId: USER }, PLAIN);
    expect(() => decryptBrowserProfile({ projectId: PROJECT, userId: OTHER }, sealed)).toThrow();
  });

  test("a login round-trips and fails on any change to id, scope or site", () => {
    const sealed = encryptBrowserLogin(LOGIN, PLAIN);
    expect(decryptBrowserLogin(LOGIN, sealed).equals(PLAIN)).toBe(true);
    for (const change of [{ id: OTHER }, { scopeType: "user" }, { scopeId: USER }, { site: "gitlab.com" }]) {
      expect(() => decryptBrowserLogin({ ...LOGIN, ...change }, sealed)).toThrow();
    }
  });

  test("the two kinds use separate keys: a login envelope is not a profile envelope", () => {
    const identity = { projectId: PROJECT, userId: USER };
    const sealed = encryptBrowserProfile(identity, PLAIN);
    expect(() => decryptBrowserLogin({ id: PROJECT, scopeType: USER, scopeId: "", site: "" }, sealed)).toThrow();
  });

  test("a truncated, re-versioned or tampered envelope is refused", () => {
    const sealed = encryptBrowserLogin(LOGIN, PLAIN);
    expect(() => decryptBrowserLogin(LOGIN, sealed.subarray(0, 20))).toThrow("malformed");
    const versioned = Buffer.from(sealed);
    versioned[0] = 2;
    expect(() => decryptBrowserLogin(LOGIN, versioned)).toThrow("malformed");
    const tampered = Buffer.from(sealed);
    tampered[20] = (tampered[20] ?? 0) ^ 1;
    expect(() => decryptBrowserLogin(LOGIN, tampered)).toThrow();
  });
});
