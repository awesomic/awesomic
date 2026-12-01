import { Check, ChevronDown, ImageIcon, Star, Video } from "lucide-react";
import type { ReactElement } from "react";
import { memo, useEffect, useMemo, useState } from "react";
import {
  AlibabaIcon,
  ByteDanceIcon,
  FluxIcon,
  GoogleDeepMindIcon,
  KlingIcon,
  MiniMaxIcon,
  OpenAIBrandIcon,
} from "@/components/icons";
import { ArrowDown01Icon, Tick02Icon } from "@/components/maia/hugeicons";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import {
  type AgentModelId,
  type AgentReasoningEffort,
  getAgentModelOption,
  getAgentProviderLabel,
  getModel,
  getReasoningLevel,
  type ReasoningLevelDef,
  reasoningControlFor,
  reasoningLevelsFor,
} from "@/lib/agent-models";
import { IMAGE_MODEL_OPTIONS, type ImageModelProvider } from "@/lib/image-models";
import { VIDEO_MODEL_OPTIONS, type VideoModelProvider } from "@/lib/video-models";
// Relative imports on purpose: other test files register `@/` alias mocks for
// the preferences store (without `modelToggles`) and bun module mocks persist
// across files (AGENTS.md § Conditional gotchas).
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { agentModelPickerGroups } from "../../lib/agent-model-toggles";
import {
  isTrialLockedEffort,
  type TrialModelPolicy,
  trialAgentReasoningEffort,
  useTrialModelPolicy,
} from "../../lib/trial-model-policy";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { AgentModelBrandIcon } from "./agent-model-brand-icon";
import { TRIAL_LOCKED_TAG, TrialLockedMenuItem, TrialLockedModelRow } from "./trial-locked-model";

interface AgentModelSelectorProps {
  model: AgentModelId;
  favoriteModel: AgentModelId;
  reasoningEffort: AgentReasoningEffort;
  onModelChange: (model: AgentModelId) => void;
  onFavoriteModelChange: (model: AgentModelId) => void;
  onReasoningEffortChange: (effort: AgentReasoningEffort) => void;
  disabled?: boolean;
  compact?: boolean;
  /** Composer-only: reveals the nested "Default Image Model" submenu, wired to
   *  the global defaultImageModel preference. Omitted on the settings page,
   *  which keeps its own detailed image-model section. */
  showImageModel?: boolean;
  /** Composer-only: reveals the nested "Default Video Model" submenu, wired to
   *  the global defaultVideoModel preference. Omitted on the settings page,
   *  which keeps its own detailed video-model section. */
  showVideoModel?: boolean;
}

// Distinct provider labels in their canonical option order, so the submenu
// groups Google DeepMind / OpenAI / Black Forest Labs the same way the agent
// list groups Codex / Claude.
const IMAGE_PROVIDER_LABELS = IMAGE_MODEL_OPTIONS.reduce<string[]>((labels, option) => {
  if (!labels.includes(option.lab)) labels.push(option.lab);
  return labels;
}, []);

// Same grouping for the video submenu: distinct provider labels in catalog order.
const VIDEO_PROVIDER_LABELS = VIDEO_MODEL_OPTIONS.reduce<string[]>((labels, option) => {
  if (!labels.includes(option.lab)) labels.push(option.lab);
  return labels;
}, []);

/**
 * Why a model's reasoning control is locked, in that model's own words.
 *
 * This was one hardcoded sentence about Kimi K3, written when Kimi was the only
 * model Studio pinned. It is no longer: `cursor/...-high` and `...-max` tokens
 * encode their tier in the model id, so the tier is fixed for them too — at
 * High for some, Max for others. The hardcoded copy would have told a Grok 4.6
 * user that "Kimi K3 always uses Max reasoning", naming the wrong model AND the
 * wrong tier, which is precisely the kind of confident-but-false label #1797
 * exists to remove.
 */
function fixedReasoningExplanation(modelName: string, levelLabel: string): string {
  return `${modelName} always uses ${levelLabel} reasoning in Studio`;
}

