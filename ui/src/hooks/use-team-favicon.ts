import { useEffect } from "react";
import { syncTeamFavicon } from "@/lib/team-branding";
import { useAuthStore } from "@/stores/auth-store";

/**
 * Show the team's logo, drawn into a square, as the browser/app favicon.
 * Mounted once at the app root so every signed-in route (Settings included)
 * carries it; a team change re-runs it, and removing the logo, a logo that
 * fails to load, or signing out keeps or restores the Awesomic icon.
 */
export function useTeamFavicon(): void {
  const teamLogoUrl = useAuthStore((s) => s.user?.teamLogoUrl ?? null);
  useEffect(() => syncTeamFavicon(document, teamLogoUrl), [teamLogoUrl]);
}
