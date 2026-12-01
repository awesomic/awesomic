import { BrowserLoginsSection } from "@/components/keychain/BrowserLoginsSection";
import { KeychainSection } from "@/components/keychain/KeychainSection";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { Separator } from "@/components/ui";

/** `/settings/keychain`: your personal keys and the team's keys (Just me | Team). */
export function KeychainSettingsPage() {
  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-3xl">
        <SettingsBackButton />
        <header className="mb-8">
          <h1 className="font-heading text-2xl font-semibold text-foreground">Keychain</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            Keys and logins the agent can use. Project keys live in each project's settings.
          </p>
        </header>
        <KeychainSection />
        <Separator className="my-10" />
        <BrowserLoginsSection />
      </div>
    </main>
  );
}
