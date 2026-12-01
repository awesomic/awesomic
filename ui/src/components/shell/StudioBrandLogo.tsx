import { useState } from "react";
import { cn } from "@/components/ui/cn";
import { DEFAULT_BRAND_LOGO_SRC } from "@/lib/team-branding";
import { useAuthStore } from "@/stores/auth-store";

/**
 * The team logo in the desktop header: the height of the Awesomic mark's row,
 * as wide as its own aspect ratio needs, capped so a long wordmark cannot push
 * the sidebar toggle away; it also shrinks when the Mac traffic lights take part of the row. Team Settings previews the logo with the same class.
 */
export const HEADER_TEAM_LOGO_CLASS = "h-6 min-w-0 max-w-36";

/**
 * The shell's brand mark: the team's uploaded logo when it has one, otherwise
 * the Awesomic wordmark. A logo that fails to load (removed moments ago, or a
 * storage hiccup) falls back to the default instead of a broken image.
 */
export function StudioBrandLogo({
  defaultClassName,
  teamClassName,
  ...rest
}: {
  /** Classes for the Awesomic wordmark (wide). */
  defaultClassName?: string;
  /** Classes for the team logo: a fixed height and a max width; its width follows its aspect ratio. */
  teamClassName?: string;
} & Pick<React.ImgHTMLAttributes<HTMLImageElement>, "className"> &
  Record<`data-${string}`, unknown>) {
  const teamLogoUrl = useAuthStore((s) => s.user?.teamLogoUrl ?? null);
  const teamName = useAuthStore((s) => s.user?.teamName ?? null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (teamLogoUrl && failedUrl !== teamLogoUrl) {
    return (
      <img
        {...rest}
        data-team-logo
        src={teamLogoUrl}
        alt={teamName ?? "Team logo"}
        onError={() => setFailedUrl(teamLogoUrl)}
        className={cn("w-auto object-contain", rest.className, teamClassName)}
      />
    );
  }
  return (
    <img
      {...rest}
      src={DEFAULT_BRAND_LOGO_SRC}
      alt="Awesomic"
      className={cn("w-auto object-contain", rest.className, defaultClassName)}
    />
  );
}
