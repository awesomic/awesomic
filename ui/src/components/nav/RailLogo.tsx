import { useState } from "react";
import { useAuthStore } from "../../stores/auth-store";

/**
 * The top of the rail: the Awesomic symbol, or the team's own logo when it has one. It is not a link. A
 * click on it, like a click on any empty part of the rail, unfolds a folded panel.
 */
export function RailLogo() {
  const teamLogoUrl = useAuthStore((s) => s.user?.teamLogoUrl ?? null);
  const teamName = useAuthStore((s) => s.user?.teamName ?? null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const team = teamLogoUrl && failedUrl !== teamLogoUrl ? teamLogoUrl : null;
  return (
    <span className="app-region-no-drag flex size-8 shrink-0 items-center justify-center">
      {team ? (
        <img
          src={team}
          alt={teamName ?? "Team logo"}
          onError={() => setFailedUrl(team)}
          className="size-7 object-contain"
        />
      ) : (
        <img src="/awesomic-symbol.svg" alt="Awesomic" className="h-6 w-auto dark:invert" />
      )}
    </span>
  );
}
