import { useMemo } from "react";
import { effectiveTeamMediaAllowlist, type MediaModelKind, type TeamMediaAllowlist } from "@/lib/team-media-allowlist";
import { useAuthStore } from "@/stores/auth-store";

/**
 * The team image/video allowlist the media pickers filter by.
 *
 * The sibling of `useTeamModelAllowlist` for the two media categories. One hook
 * rather than the same auth read in each picker, so the call sites cannot drift
 * apart on what "no allowlist" means. Memoised because
 * `effectiveTeamMediaAllowlist` builds a new array: returning it straight from a
 * zustand selector would hand React a fresh reference every render
 * (AGENTS.md § Conditional gotchas).
 *
 * Filtering only. The server refuses a forbidden model before the provider
 * submit — see `lib/team-media-allowlist.ts` for why this side fails open.
 */
export function useTeamMediaAllowlist(kind: MediaModelKind): TeamMediaAllowlist {
  const raw = useAuthStore((s) => (kind === "image" ? s.user?.teamAllowedImageModels : s.user?.teamAllowedVideoModels));
  return useMemo(() => effectiveTeamMediaAllowlist(raw, kind), [raw, kind]);
}
