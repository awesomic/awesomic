// Not in the open-source edition. Private source: same path.
// Sealed keychain policy lives on the Vercel project VM firewall, which this edition never runs.
// The rule guard and the error keep the private shapes so the sealed-policy push stays typed.

/** The only text a sealed-policy failure ever carries. */
export const SEALED_POLICY_UNAVAILABLE = "sealed policy unavailable";

export class SealedPolicyUnavailableError extends Error {
  constructor(
    /** True when the VM may still sign requests with a removed or rotated key: the turn must not run. */
    readonly staleRulesMayRemain: boolean,
  ) {
    super(SEALED_POLICY_UNAVAILABLE);
    this.name = "SealedPolicyUnavailableError";
  }
}

/** Makes a sealed rule list throw if it is ever serialized (same as the private module). */
export function sealedRulesNeverSerialized<T extends readonly { host: string }[]>(rules: T): T {
  Object.defineProperty(rules, "toJSON", {
    value: () => {
      throw new Error("sealed keychain rules must never be serialized");
    },
    enumerable: false,
  });
  return rules;
}
