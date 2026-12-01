import { useEffect, useState } from "react";
import { type TeamSettings, updateTeamSettings } from "@/api/teams";

interface TeamUsagePolicyPanelProps {
  settings: TeamSettings | null;
  onSettingsChange(settings: TeamSettings): void;
}

function formatCap(value: number | null | undefined): string {
  return value == null ? "" : String(value);
}

export function TeamUsagePolicyPanel({ settings, onSettingsChange }: TeamUsagePolicyPanelProps) {
  const [capInput, setCapInput] = useState(formatCap(settings?.maxUsagePerUserMonthlyUsd));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setCapInput(formatCap(settings?.maxUsagePerUserMonthlyUsd));
  }, [settings?.maxUsagePerUserMonthlyUsd]);

  async function handleSave() {
    if (!settings || saving) return;
    const trimmed = capInput.trim();
    const nextCap = trimmed === "" ? null : Number(trimmed);
    if (nextCap !== null && (!Number.isFinite(nextCap) || nextCap <= 0)) {
      setError("Enter a positive USD amount, or leave it blank.");
      return;
    }

    setSaving(true);
    setError("");
    try {
      const res = await updateTeamSettings({ maxUsagePerUserMonthlyUsd: nextCap });
      onSettingsChange(res.team);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save usage policy");
    } finally {
      setSaving(false);
    }
  }

  const savedValue = settings?.maxUsagePerUserMonthlyUsd ?? null;
  const parsedInput = capInput.trim() === "" ? null : Number(capInput);
  const dirty = parsedInput !== savedValue;

  return (
    <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
      <h2 className="text-sm font-medium text-foreground mb-1 phone:text-base">Monthly User Usage</h2>
      <p className="text-xs text-muted-foreground mb-3 phone:text-sm">
        Cap each member's AI usage per calendar month. Leave blank to use only the team balance.
      </p>
      {error && <p className="text-destructive text-sm mb-3">{error}</p>}
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
            $
          </span>
          <input
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={capInput}
            onChange={(e) => setCapInput(e.target.value)}
            placeholder="No per-user cap"
            className="w-full rounded-lg border border-border bg-muted py-2.5 pl-7 pr-3 text-foreground placeholder:text-muted-foreground/60 focus:border-foreground focus:outline-none"
          />
        </div>
        <button
          onClick={handleSave}
          disabled={!settings || saving || !dirty}
          className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-full bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/80 disabled:opacity-50"
        >
          {saving ? "Saving..." : "Save"}
        </button>
      </div>
    </div>
  );
}
