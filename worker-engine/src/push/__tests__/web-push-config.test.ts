import { describe, expect, test } from "bun:test";
import { loadWebPushConfigFromEnv } from "../web-push-config.ts";

const PUBLIC_KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const PRIVATE_KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"; // gitleaks:allow — published RFC 8291 test vector
const OTHER_PUBLIC_KEY = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx" + "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

describe("Web Push config", () => {
  test("defaults disabled with a strict default hourly cap", () => {
    expect(loadWebPushConfigFromEnv({})).toMatchObject({
      enabled: false,
      publicKey: null,
      privateKey: null,
      maxPerUserPerHour: 10,
    });
    expect(loadWebPushConfigFromEnv({ PUSH_NOTIFICATIONS_ENABLED: "TRUE" })).toMatchObject({ enabled: false });
  });

  test("admits only a canonical matching P-256 VAPID pair", () => {
    const config = loadWebPushConfigFromEnv({
      PUSH_NOTIFICATIONS_ENABLED: "true",
      VAPID_PUBLIC_KEY: PUBLIC_KEY,
      VAPID_PRIVATE_KEY: PRIVATE_KEY,
      PUSH_MAX_PER_USER_PER_HOUR: "25",
    });
    expect(config.enabled).toBe(true);
    expect(config.publicKey).toBe(PUBLIC_KEY);
    expect(config.maxPerUserPerHour).toBe(25);
    expect(config.privateKey?.value()).toBe(PRIVATE_KEY);

    expect(() =>
      loadWebPushConfigFromEnv({
        PUSH_NOTIFICATIONS_ENABLED: "true",
        VAPID_PUBLIC_KEY: OTHER_PUBLIC_KEY,
        VAPID_PRIVATE_KEY: PRIVATE_KEY,
      }),
    ).toThrow("VAPID key pair does not match");
  });

  test("fails closed on missing, malformed, non-canonical, and out-of-range enabled config", () => {
    expect(() => loadWebPushConfigFromEnv({ PUSH_NOTIFICATIONS_ENABLED: "true" })).toThrow(/VAPID_PUBLIC_KEY/);
    for (const [publicKey, privateKey] of [
      [PUBLIC_KEY, undefined],
      [`${PUBLIC_KEY}=`, PRIVATE_KEY],
      [Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 4)]).toString("base64url"), PRIVATE_KEY],
      [PUBLIC_KEY, `${PRIVATE_KEY}=`],
      [PUBLIC_KEY, Buffer.alloc(32).toString("base64url")],
    ] as const) {
      expect(() =>
        loadWebPushConfigFromEnv({
          PUSH_NOTIFICATIONS_ENABLED: "true",
          VAPID_PUBLIC_KEY: publicKey,
          VAPID_PRIVATE_KEY: privateKey,
        }),
      ).toThrow();
    }
    for (const value of ["0", "-1", "10/hour", "101", "1.5", ""]) {
      expect(() =>
        loadWebPushConfigFromEnv({
          PUSH_NOTIFICATIONS_ENABLED: "true",
          VAPID_PUBLIC_KEY: PUBLIC_KEY,
          VAPID_PRIVATE_KEY: PRIVATE_KEY,
          PUSH_MAX_PER_USER_PER_HOUR: value,
        }),
      ).toThrow("PUSH_MAX_PER_USER_PER_HOUR");
    }
  });

  test("redacts the private key directly and through parent serialization", () => {
    const config = loadWebPushConfigFromEnv({
      PUSH_NOTIFICATIONS_ENABLED: "true",
      VAPID_PUBLIC_KEY: PUBLIC_KEY,
      VAPID_PRIVATE_KEY: PRIVATE_KEY,
    });
    expect(JSON.stringify(config.privateKey)).toBe('"[redacted]"');
    const serialized = JSON.stringify({ config });
    expect(serialized).toContain("[redacted]");
    expect(serialized).not.toContain(PRIVATE_KEY);
  });
});
