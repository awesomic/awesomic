import { afterEach, describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/errors.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import {
  APP_SETTINGS_CACHE_MS,
  bindAppSettings,
  getAppSetting,
  invalidateAppSettings,
  parseAppSettingsPatch,
  readAppSettings,
} from "../app-settings.ts";

const at = new Date("2026-11-30T12:00:00Z");

function countingPool(rows: unknown[]) {
  const pool = {
    reads: 0,
    async query() {
      pool.reads += 1;
      return { rows };
    },
  };
  return pool;
}

afterEach(() => bindAppSettings(null));

describe("app settings", () => {
  test("reads stored values; a missing, unknown or invalid row falls back to the registry default", async () => {
    const snapshot = await readAppSettings(
      countingPool([
        { key: "email.marketing_from", value: "hi@news.example.com", updated_by: null, updated_at: at },
        { key: "email.transactional_from", value: "not-an-email", updated_by: null, updated_at: at },
        { key: "retired.key", value: true, updated_by: null, updated_at: at },
      ]) as never,
    );
    expect(snapshot.values).toEqual({
      "email.transactional_from": instanceDefaults.emailSenders.transactionalFrom,
      "email.transactional_reply_to": instanceDefaults.emailSenders.transactionalReplyTo,
      "email.account_from": "",
      "email.account_reply_to": "",
      "email.marketing_from": "hi@news.example.com",
      "email.marketing_reply_to": instanceDefaults.emailSenders.marketingReplyTo,
    });
  });

  test("unbound, a setting reads its default", async () => {
    expect(await getAppSetting("email.marketing_reply_to")).toBe(instanceDefaults.emailSenders.marketingReplyTo);
  });

  test("a bound reader reuses the last read for the cache window, then reads again", async () => {
    const pool = countingPool([
      { key: "email.marketing_from", value: "b@news.example.com", updated_by: null, updated_at: at },
    ]);
    bindAppSettings(pool as never);
    expect(await getAppSetting("email.marketing_from", 1_000)).toBe("b@news.example.com");
    await getAppSetting("email.transactional_from", 1_000 + APP_SETTINGS_CACHE_MS - 1);
    expect(pool.reads).toBe(1);
    await getAppSetting("email.marketing_from", 1_000 + APP_SETTINGS_CACHE_MS);
    expect(pool.reads).toBe(2);
  });

  test("a patch keeps known keys, trimmed and validated", () => {
    expect(parseAppSettingsPatch({ "email.marketing_from": " b@news.example.com " })).toEqual({
      "email.marketing_from": "b@news.example.com",
    });
  });

  test("an account address may be saved empty, but not invalid", () => {
    expect(parseAppSettingsPatch({ "email.account_from": "  ", "email.account_reply_to": "help@example.com" })).toEqual(
      {
        "email.account_from": "",
        "email.account_reply_to": "help@example.com",
      },
    );
    expect(() => parseAppSettingsPatch({ "email.account_from": "nope" })).toThrow(ValidationError);
    expect(() => parseAppSettingsPatch({ "email.transactional_from": "" })).toThrow(ValidationError);
  });

  test("a patch with an unknown key, a bad email or nothing in it is refused, naming each field", () => {
    const fields = (body: unknown) => {
      try {
        parseAppSettingsPatch(body);
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        return (err as ValidationError).fields;
      }
      throw new Error("expected a validation error");
    };
    expect(fields({ "email.marketing_from": "nope", "feature.unknown": true })).toEqual({
      "email.marketing_from": "must be a valid email",
      "feature.unknown": "is not a known setting",
    });
    expect(fields({})).toEqual({});
    expect(fields([])).toEqual({});
  });
});

describe("app settings cache and saves", () => {
  test("a read that started before a save never caches its older values", async () => {
    let release: (rows: unknown[]) => void = () => {};
    let reads = 0;
    bindAppSettings({
      query: () => {
        reads += 1;
        return reads === 1
          ? new Promise((resolve) => {
              release = (rows) => resolve({ rows });
            })
          : Promise.resolve({ rows: [] });
      },
    } as never);
    const stale = getAppSetting("email.marketing_from", 1_000);
    invalidateAppSettings();
    release([{ key: "email.marketing_from", value: "old@news.example.com", updated_by: null, updated_at: at }]);
    expect(await stale).toBe("old@news.example.com");
    await getAppSetting("email.marketing_from", 1_001);
    expect(reads).toBe(2);
  });
});
