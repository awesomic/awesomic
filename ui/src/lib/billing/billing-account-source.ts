// Not in the open-source edition. Private source: same path.
// `/billing/account` is not in this edition: the read never runs and reports the billing-off error.
// One object for every render, so callers that depend on `reload` never re-run their effects.
const BILLING_OFF = {
  response: null,
  error: "Billing is not available",
  loading: false,
  reload: () => {},
  apply: (_subscription: unknown) => {},
};

export function useOwnerAccount(_enabled: boolean): {
  response: any;
  error: string | null;
  loading: boolean;
  reload: () => void;
  apply: (subscription: unknown) => void;
} {
  return BILLING_OFF;
}