// Borderless brand marks for the image-model submenu, sized to match the agent
// rows above — no bordered logo tile, for visual consistency with Codex/Claude.
function ImageBrandIcon({ provider }: { provider: ImageModelProvider }): ReactElement {
  if (provider === "openai") return <OpenAIBrandIcon className="size-3.5 shrink-0" />;
  if (provider === "black-forest-labs") return <FluxIcon className="size-3.5 shrink-0 text-foreground" />;
  if (provider === "bytedance-seed") return <ByteDanceIcon className="size-3.5 shrink-0" />;
  return <GoogleDeepMindIcon className="size-3.5 shrink-0" />;
}

// Brand marks for the video-model submenu, sized to match the agent + image rows.
function VideoBrandIcon({ provider }: { provider: VideoModelProvider }): ReactElement {
  if (provider === "openai") return <OpenAIBrandIcon className="size-3.5 shrink-0" />;
  if (provider === "bytedance") return <ByteDanceIcon className="size-3.5 shrink-0" />;
  if (provider === "kuaishou") return <KlingIcon className="size-3.5 shrink-0" />;
  if (provider === "minimax") return <MiniMaxIcon className="size-3.5 shrink-0" />;
  if (provider === "alibaba") return <AlibabaIcon className="size-3.5 shrink-0" />;
  return <GoogleDeepMindIcon className="size-3.5 shrink-0" />;
}

function ReasoningBars({ activeBars }: { activeBars: 1 | 2 | 3 | 4 }): ReactElement {
  return (
    <span className="flex h-3.5 w-3.5 shrink-0 items-end gap-0.5" aria-hidden="true" data-active-bars={activeBars}>
      {([1, 2, 3, 4] as const).map((bar) => (
        <span
          key={bar}
          data-active={bar <= activeBars ? "true" : "false"}
          className={cn(
            "w-0.5 rounded-full bg-foreground",
            bar === 1 && "h-1",
            bar === 2 && "h-1.5",
            bar === 3 && "h-2.5",
            bar === 4 && "h-3.5",
            bar > activeBars && "opacity-0",
          )}
        />
      ))}
    </span>
  );
}

