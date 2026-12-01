import { useState } from "react";
import { ArrowLeftIcon } from "@/components/icons";
import { AccountSettingsPanel } from "@/components/settings/AccountSettingsPanel";
import {
  ACCOUNT_SETTINGS_ROOT_DESCRIPTION,
  ACCOUNT_SETTINGS_ROOT_TITLE,
  type AccountSettingsNavigation,
} from "@/components/settings/account-settings-step";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { TalentProfileCard } from "@/components/settings/talent/TalentProfileCard";
import { Button } from "@/components/ui";

export function AccountSettingsPage() {
  const [navigation, setNavigation] = useState<AccountSettingsNavigation>({
    title: ACCOUNT_SETTINGS_ROOT_TITLE,
    description: ACCOUNT_SETTINGS_ROOT_DESCRIPTION,
  });

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-3xl">
        {/* A Memory or deletion step replaces the page contents, so its own back control replaces
            the one that leaves settings entirely. */}
        {navigation.onBack ? (
          <Button
            variant="ghost"
            size="sm"
            className="mb-5 -ml-2 gap-2"
            disabled={navigation.backDisabled}
            onClick={navigation.onBack}
          >
            <ArrowLeftIcon />
            Back to {navigation.backTo ?? ACCOUNT_SETTINGS_ROOT_TITLE}
          </Button>
        ) : (
          <SettingsBackButton />
        )}

        <header className="mb-8">
          <h1 className="font-heading text-2xl font-semibold text-foreground">{navigation.title}</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{navigation.description}</p>
        </header>

        <AccountSettingsPanel onNavigationChange={setNavigation} />
        {/* A step replaces the page, so the talent card belongs to the root view only. */}
        {navigation.onBack ? null : <TalentProfileCard />}
      </div>
    </main>
  );
}
