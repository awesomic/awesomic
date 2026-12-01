import { Button } from "@/components/ui";
import { formatBytes } from "./memory-ui";
import type { MemorySettingsState } from "./use-memory-settings";

interface MemorySettingsSectionProps {
  memory: MemorySettingsState;
  onManage: () => void;
}

export function MemorySettingsSection({ memory, onManage }: MemorySettingsSectionProps) {
  const { items, renderedBytes, renderedLimitBytes, refreshSettings, loading, loadError, onReload } = memory;
  const savedLabel = items.length === 1 ? "1 saved item" : `${items.length} saved items`;

  return (
    <section
      className="style-mira mt-5 rounded-lg border border-border bg-background p-3 phone:p-4"
      aria-label="Memory"
    >
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground phone:text-base">Memory</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
            Personal context Awesomic reuses in new chats. You decide what it keeps.
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
            {loadError
              ? "We couldn't load your Memory."
              : loading
                ? "Loading…"
                : `${savedLabel} · ${formatBytes(renderedBytes)} of ${formatBytes(renderedLimitBytes)} · ${
                    refreshSettings?.enabled ? "Daily refresh on" : "Daily refresh paused"
                  }`}
          </p>
        </div>
        <Button type="button" variant="outline" onClick={() => (loadError ? void onReload() : onManage())}>
          {loadError ? "Retry" : "Manage"}
        </Button>
      </div>
    </section>
  );
}
