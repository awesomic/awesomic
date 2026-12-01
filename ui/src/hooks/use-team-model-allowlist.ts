import { useMemo } from "react";
import {
  effectiveTeamModelAllowlist,
  parseMemberModelAllowlist,
  type TeamModelAllowlist,
} from "@/lib/team-model-allowlist";
import { useAuthStore } from "@/stores/auth-store";

/**
 * The team model allowlist the model pickers filter by.
 *
 * One hook rather than the same auth read in each picker, so the three call
 * sites cannot drift apart on what "no allowlist" means. Memoised because
 * `effectiveTeamModelAllowlist` builds a new array: returning it straight from
 * a zustand selector would hand React a fresh reference every render
 * (AGENTS.md § Conditional gotchas).
 *
 * Filtering only. The server refuses a forbidden model at turn admission — see
 * `lib/team-model-allowlist.ts` for why this side deliberately fails open.
 */
export function useTeamModelAllowlist(): TeamModelAllowlist {
  const raw = useAuthStore((s) => s.user?.teamAllowedAgentModels);
  return useMemo(() => effectiveTeamModelAllowlist(raw), [raw]);
}

/**
 * This member's allowlist as the server sent it — the team's narrowed by their
 * own — with no catalog fallback.
 *
 * `useTeamModelAllowlist` collapses an allowlist naming only retired or unknown
 * ids to `null`, so a picker keeps showing models instead of emptying itself on
 * stale policy. That fallback is right for filtering and wrong for deciding
 * whether a provider can run a turn: the worker keeps that nonempty allowlist
 * and refuses every current model, so reading the effective list would report a
 * connected account as ready while every turn fails. The same holds for an
 * EMPTY list — a member whose own list no longer overlaps the team's — which
 * this hook keeps as "nothing allowed" (`parseMemberModelAllowlist`).
 *
 * Availability decisions read this; pickers keep reading the effective one.
 */
export function useRawTeamModelAllowlist(): TeamModelAllowlist {
  const raw = useAuthStore((s) => s.user?.teamAllowedAgentModels);
  return useMemo(() => parseMemberModelAllowlist(raw), [raw]);
}
