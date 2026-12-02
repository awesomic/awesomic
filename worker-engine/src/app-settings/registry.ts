/**
 * Every admin-editable app setting: its key, default and validator. A key not listed here is refused on write
 * and ignored on read. Add a setting by adding an entry (and a seed row in a migration when it must exist).
 */

import { isValidEmail } from "@/auth/helpers.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

interface SettingDefinition<T> {
  default: T;
  /** Returns the parsed value, or a message naming what is wrong. */
  parse: (value: unknown) => { ok: true; value: T } | { ok: false; error: string };
}

function emailSetting(defaultValue: string): SettingDefinition<string> {
  return {
    default: defaultValue,
    parse: (value) => {
      const email = typeof value === "string" ? value.trim() : "";
      return isValidEmail(email) ? { ok: true, value: email } : { ok: false, error: "must be a valid email" };
    },
  };
}

/** An address that may stay empty: empty means "use the paired fallback", resolved by the reader (`email/sender-settings.ts`). */
function optionalEmailSetting(): SettingDefinition<string> {
  const email = emailSetting("");
  return {
    default: "",
    parse: (value) => (typeof value === "string" && value.trim() === "" ? { ok: true, value: "" } : email.parse(value)),
  };
}

export const APP_SETTINGS = {
  "email.transactional_from": emailSetting(instanceDefaults.emailSenders.transactionalFrom),
  "email.transactional_reply_to": emailSetting(instanceDefaults.emailSenders.transactionalReplyTo),
  "email.account_from": optionalEmailSetting(),
  "email.account_reply_to": optionalEmailSetting(),
  "email.marketing_from": emailSetting(instanceDefaults.emailSenders.marketingFrom),
  "email.marketing_reply_to": emailSetting(instanceDefaults.emailSenders.marketingReplyTo),
} as const satisfies Record<string, SettingDefinition<unknown>>;

export type AppSettingKey = keyof typeof APP_SETTINGS;
export type AppSettingValue<K extends AppSettingKey> = (typeof APP_SETTINGS)[K]["default"];
export type AppSettingValues = { [K in AppSettingKey]: AppSettingValue<K> };

export const APP_SETTING_KEYS = Object.keys(APP_SETTINGS) as AppSettingKey[];

export function isAppSettingKey(key: string): key is AppSettingKey {
  return Object.hasOwn(APP_SETTINGS, key);
}
