import { keychainNameProblem } from "@/shared/keychain-name.ts";

/**
 * Lay a turn's keychain environment UNDERNEATH the runtime's own: every name the
 * runtime sets — platform, broker, git, filesystem confinement — wins, and a
 * name the auth path deleted (a `user_subscription` turn's `ANTHROPIC_API_KEY`)
 * stays deleted, because a name the keychain policy does not admit never enters
 * the underlay at all. Wrap the finished child environment, never a part of it.
 */
export function withKeychainUnderlay(
  keychainEnv: Readonly<Record<string, string>> | undefined,
  runtimeEnv: Record<string, string>,
): Record<string, string> {
  if (!keychainEnv) return runtimeEnv;
  const underlay: Record<string, string> = {};
  for (const [name, value] of Object.entries(keychainEnv)) {
    // The resolver already applied each key's scope rule; the personal rules are the
    // scope-independent ones (format, runtime- and engine-reserved names).
    if (typeof value === "string" && keychainNameProblem(name, "user") === null) underlay[name] = value;
  }
  return { ...underlay, ...runtimeEnv };
}
