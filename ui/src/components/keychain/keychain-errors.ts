import type { KeychainScopeType, KeychainWriteError } from "@/api/keychain";
import { hasSharedKeychainNameSuffix, KEYCHAIN_NAME_PATTERN } from "@/lib/keychain-known-prefixes";
import { KEYCHAIN_SEALED_LIMIT } from "./keychain-scopes";

export const KEYCHAIN_NAME_RULE = "Use capital letters, digits and underscores, starting with a letter.";
export const KEYCHAIN_SHARED_SUFFIX_RULE =
  "Shared keys must end in _KEY, _TOKEN, _SECRET, _PASSWORD, _USERNAME, _PAT, _DSN, _URL or _ID.";
export const KEYCHAIN_VALUE_TOO_SHORT = "Keys need at least 12 characters.";
export const KEYCHAIN_PERSONAL_READABLE_REASON = "Personal keys run only in your own chats, which the agent must read.";
export const KEYCHAIN_NO_HOST_READABLE_REASON = "Add the API host above to keep it hidden from the agent.";

export function engineNameMessage(suggestedName: string): string {
  return `This name is used by the agent's engine and would be overridden — use ${suggestedName}`;
}

/** What is wrong with a name at this scope, as the server would say it; null when it is fine. */
export function keychainNameMessage(name: string, scope: KeychainScopeType): string | null {
  if (!KEYCHAIN_NAME_PATTERN.test(name)) return KEYCHAIN_NAME_RULE;
  if (scope !== "user" && !hasSharedKeychainNameSuffix(name)) return KEYCHAIN_SHARED_SUFFIX_RULE;
  return null;
}

/** Plain sentence for a failed save; the engine-name case adds a one-click rename next to it. */
export function keychainErrorMessage(error: KeychainWriteError, scope: KeychainScopeType, name = ""): string {
  switch (error.code) {
    case "invalid_name":
      return keychainNameMessage(name, scope) ?? KEYCHAIN_NAME_RULE;
    case "reserved_name":
      return "That name is reserved by the system — choose another.";
    case "engine_reserved_name":
      return engineNameMessage(error.suggestedName ?? "MY_ plus the name");
    case "value_too_short":
      return KEYCHAIN_VALUE_TOO_SHORT;
    case "value_too_long":
      return "That value is too long — keys can be up to 8 KB.";
    case "sealed_requires_shared_scope":
      return KEYCHAIN_PERSONAL_READABLE_REASON;
    case "invalid_sealed_host":
      return "Enter the API host only, like api.stripe.com";
    case "invalid_sealed_header":
      return "That header can't carry a key";
    case "sealed_limit_reached":
      return `This project already has ${KEYCHAIN_SEALED_LIMIT} keys the agent can't see.`;
    case "forbidden":
      return scope === "team"
        ? "Only team admins can change team keys."
        : "You need edit access to this project to change its keys.";
    case "unknown":
      return "Couldn't save this key. Try again.";
  }
}
