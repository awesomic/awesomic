import { Suspense } from "react";
import { Navigate, Outlet } from "react-router-dom";
import { useTalentLinked } from "@/components/settings/talent/use-talent-settings";
import { useBillingVisible } from "@/lib/internal-admission";
import { HOME_PATH } from "@/lib/new-task-draft";
import { isNativeShell } from "@/lib/runtime-platform";
import { buildSettingsNav } from "@/lib/settings-nav";
import { useAuthStore } from "@/stores/auth-store";

function SectionFallback() {
  return (
    <div className="flex h-full items-center justify-center" role="status" aria-label="Loading">
      <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
    </div>
  );
}

/**
 * The open settings section, inside the studio shell: its sections are items of the panel beside the icon
 * rail, or of the Menu sheet on a phone. Positioned and clipped: a section's visually hidden inputs are
 * absolutely positioned, and without a containing block here they stretch the document, so focusing one
 * scrolls the whole page off screen.
 */
export function SettingsLayout() {
  return (
    <div className="relative h-app-screen min-h-0 min-w-0 flex-1 overflow-hidden bg-background text-foreground">
      {/* The sections size their own scroll area with `h-app-screen` (the window height). Inside the shell the pane
          is shorter than the window, and shorter again in a split, so each section takes the pane's height instead.
          On a phone the floating bottom bar takes the foot of the pane. */}
      <div className="absolute inset-0 phone:bottom-[calc(4.5rem+var(--app-inset-bottom))] [&_.h-app-screen]:h-full">
        <Suspense fallback={<SectionFallback />}>
          <Outlet />
        </Suspense>
      </div>
    </div>
  );
}

/** `/settings` itself opens the first section. */
export function SettingsIndexPage() {
  const user = useAuthStore((s) => s.user);
  const talentLinked = useTalentLinked();
  const billingVisible = useBillingVisible();
  const first = buildSettingsNav({ user, nativeShell: isNativeShell(), talentLinked, billingVisible })[0]?.items[0];
  return <Navigate to={first?.path ?? HOME_PATH} replace />;
}
