// Not in the open-source edition. Private source: same path.
//
// Hiring talent is not in this edition: no Talent task is ever on hold, so there is no resume card.

/** Hidden viewer shape: no Talent plan, no top-up link, not a Free member, not the native shell. */
export function useTalentResumeFacts(_withAccount: boolean): {
  pending: boolean;
  viewer: {
    hasTalentPlan: boolean | null;
    topUpUrl: string | null;
    freeMember: boolean;
    isOwner: boolean;
    native: boolean;
  };
  reloadAccount: () => void;
} {
  return {
    pending: false,
    viewer: { hasTalentPlan: null, topUpUrl: null, freeMember: false, isOwner: false, native: false },
    reloadAccount: () => {},
  };
}