function ReasoningBarSelector({
  effort,
  levels,
  onChange,
  disabled,
  compact,
  fixed,
  modelName,
  trialPolicy,
}: {
  effort: AgentReasoningEffort;
  /** The tiers the selected model offers; the menu lists these only. */
  levels: readonly ReasoningLevelDef[];
  onChange: (effort: AgentReasoningEffort) => void;
  disabled: boolean;
  compact: boolean;
  fixed: boolean;
  /** Display name of the model whose tier is pinned, for the locked-control copy. */
  modelName: string;
  /** On a free trial High and Extra High are listed as paid-plan rows that open Plans & pricing. */
  trialPolicy: TrialModelPolicy | null;
}): ReactElement {
  // Optimistic local copy so the bars update instantly on click, even if the
  // parent persists the effort asynchronously. Re-syncs whenever the prop moves.
  const [displayEffort, setDisplayEffort] = useState(effort);
  const selectedReasoning = getReasoningLevel(displayEffort);

  useEffect(() => {
    setDisplayEffort(effort);
  }, [effort]);

  const selectEffort = (nextEffort: AgentReasoningEffort) => {
    if (disabled || fixed || nextEffort === displayEffort) return;
    setDisplayEffort(nextEffort);
    onChange(nextEffort);
  };

  const control = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={fixed ? `Reasoning fixed at ${selectedReasoning.label}` : "Select reasoning level"}
      aria-description={fixed ? fixedReasoningExplanation(modelName, selectedReasoning.label) : undefined}
      aria-disabled={disabled || fixed}
      disabled={disabled}
      data-size={compact ? "compact" : undefined}
      className={cn(
        // `cn-reasoning-trigger`: the style marker (maia.css draws it as a Maia field pill).
        "cn-reasoning-trigger flex shrink-0 items-center gap-1.5 rounded-md px-2 text-xs/relaxed font-normal! text-foreground transition-colors active:scale-100",
        compact ? "h-6 gap-1 border border-input bg-input/20 px-1.5 dark:bg-input/30" : "h-9",
        disabled && "cursor-not-allowed opacity-50",
        fixed && !disabled && "cursor-default bg-muted/50 text-muted-foreground hover:bg-muted/50!",
        !disabled && !fixed && "hover:bg-hover",
      )}
    >
      <ReasoningBars activeBars={selectedReasoning.bars} />
      <span className="whitespace-nowrap text-left @max-md/prompt-toolbar:hidden">{selectedReasoning.label}</span>
    </Button>
  );

  if (!fixed) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild disabled={disabled}>
          {control}
        </DropdownMenuTrigger>
        {/* `data-reasoning-menu`: Maia (maia.css) draws this as its select list — flush 36px rows, check on the right.
            `min-w-36 w-auto`: a trial's "Extra High" row also carries the "Paid plans" tag. */}
        <DropdownMenuContent side="top" align="start" data-reasoning-menu="" className="w-auto min-w-36 p-1">
          <DropdownMenuRadioGroup
            value={displayEffort}
            onValueChange={(next) => {
              const level = levels.find((option) => option.effort === next);
              if (level) selectEffort(level.effort);
            }}
          >
            {levels.map((level) =>
              // A trial lists paid tiers greyed and tagged; choosing one opens Plans & pricing.
              isTrialLockedEffort(trialPolicy, level.effort) ? (
                <TrialLockedMenuItem key={level.effort} className="gap-2 text-xs/relaxed">
                  <ReasoningBars activeBars={level.bars} />
                  <span className="min-w-0 flex-1 whitespace-nowrap">{level.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{TRIAL_LOCKED_TAG}</span>
                </TrialLockedMenuItem>
              ) : (
                <DropdownMenuRadioItem key={level.effort} value={level.effort} className="gap-2 text-xs/relaxed">
                  <ReasoningBars activeBars={level.bars} />
                  <span className="min-w-0 flex-1 whitespace-nowrap">{level.label}</span>
                </DropdownMenuRadioItem>
              ),
            )}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>{control}</TooltipTrigger>
      <TooltipContent side="top">{fixedReasoningExplanation(modelName, selectedReasoning.label)}</TooltipContent>
    </Tooltip>
  );
}

