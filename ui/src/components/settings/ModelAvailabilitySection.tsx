import { SlidersHorizontal } from "lucide-react";
import { type ReactElement, useId, useState } from "react";
import { toast } from "sonner";
// Relative imports on purpose: other test files register `@/` alias mocks for
// these modules and bun module mocks persist across files (AGENTS.md § Conditional gotchas).
import { updateMeApi } from "../../api/auth";
import { PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT } from "../../api/provider-subscriptions";
import { hasEnabledAgentModel, togglesWithModel, togglesWithProvider } from "../../lib/agent-model-toggles";
import {
  AGENT_MODEL_OPTIONS,
  AGENT_PROVIDERS,
  type AgentModelId,
  type AgentModelOption,
  getAgentModelOption,
  visiblePriceNote,
} from "../../lib/agent-models";
import { useAuthStore } from "../../stores/auth-store";
import {
  type AgentProvider,
  type ModelAvailabilitySnapshot,
  modelAvailabilitySnapshot,
  useUserPreferencesStore,
} from "../../stores/user-preferences-store";
import { ClaudeCodeIcon, CodexIcon, OpenCodeIcon } from "../icons";
import { Badge } from "../ui";
import { cn } from "../ui/cn";
import { GuardedSwitch } from "./GuardedSwitch";
import { ModelHintTags } from "./ModelHintTags";
import { SettingsSectionHeading } from "./SettingsSectionHeading";

const LAST_MODEL_TOOLTIP = "At least one model must stay enabled";

export function ModelAvailabilitySection(): ReactElement {
  const headingId = useId();
  const setUser = useAuthStore((s) => s.setUser);
  const modelToggles = useUserPreferencesStore((s) => s.modelToggles);
  const favoriteAgentModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const setAgentProviderEnabled = useUserPreferencesStore((s) => s.setAgentProviderEnabled);
  const setAgentModelEnabled = useUserPreferencesStore((s) => s.setAgentModelEnabled);
  const restoreModelAvailability = useUserPreferencesStore((s) => s.restoreModelAvailability);
  const [saving, setSaving] = useState(false);

  // Disabling the current default reassigns it in the store; tell the user
  // instead of letting the Main agent card change off their focal point.
  const notifyDefaultChange = (favoriteBefore: AgentModelId) => {
    const favoriteAfter = useUserPreferencesStore.getState().favoriteAgentModel;
    if (favoriteAfter !== favoriteBefore) {
      toast(`Your default model changed to ${getAgentModelOption(favoriteAfter).label}`);
    }
  };

  const persistToggles = async (previous: ModelAvailabilitySnapshot) => {
    const next = useUserPreferencesStore.getState().modelToggles;
    if (next === previous.modelToggles) return;
    setSaving(true);
    try {
      const { user: updated } = await updateMeApi({ agentModelToggles: next });
      setUser(updated);
      window.dispatchEvent(new CustomEvent(PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT));
    } catch {
      restoreModelAvailability(previous);
      toast.error("Couldn't update available models");
    } finally {
      setSaving(false);
    }
  };

  const handleProviderToggle = (provider: AgentProvider, enabled: boolean) => {
    const previous = modelAvailabilitySnapshot(useUserPreferencesStore.getState());
    const favoriteBefore = useUserPreferencesStore.getState().favoriteAgentModel;
    setAgentProviderEnabled(provider, enabled);
    if (!enabled) notifyDefaultChange(favoriteBefore);
    void persistToggles(previous);
  };

  const handleModelToggle = (model: AgentModelId, enabled: boolean) => {
    const previous = modelAvailabilitySnapshot(useUserPreferencesStore.getState());
    const favoriteBefore = useUserPreferencesStore.getState().favoriteAgentModel;
    setAgentModelEnabled(model, enabled);
    if (!enabled) notifyDefaultChange(favoriteBefore);
    void persistToggles(previous);
  };

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <SettingsSectionHeading
        icon={SlidersHorizontal}
        title="Available models"
        titleId={headingId}
        description="Choose which providers and models appear in the model picker. This only affects you."
      />
      <div className="space-y-2">
        {AGENT_PROVIDERS.map((section) => {
          const providerEnabled = modelToggles.providers[section.id] !== false;
          const providerGuarded =
            providerEnabled && !hasEnabledAgentModel(togglesWithProvider(modelToggles, section.id, false));
          return (
            <div key={section.id} className="rounded-md border border-border bg-background p-3">
              <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-2">
                <div className="flex items-center gap-2">
                  {section.id === "codex" ? (
                    <CodexIcon className="size-4 shrink-0 rounded-sm" />
                  ) : section.id === "opencode" ? (
                    <OpenCodeIcon className="size-4 shrink-0 rounded-sm" />
                  ) : (
                    <ClaudeCodeIcon className="size-4 shrink-0 rounded-sm" />
                  )}
                  <span className="text-sm font-medium text-foreground">{section.label}</span>
                </div>
                <GuardedSwitch
                  ariaLabel={`Enable ${section.label} models`}
                  checked={providerEnabled}
                  guarded={providerGuarded}
                  tooltip={LAST_MODEL_TOOLTIP}
                  disabled={saving}
                  onCheckedChange={(next) => handleProviderToggle(section.id, next)}
                />
              </div>
              <div className="-mb-2.5 divide-y divide-border/40">
                {AGENT_MODEL_OPTIONS.filter((option) => option.provider === section.id).map(
                  (option: AgentModelOption) => {
                    const modelEnabled = modelToggles.models[option.id] !== false;
                    const modelGuarded =
                      providerEnabled &&
                      modelEnabled &&
                      !hasEnabledAgentModel(togglesWithModel(modelToggles, option.id, false));
                    return (
                      <div
                        key={option.id}
                        className={cn(
                          "flex items-center justify-between gap-4 py-2.5",
                          !providerEnabled && "opacity-50",
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm text-foreground">{option.label}</span>
                            {option.id === favoriteAgentModel && (
                              <Badge variant="outline" size="sm">
                                Default
                              </Badge>
                            )}
                            <ModelHintTags hint={option.hint} costNote={visiblePriceNote(option)} />
                          </div>
                          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                            Best for {option.hint.bestFor}
                          </p>
                        </div>
                        <GuardedSwitch
                          ariaLabel={`Enable ${option.label}`}
                          checked={modelEnabled}
                          guarded={modelGuarded}
                          tooltip={LAST_MODEL_TOOLTIP}
                          disabled={!providerEnabled || saving}
                          onCheckedChange={(next) => handleModelToggle(option.id, next)}
                        />
                      </div>
                    );
                  },
                )}
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Disabled models are hidden from the model picker. At least one model must stay enabled.
      </p>
    </section>
  );
}
