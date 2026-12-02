import { type ReactElement, useEffect } from "react";
import { ProviderSubscriptionsSection } from "@/components/settings/ProviderSubscriptionsSection";
import { ServerKeysSection } from "@/components/settings/ServerKeysSection";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { SignInCredentialsSection } from "@/components/settings/SignInCredentialsSection";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";

/**
 * Settings → Models: everything that powers the AI. A setup-link owner first gets a sign-in
 * email form; a self-hosted Studio shows its server keys (admin only); everyone gets their
 * personal Claude and ChatGPT plans. Awesomic's own cloud runs on Studio keys, so it never
 * shows the server keys.
 */
export function ModelsSettingsPage(): ReactElement {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const selfHosted = useAwesomicConnectionStore((state) => state.connection?.enabled === true);
  const loadConnection = useAwesomicConnectionStore((state) => state.load);

  useEffect(() => {
    if (userId) void loadConnection();
  }, [userId, loadConnection]);

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] text-sm sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-3xl">
        <SettingsBackButton />
        <header className="mb-8">
          <h1 className="font-heading text-2xl font-semibold text-foreground">Models</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">What powers the AI on this Studio.</p>
        </header>
        <div className="flex flex-col gap-8">
          <SignInCredentialsSection />
          {selfHosted ? <ServerKeysSection /> : null}
          <ProviderSubscriptionsSection />
        </div>
      </div>
    </main>
  );
}
