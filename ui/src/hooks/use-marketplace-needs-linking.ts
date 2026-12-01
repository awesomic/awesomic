import { useQuery } from "@tanstack/react-query";
import { fetchNeedsLinking } from "@/api/admin-marketplace-account-link";

export const MARKETPLACE_NEEDS_LINKING_KEY = ["admin", "marketplace", "needs-linking"] as const;

/** The Marketplace clients a Studio account keeps from signing in, newest refusal first, and how many. */
export function useMarketplaceNeedsLinking() {
  return useQuery({
    queryKey: MARKETPLACE_NEEDS_LINKING_KEY,
    queryFn: ({ signal }) => fetchNeedsLinking(signal),
  });
}
