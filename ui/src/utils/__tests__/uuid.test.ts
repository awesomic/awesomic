import { afterEach, describe, expect, test } from "bun:test";
import { secureUuid, uuid } from "../uuid";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const originalCrypto = globalThis.crypto;

afterEach(() => {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: originalCrypto,
    writable: true,
  });
});

describe("uuid", () => {
  test("generates UUID v4 strings", () => {
    expect(uuid()).toMatch(UUID_V4_RE);
  });

  test("secureUuid falls back to getRandomValues when randomUUID is unavailable", () => {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {
        getRandomValues(bytes: Uint8Array) {
          for (let i = 0; i < bytes.length; i += 1) {
            bytes[i] = i;
          }
          return bytes;
        },
      },
      writable: true,
    });

    expect(secureUuid()).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
  });

  test("secureUuid refuses to use Math.random", () => {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    expect(() => secureUuid()).toThrow("Secure UUID unavailable");
  });
});