export const AgentModelSelector = memo(function AgentModelSelector({
  model,
  favoriteModel,
  reasoningEffort,
  onModelChange,
  onFavoriteModelChange,
  onReasoningEffortChange,
  disabled = false,
  compact = false,
  showImageModel = false,
  showVideoModel = false,
}: AgentModelSelectorProps): ReactElement {
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const selectedModel = getAgentModelOption(model);
  const fixedReasoningEffort = getModel(model).fixedReasoningEffort;
  const defaultImageModel = useUserPreferencesStore((s) => s.defaultImageModel);
  const setDefaultImageModel = useUserPreferencesStore((s) => s.setDefaultImageModel);
  const defaultVideoModel = useUserPreferencesStore((s) => s.defaultVideoModel);
  const setDefaultVideoModel = useUserPreferencesStore((s) => s.setDefaultVideoModel);
  const modelToggles = useUserPreferencesStore((s) => s.modelToggles);
  // Derived in a memo (not in the selector) so the zustand snapshot keeps a
  // stable reference (AGENTS.md § Conditional gotchas).
  const teamModelAllowlist = useTeamModelAllowlist();
  const trialPolicy = useTrialModelPolicy();
  const modelGroups = useMemo(
    () => agentModelPickerGroups(modelToggles, model, teamModelAllowlist, trialPolicy?.models ?? null),
    [modelToggles, model, teamModelAllowlist, trialPolicy],
  );

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <DropdownMenu open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild disabled={disabled}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                className={cn(
                  "justify-start gap-2 px-2.5 font-normal! text-foreground active:scale-100",
                  compact
                    ? "h-6 min-h-6 gap-1.5 rounded-md border border-input! bg-input/20 px-2 dark:bg-input/30"
                    : "h-9 min-h-9",
                )}
                aria-label="Select model"
              >
                {/* Collapsed-only fixed icon slot (= wider Codex mark) so the pill doesn't resize across providers. */}
                <span className="flex shrink-0 items-center justify-center @max-md/prompt-toolbar:w-[18px]">
                  <AgentModelBrandIcon model={selectedModel} />
                </span>
                <span className="text-left @max-md/prompt-toolbar:hidden">{selectedModel.label}</span>
                <ScopedIcon
                  lucide={ChevronDown}
                  hugeicons={ArrowDown01Icon}
                  className="size-3.5 shrink-0 text-muted-foreground @max-md/prompt-toolbar:hidden"
                />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>Select model</TooltipContent>
        </Tooltip>
        {/* `data-model-menu`: Maia (maia.css) gives this menu its 12px inset, 14px text and 12px-rounded rows. */}
        <DropdownMenuContent side="top" align="start" data-model-menu="" className="w-64 p-1">
          {modelGroups.map((group, index) => (
            <div key={group.provider} className={cn(index > 0 && "mt-1 border-t border-border/50 pt-1")}>
              <div data-model-heading="" className="px-2 py-1.5 text-xs text-muted-foreground">
                {getAgentProviderLabel(group.provider)}
              </div>
              {group.rows.map(({ option, hiddenSelected, locked }) => {
                const selected = option.id === model;
                const favorite = option.id === favoriteModel;
                if (locked) {
                  return (
                    <TrialLockedModelRow
                      key={option.id}
                      icon={<AgentModelBrandIcon model={option} />}
                      label={option.label}
                      onOpen={() => setModelMenuOpen(false)}
                    />
                  );
                }
                if (hiddenSelected) {
                  // Grandfathered selection (per-task override or session
                  // model) whose toggle is off: keep it visible and explained
                  // so the open menu always shows what is selected.
                  return (
                    <div
                      key={option.id}
                      data-model-row=""
                      data-checked={selected || undefined}
                      className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed not-phone:pointer-coarse:min-h-10 not-phone:pointer-coarse:text-sm opacity-60"
                    >
                      <AgentModelBrandIcon model={option} />
                      <span className="min-w-0 flex-1 truncate text-foreground">{option.label}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">Hidden in your settings</span>
                      {selected && (
                        <ScopedIcon
                          lucide={Check}
                          hugeicons={Tick02Icon}
                          className="size-3.5 shrink-0 text-foreground"
                        />
                      )}
                    </div>
                  );
                }
                return (
                  <div
                    key={option.id}
                    data-model-row=""
                    data-checked={selected || undefined}
                    // On a touch tablet the row's padding moves into its two buttons, so
                    // choosing the model takes any tap on the row and the star gets a
                    // 40px target of its own.
                    className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed not-phone:pointer-coarse:min-h-10 not-phone:pointer-coarse:gap-0 not-phone:pointer-coarse:p-0 not-phone:pointer-coarse:text-sm hover:bg-accent"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none not-phone:pointer-coarse:min-h-10 not-phone:pointer-coarse:self-stretch not-phone:pointer-coarse:pl-2"
                      onClick={() => {
                        onModelChange(option.id);
                        setModelMenuOpen(false);
                      }}
                    >
                      <AgentModelBrandIcon model={option} />
                      <span className="min-w-0 flex-1 truncate text-foreground">{option.label}</span>
                      {selected && (
                        <ScopedIcon
                          lucide={Check}
                          hugeicons={Tick02Icon}
                          className="size-3.5 shrink-0 text-foreground"
                        />
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={`Favorite ${option.label}`}
                      className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none not-phone:pointer-coarse:flex not-phone:pointer-coarse:size-10 not-phone:pointer-coarse:items-center not-phone:pointer-coarse:justify-center not-phone:pointer-coarse:p-0"
                      onClick={() => {
                        onFavoriteModelChange(option.id);
                        onModelChange(option.id);
                        setModelMenuOpen(false);
                      }}
                    >
                      <Star className={cn("size-3.5", favorite && "fill-current text-foreground")} />
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
          {showImageModel && (
            <div className="mt-1 border-t border-border/50 pt-1">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed text-foreground hover:bg-accent data-[state=open]:bg-accent">
                  <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">Default image model</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56 p-1">
                  {IMAGE_PROVIDER_LABELS.map((lab, index) => (
                    <div key={lab} className={cn(index > 0 && "mt-1 border-t border-border/50 pt-1")}>
                      <div className="px-2 py-1.5 text-xs text-muted-foreground">{lab}</div>
                      {IMAGE_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => {
                        const selected = option.id === defaultImageModel;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed not-phone:pointer-coarse:min-h-10 not-phone:pointer-coarse:text-sm hover:bg-accent focus-visible:outline-none"
                            onClick={() => {
                              setDefaultImageModel(option.id);
                              setModelMenuOpen(false);
                            }}
                          >
                            <ImageBrandIcon provider={option.brand} />
                            <span className="min-w-0 flex-1 truncate text-foreground">{option.name}</span>
                            {selected && (
                              <ScopedIcon
                                lucide={Check}
                                hugeicons={Tick02Icon}
                                className="size-3.5 shrink-0 text-foreground"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </div>
          )}
          {showVideoModel && (
            <div className="mt-1 border-t border-border/50 pt-1">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed text-foreground hover:bg-accent data-[state=open]:bg-accent">
                  <Video className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">Default video model</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56 p-1">
                  {VIDEO_PROVIDER_LABELS.map((lab, index) => (
                    <div key={lab} className={cn(index > 0 && "mt-1 border-t border-border/50 pt-1")}>
                      <div className="px-2 py-1.5 text-xs text-muted-foreground">{lab}</div>
                      {VIDEO_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => {
                        const selected = option.id === defaultVideoModel;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs/relaxed not-phone:pointer-coarse:min-h-10 not-phone:pointer-coarse:text-sm hover:bg-accent focus-visible:outline-none"
                            onClick={() => {
                              setDefaultVideoModel(option.id);
                              setModelMenuOpen(false);
                            }}
                          >
                            <VideoBrandIcon provider={option.brand} />
                            <span className="min-w-0 flex-1 truncate text-foreground">{option.name}</span>
                            {selected && (
                              <ScopedIcon
                                lucide={Check}
                                hugeicons={Tick02Icon}
                                className="size-3.5 shrink-0 text-foreground"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </div>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {/* A model that exposes no Studio reasoning axis gets no control at all.
          `cursor/gemini-3.1-pro` is the live case (the retired `gpt-5.3-codex`
          was the other): `assertRequestedEffortSupported` refuses low, medium,
          high AND xhigh for it, so every choice this rendered was one the turn would be
          rejected for. `supportsReasoning` was declared on every model and read
          by nothing, which is why setting it to `false` changed nothing on
          screen — this is the read that makes the field mean something.

          The decision lives in `reasoningControlFor` rather than here, because
          the mobile drawer and the send path have to answer it identically.
          They used to branch on different fields: the drawer looked only at
          `fixedReasoningEffort` and so kept offering every tier on mobile. */}
      {reasoningControlFor(model) !== "none" ? (
        <ReasoningBarSelector
          effort={trialAgentReasoningEffort(trialPolicy, model, reasoningEffort)}
          levels={reasoningLevelsFor(model)}
          onChange={onReasoningEffortChange}
          disabled={disabled}
          compact={compact}
          fixed={Boolean(fixedReasoningEffort)}
          modelName={getModel(model).name}
          trialPolicy={trialPolicy}
        />
      ) : null}
    </div>
  );
});
