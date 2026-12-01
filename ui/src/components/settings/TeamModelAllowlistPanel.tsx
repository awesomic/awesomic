import { useState } from "react";
import { getMeApi } from "@/api/auth";
import { type TeamSettings, updateTeamSettings } from "@/api/teams";
import { AGENT_MODEL_OPTIONS, AGENT_PROVIDERS, type AgentModelOption, visiblePriceNote } from "@/lib/agent-models";
import {
  allowedCatalogModelIds,
  allowlistAfterToggle,
  parseTeamModelAllowlist,
  retiredAllowedModelIds,
} from "@/lib/team-model-allowlist";
import { useAuthStore } from "@/stores/auth-store";
import { GuardedSwitch } from "./GuardedSwitch";
import { TeamMediaAllowlistSection } from "./TeamMediaAllowlistSection";

const LAST_MODEL_TOOLTIP = "At least one model has to stay allowed";
export const ALLOWLIST_REFRESH_FAILED =
  "Saved, but this page could not reload your model list, so Your subscriptions and the model pickers may still show the old one. Reload the page to see the change.";

interface TeamModelAllowlistPanelProps {
  settings: TeamSettings | null;
  onSettingsChange(settings: TeamSettings): void;
}

export function TeamModelAllowlistPanel({ settings, onSettingsChange }: TeamModelAllowlistPanelProps) {
  const setUser = useAuthStore((s) => s.setUser);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const allowlist = parseTeamModelAllowlist(settings?.allowedAgentModels);
  const imageAllowlist = settings?.allowedImageModels ?? null;
  const videoAllowlist = settings?.allowedVideoModels ?? null;
  const restricted = allowlist !== null;
  const allowedCatalogIds = allowedCatalogModelIds(allowlist);
  const retiredCount = retiredAllowedModelIds(allowlist).length;
  // The last allowed model cannot be turned off: an empty allowlist is not
  // storable (the column's CHECK refuses it) and it would read back as "no
  // restriction", so the switch that looked like "forbid everything" would
  // silently allow everything instead. Counted PER CATEGORY — the media
  // sections compute their own; see `TeamMediaAllowlistSection`.
  const atMinimum = restricted && allowedCatalogIds.length <= 1;

  /**
   * One save for all three categories. Each PATCH carries only the field that
   * changed: the server treats an absent field as "leave this policy alone", so
   * sending all three would let a stale copy of one overwrite a concurrent edit
   * to another.
   */
  async function save(patch: Parameters<typeof updateTeamSettings>[0]) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await updateTeamSettings(patch);
      onSettingsChange(res.team);
      // Refresh the auth store now rather than at the next /auth/me, so the
      // pickers and Your subscriptions narrow immediately. Not from `res.team`:
      // the store holds this person's list — the team's narrowed by their own,
      // which only the server computes. The save already succeeded; a failed
      // refresh leaves the old list in the store until the next /auth/me, so
      // say so rather than let the page keep offering what was just blocked.
      await getMeApi()
        .then(({ user }) => setUser(user))
        .catch(() => setError(ALLOWLIST_REFRESH_FAILED));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save model availability");
    } finally {
      setSaving(false);
    }
  }

  function handleToggle(modelId: string, allowed: boolean) {
    const next = allowlistAfterToggle(allowlist, modelId, allowed);
    void save({ allowedAgentModels: next === null ? null : [...next] });
  }

  return (
    <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
      <div className="flex items-start justify-between gap-4 mb-1">
        <h2 className="text-sm font-medium text-foreground phone:text-base">Model Availability</h2>
        {(restricted || imageAllowlist !== null || videoAllowlist !== null) && (
          <button
            onClick={() =>
              // Clears every category: the button says "allow all models", and
              // leaving images or video restricted behind it would be a lie the
              // owner only discovers when a generation is refused.
              save({ allowedAgentModels: null, allowedImageModels: null, allowedVideoModels: null })
            }
            disabled={saving}
            className="inline-flex cursor-pointer items-center rounded-full border border-border px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 phone:relative phone:min-h-9 phone:shrink-0 phone:px-4 phone:text-sm phone:after:absolute phone:after:inset-x-0 phone:after:-inset-y-1 phone:after:content-['']"
          >
            Allow all models
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground mb-3 phone:text-sm">
        Choose which models your team may run. This is a spend control: an expensive model left on is the difference
        between a cheap chat and an expensive one.
      </p>

      {error && <p className="text-destructive text-sm mb-3">{error}</p>}

      <p className="text-xs mb-4 phone:text-sm" data-testid="team-model-allowlist-state">
        {restricted ? (
          <span className="text-foreground">
            {allowedCatalogIds.length} of {AGENT_MODEL_OPTIONS.length} models allowed.
            {retiredCount > 0 &&
              ` ${retiredCount} more you allowed ${retiredCount === 1 ? "is" : "are"} no longer offered and stays saved.`}
          </span>
        ) : (
          <span className="text-muted-foreground">
            <span className="text-foreground">All models allowed.</span> This is the default — no one has restricted
            anything. Turn a model off to limit your team to the rest.
          </span>
        )}
      </p>

      <div className="flex flex-col gap-4">
        {AGENT_PROVIDERS.map(({ id: provider, label }) => {
          const options = AGENT_MODEL_OPTIONS.filter((option) => option.provider === provider);
          if (options.length === 0) return null;
          return (
            <div key={provider}>
              <p className="text-xs font-medium text-muted-foreground mb-2">{label}</p>
              <div className="flex flex-col gap-2 phone:gap-3">
                {options.map((option: AgentModelOption) => {
                  const allowed = allowedCatalogIds.includes(option.id);
                  const lastOneOn = allowed && atMinimum;
                  const priceNote = visiblePriceNote(option);
                  return (
                    <div key={option.id} className="flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-sm text-foreground truncate">{option.label}</p>
                        {priceNote && <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{priceNote}</p>}
                      </div>
                      <GuardedSwitch
                        ariaLabel={`Allow ${option.label}`}
                        checked={allowed}
                        guarded={lastOneOn}
                        tooltip={LAST_MODEL_TOOLTIP}
                        disabled={saving}
                        onCheckedChange={(next: boolean) => handleToggle(option.id, next)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}

        {/* Image and video are separate policies on separate columns, not more
            rows in the text list: a team that restricted its chat models has
            said nothing about what media it may generate. */}
        <div className="border-t border-border pt-4">
          <TeamMediaAllowlistSection
            kind="image"
            title="Image models"
            allowlist={imageAllowlist}
            saving={saving}
            onSave={(next) => void save({ allowedImageModels: next })}
          />
        </div>
        <div>
          <TeamMediaAllowlistSection
            kind="video"
            title="Video models"
            allowlist={videoAllowlist}
            saving={saving}
            onSave={(next) => void save({ allowedVideoModels: next })}
          />
        </div>
      </div>
    </div>
  );
}
