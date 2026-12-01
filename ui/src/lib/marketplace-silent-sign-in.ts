// Not in the open-source edition. Private source: same path.
//
// Signing in with a Marketplace session is not in this edition: a signed-out visitor sees the
// login page straight away, and sign-in or sign-out has nothing to remember.

export function isShellWithoutMarketplaceSession(_win?: object): boolean {
  return false;
}

export function canTryMarketplaceSilentSignIn(_pathname: string): boolean {
  return false;
}

export async function tryMarketplaceSilentSignIn(_location: unknown): Promise<boolean> {
  return false;
}

export function markMarketplaceSignedOut(): void {}

export function clearMarketplaceSilentSignInAttempt(): void {}

export function clearMarketplaceSignedOut(): void {}
