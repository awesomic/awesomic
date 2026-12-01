// Not in the open-source edition. Private source: same path.
/** Impersonation is an Awesomic staff tool; the open-source edition has no server route for it. */
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export async function impersonateUser(_userId: string): Promise<any> {
  throw new Error("Impersonation is not in the open-source edition");
}

// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type ImpersonateUserResponse = any;
