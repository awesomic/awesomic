import { ArrowLeft } from "lucide-react";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { Button } from "@/components/ui";
import { useLeavePage } from "@/hooks/use-leave-page";

/** A settings page's own Back. On desktop the hub's side navigation owns leaving, so the page shows none. */
export function SettingsBackButton() {
  const isMobile = useMobileViewport();
  const leave = useLeavePage();
  if (!isMobile) return null;

  return (
    <Button variant="ghost" size="sm" asChild className="mb-5 gap-2">
      <button type="button" onClick={leave}>
        <ArrowLeft className="size-4" />
        Back
      </button>
    </Button>
  );
}
