import { useNavigate } from "react-router-dom";
import { ConnectedList } from "@/components/connect/ConnectedList";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";

export function ConnectedSettingsPage() {
  const navigate = useNavigate();
  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <SettingsBackButton />
        <h1 className="font-heading text-2xl font-semibold text-foreground">Connected apps and skills</h1>
        <ConnectedList onBrowse={() => navigate("/explore?type=apps")} />
      </div>
    </main>
  );
}
