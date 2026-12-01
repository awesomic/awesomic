import { type Dispatch, type SetStateAction, useRef, useState } from "react";
import { toast } from "sonner";
import { deleteTeamLogo, type TeamSettings, uploadTeamLogo } from "@/api/teams";
import { HEADER_TEAM_LOGO_CLASS } from "@/components/shell/StudioBrandLogo";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { DEFAULT_BRAND_LOGO_SRC } from "@/lib/team-branding";
import { useAuthStore } from "@/stores/auth-store";
import {
  ACCEPTED_TEAM_LOGO_TYPES,
  fitTeamLogo,
  MAX_TEAM_LOGO_UPLOAD_BYTES,
  TeamLogoSourceTooLargeError,
  UnsupportedImageError,
} from "@/utils/resize-image";

interface TeamLogoPanelProps {
  settings: TeamSettings | null;
  onSettingsChange: Dispatch<SetStateAction<TeamSettings | null>>;
}

type Status = "idle" | "processing" | "uploading" | "removing";

/** `/api/teams/<id>/logo?v=…` → `<id>`. */
function teamIdFromLogoUrl(url: string | null): string | null {
  return url?.match(/\/teams\/([^/]+)\/logo/)?.[1] ?? null;
}

/**
 * Team branding: one logo that replaces the Awesomic mark and favicon in every
 * member's app. The file is scaled to 256 px on its longest side, keeping its
 * shape, and re-encoded as WebP (PNG on Safari/iOS) in the browser before
 * upload (SVG included — it is rasterized, never uploaded as markup).
 */
export function TeamLogoPanel({ settings, onSettingsChange }: TeamLogoPanelProps) {
  const setUser = useAuthStore((s) => s.setUser);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");

  const logoUrl = settings?.logoUrl ?? null;
  const busy = status !== "idle" || !settings;

  /**
   * The admin's own shell follows at once; other members pick it up on their
   * next session check. A change for a team the admin has since switched away
   * from is not applied to the team they are now in.
   */
  function applyLogo(teamId: string | null, next: string | null) {
    // Read the user fresh: a session check or a team switch may have replaced it during the upload.
    const current = useAuthStore.getState().user;
    if (!current || !teamId || current.teamId !== teamId) return;
    // Updater form: other panels on the page may have saved settings meanwhile.
    onSettingsChange((latest) => (latest ? { ...latest, logoUrl: next } : latest));
    setUser({ ...current, teamLogoUrl: next });
  }

  async function handleFile(file: File) {
    if (busy) return;
    setError("");
    const teamId = useAuthStore.getState().user?.teamId ?? null;
    // Busy from the first moment, so a second pick cannot start a parallel upload.
    setStatus("processing");
    let blob: Blob;
    try {
      blob = await fitTeamLogo(file);
    } catch (err) {
      setStatus("idle");
      setError(
        err instanceof TeamLogoSourceTooLargeError
          ? "This image is over 20 MB. Choose a smaller file."
          : err instanceof UnsupportedImageError
            ? "Unsupported image. Use PNG, JPEG, WebP, or SVG."
            : "Could not read this image.",
      );
      return;
    }
    if (blob.size > MAX_TEAM_LOGO_UPLOAD_BYTES) {
      setStatus("idle");
      setError("This logo is too detailed to upload. Try a simpler or smaller image.");
      return;
    }
    setStatus("uploading");
    try {
      const res = await uploadTeamLogo(blob);
      // The server stores the logo on the session's team at request time, which the URL names.
      applyLogo(teamIdFromLogoUrl(res.logoUrl) ?? teamId, res.logoUrl);
      toast.success("Team logo updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload logo");
    } finally {
      setStatus("idle");
    }
  }

  async function handleRemove() {
    if (busy) return;
    setError("");
    const teamId = useAuthStore.getState().user?.teamId ?? null;
    setStatus("removing");
    try {
      await deleteTeamLogo();
      applyLogo(teamId, null);
      toast.success("Team logo removed");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove logo");
    } finally {
      setStatus("idle");
    }
  }

  return (
    <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
      <h2 className="text-sm font-medium text-foreground mb-1 phone:text-base">Team Logo</h2>
      <p className="text-xs text-muted-foreground mb-3 phone:text-sm">
        Replaces the Awesomic logo and browser icon in the app for everyone on your team.
      </p>
      {error && (
        <p role="alert" className="text-destructive text-sm mb-3">
          {error}
        </p>
      )}
      <div className="flex items-center gap-4">
        {/* Previews the logo the way the app header shows it. */}
        <div className="flex h-14 w-44 shrink-0 items-center rounded-xl border bg-background px-4">
          {logoUrl ? (
            <img src={logoUrl} alt="Team logo" className={cn("w-auto object-contain", HEADER_TEAM_LOGO_CLASS)} />
          ) : (
            <img src={DEFAULT_BRAND_LOGO_SRC} alt="Awesomic (default)" className="h-4 w-auto object-contain" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPTED_TEAM_LOGO_TYPES.join(",")}
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleFile(file);
              event.target.value = "";
            }}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy}
            >
              {status === "processing" || status === "uploading"
                ? "Uploading…"
                : logoUrl
                  ? "Replace logo"
                  : "Upload logo"}
            </Button>
            {logoUrl && (
              <Button type="button" variant="ghost" size="sm" onClick={handleRemove} disabled={busy}>
                {status === "removing" ? "Removing…" : "Remove logo"}
              </Button>
            )}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            PNG, JPEG, WebP, or SVG, up to 20 MB. Square marks and wide wordmarks both work; the browser tab shows it in
            a square.
          </p>
        </div>
      </div>
    </div>
  );
}
