import { ArrowLeft, ArrowUp, Check, ChevronRight, ImageIcon, Star, Video } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import type { AgentModelId, AgentReasoningEffort, ImageModelId, VideoModelId } from "@/api/agent-session";
import type { Project } from "@/api/projects";
import { MobileComposerSettingsDrawers } from "@/components/prompt/composer-mobile/MobileComposerSettingsDrawers";
import { MobileModelDrawer } from "@/components/prompt/composer-mobile/MobileModelDrawer";
import {
  AgentBrandIcon,
  MOBILE_IMAGE_PROVIDER_LABELS,
  MOBILE_VIDEO_PROVIDER_LABELS,
  MobileImageBrandIcon,
  MobileReasoningBars,
  MobileVideoBrandIcon,
} from "@/components/prompt/composer-mobile/mobile-composer-parts";
import { useCloseOnShellSwitch } from "@/components/prompt/composer-mobile/use-close-on-shell-switch";
import { usePhoneLandscape } from "@/components/prompt/composer-mobile/use-phone-landscape";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { HumanTalentSelector } from "@/components/task-settings/HumanTalentSelector";
import { TRIAL_LOCKED_TAG, TrialLockedMenuItem } from "@/components/task-settings/trial-locked-model";
import {
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { agentModelPickerGroups } from "@/lib/agent-model-toggles";
import { getAgentModelOption, reasoningControlFor, reasoningLevelsFor } from "@/lib/agent-models";
import { IMAGE_MODEL_OPTIONS } from "@/lib/image-models";
import { isTrialLockedEffort, trialAgentReasoningEffort, useTrialModelPolicy } from "@/lib/trial-model-policy";
import { VIDEO_MODEL_OPTIONS } from "@/lib/video-models";
import { ComposerProjectPicker, NEW_PROJECT_SENTINEL } from "../composer-project-picker";
import { ComposerResponsibilityMenu } from "../composer-responsibility-menu";
import { NEW_TASK_SUBMIT_ARIA_LABEL } from "../new-chat-submit-copy";
import type { ComposerTalentMode } from "../use-composer-talent-mode";

const ICON_TRIGGER_CLASS = "size-9 min-h-9 shrink-0 px-0 font-normal";
const ROW_CLASS = "min-h-11 gap-3 py-2";

function MenuRow({
  icon,
  label,
  description,
  selected,
}: {
  icon: ReactNode;
  label: string;
  description?: string | undefined;
  selected: boolean;
}) {
  return (
    <>
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-foreground">{label}</span>
        {description ? <span className="line-clamp-2 text-xs text-muted-foreground">{description}</span> : null}
      </span>
      {selected ? <Check className="size-4 text-foreground" /> : null}
    </>
  );
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface MobileInlineNewChatComposerProps {
  /** Where a closing picker sheet hands focus back. */
  editorRef?: RefObject<PromptComposerEditorHandle | null>;
  editorNode: ReactNode;
  editorAuxNode: ReactNode;
  talentMode: ComposerTalentMode;
  showResponsibilitySwitch: boolean;
  model: AgentModelId;
  modelGroups: ReturnType<typeof agentModelPickerGroups>;
  reasoningEffort: AgentReasoningEffort;
  fixedReasoningEffort: AgentReasoningEffort | undefined;
  favoriteModel: AgentModelId | null;
  defaultImageModel: ImageModelId | null;
  defaultVideoModel: VideoModelId | null;
  projects: readonly Project[];
  selectedProjectId: string | null;
  projectsDisabled: boolean;
  createProjectDisabled: boolean;
  /** A visitor who is not signed in has no project to pick. */
  hideProjectPicker?: boolean;
  /** The send button's accessible name; the button is an icon on the phone row. */
  sendLabel?: string;
  /** Add/import trigger, owned by the parent so its pickers stay mounted with the form. */
  addControl: ReactNode;
  voiceControl: ReactNode;
  voiceBusy: boolean;
  settingsDisabled: boolean;
  canSubmit: boolean;
  submitting: boolean;
  onModelChange: (model: AgentModelId) => void;
  onReasoningEffortChange: (effort: AgentReasoningEffort) => void;
  onFavoriteModelChange: (model: AgentModelId) => void;
  onDefaultImageModelChange: (model: ImageModelId) => void;
  onDefaultVideoModelChange: (model: VideoModelId) => void;
  onProjectChange: (projectId: string) => void;
  onCreateProject: () => void;
  onSubmit: () => void;
}

/**
 * The phone layout of the New page composer, kept in the page flow under the
 * greeting like the desktop one: the prompt, then one row of compact pickers —
 * who works (Agent/Human), the model with its reasoning level, the project as an
 * icon — followed by add, voice and a round send button. Each picker is a
 * dropdown anchored to its trigger rather than a bottom sheet. The model menu also
 * holds the favorite star and the default image and video models, each list opening
 * in place of the root view, as the phone model sheet does elsewhere.
 */
export function MobileInlineNewChatComposer({
  editorRef,
  editorNode,
  editorAuxNode,
  talentMode,
  showResponsibilitySwitch,
  model,
  modelGroups,
  reasoningEffort: savedReasoningEffort,
  fixedReasoningEffort,
  favoriteModel,
  defaultImageModel,
  defaultVideoModel,
  projects,
  selectedProjectId,
  projectsDisabled,
  createProjectDisabled,
  hideProjectPicker = false,
  sendLabel = NEW_TASK_SUBMIT_ARIA_LABEL,
  addControl,
  voiceControl,
  voiceBusy,
  settingsDisabled,
  canSubmit,
  submitting,
  onModelChange,
  onReasoningEffortChange,
  onFavoriteModelChange,
  onDefaultImageModelChange,
  onDefaultVideoModelChange,
  onProjectChange,
  onCreateProject,
  onSubmit,
}: MobileInlineNewChatComposerProps) {
  const { responsibility } = talentMode;
  const [modelMenuView, setModelMenuView] = useState<"root" | "image" | "video">("root");
  // A free trial runs up to Medium, on the trial models; the rest are listed locked.
  // The tier shown is the one this model runs for the saved preference on it.
  const trialPolicy = useTrialModelPolicy();
  const reasoningEffort = trialAgentReasoningEffort(trialPolicy, model, savedReasoningEffort);
  const selectedModel = getAgentModelOption(model);
  const reasoningControl = reasoningControlFor(model);
  const currentProject = projects.find((project) => project.id === selectedProjectId) ?? null;
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  // Sideways, an anchored menu has the ~250px above the composer and shows
  // three models; the model and reasoning pickers become the phone's sheets.
  const sideways = usePhoneLandscape();
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [modelSheetView, setModelSheetView] = useState<"root" | "image" | "video">("root");
  const [effortSheetOpen, setEffortSheetOpen] = useState(false);
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const noEditor = useRef<PromptComposerEditorHandle | null>(null);
  // Turning the phone swaps the sheets for the menu; one left open must not pop back.
  useCloseOnShellSwitch(sideways, () => {
    setModelSheetOpen(false);
    setEffortSheetOpen(false);
    setContextSheetOpen(false);
  });

  const responsibilityMenu = showResponsibilitySwitch ? (
    <ComposerResponsibilityMenu
      value={responsibility}
      onChange={talentMode.changeResponsibility}
      disabled={settingsDisabled || talentMode.talentSwitchLocked}
      look="icon"
    />
  ) : null;

  const modelMenuRoot = (
    <>
      {modelGroups.map((group, index) => (
        <div key={group.provider}>
          {index > 0 ? <DropdownMenuSeparator /> : null}
          {group.rows.map(({ option, hiddenSelected, locked }) =>
            locked ? (
              <TrialLockedMenuItem key={option.id} className={ROW_CLASS}>
                <MenuRow
                  icon={<AgentBrandIcon model={option} />}
                  label={option.label}
                  description={TRIAL_LOCKED_TAG}
                  selected={false}
                />
              </TrialLockedMenuItem>
            ) : (
              <div key={option.id} className="flex items-center">
                <DropdownMenuItem
                  className={cn(ROW_CLASS, "min-w-0 flex-1")}
                  disabled={hiddenSelected}
                  onSelect={() => onModelChange(option.id)}
                >
                  <MenuRow
                    icon={<AgentBrandIcon model={option} />}
                    label={option.label}
                    description={hiddenSelected ? "Hidden in your settings" : sentenceCase(option.hint.bestFor)}
                    selected={option.id === model}
                  />
                </DropdownMenuItem>
                {hiddenSelected ? null : (
                  // Its own item rather than a button nested in the row, so it stays reachable by
                  // keyboard and screen reader. Like the phone model sheet, a star also picks the model.
                  <DropdownMenuItem
                    aria-label={`Favorite ${option.label}`}
                    className="size-11 shrink-0 justify-center p-0 text-muted-foreground"
                    onSelect={() => {
                      onFavoriteModelChange(option.id);
                      onModelChange(option.id);
                    }}
                  >
                    <Star className={cn("size-4", option.id === favoriteModel && "fill-current text-foreground")} />
                  </DropdownMenuItem>
                )}
              </div>
            ),
          )}
        </div>
      ))}
      {responsibility === "agent" && reasoningControl !== "none" ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Reasoning level</DropdownMenuLabel>
          {/* Only the tiers this model runs: a fixed-effort model lists its one tier. */}
          {reasoningLevelsFor(model).map((level) => (
            <DropdownMenuItem
              key={level.id}
              className={ROW_CLASS}
              // Only this model's tiers are listed, so the trial's lock is the one left to apply.
              disabled={isTrialLockedEffort(trialPolicy, level.effort)}
              // A fixed-effort model shows its level checked; picking it must not overwrite the
              // saved effort preference the other models share.
              onSelect={() => {
                if (!fixedReasoningEffort) onReasoningEffortChange(level.effort);
              }}
            >
              <MenuRow
                icon={<MobileReasoningBars activeBars={level.bars} />}
                label={level.label}
                description={isTrialLockedEffort(trialPolicy, level.effort) ? TRIAL_LOCKED_TAG : level.description}
                selected={level.effort === reasoningEffort}
              />
            </DropdownMenuItem>
          ))}
        </>
      ) : null}
      <DropdownMenuSeparator />
      {/* Keeps the menu open and swaps in that list. */}
      <DropdownMenuItem
        className={ROW_CLASS}
        onSelect={(event) => {
          event.preventDefault();
          setModelMenuView("image");
        }}
      >
        <ImageIcon className="size-4" />
        <span className="shrink-0 text-foreground">Image model</span>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
          {IMAGE_MODEL_OPTIONS.find((option) => option.id === defaultImageModel)?.name}
        </span>
        <ChevronRight className="size-4 text-muted-foreground" />
      </DropdownMenuItem>
      <DropdownMenuItem
        className={ROW_CLASS}
        onSelect={(event) => {
          event.preventDefault();
          setModelMenuView("video");
        }}
      >
        <Video className="size-4" />
        <span className="shrink-0 text-foreground">Video model</span>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
          {VIDEO_MODEL_OPTIONS.find((option) => option.id === defaultVideoModel)?.name}
        </span>
        <ChevronRight className="size-4 text-muted-foreground" />
      </DropdownMenuItem>
    </>
  );

  const modelMenuBack = (
    <DropdownMenuItem
      className={ROW_CLASS}
      onSelect={(event) => {
        event.preventDefault();
        setModelMenuView("root");
      }}
    >
      <ArrowLeft className="size-4" />
      <span className="text-foreground">{modelMenuView === "image" ? "Image model" : "Video model"}</span>
    </DropdownMenuItem>
  );

  const modelMenu = (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) setModelMenuView("root");
      }}
    >
      <DropdownMenuTrigger asChild disabled={settingsDisabled}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Model: ${selectedModel.label}`}
          title={selectedModel.label}
          className={ICON_TRIGGER_CLASS}
        >
          {/* Logo only: a phone row has no room for a readable name, which the open menu shows with a check. */}
          <AgentBrandIcon model={selectedModel} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" collisionPadding={12} className="w-72">
        {modelMenuView === "image" ? (
          <>
            {modelMenuBack}
            <DropdownMenuSeparator />
            {MOBILE_IMAGE_PROVIDER_LABELS.map((lab) => (
              <div key={lab}>
                <DropdownMenuLabel>{lab}</DropdownMenuLabel>
                {IMAGE_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => (
                  <DropdownMenuItem
                    key={option.id}
                    className={ROW_CLASS}
                    onSelect={() => onDefaultImageModelChange(option.id)}
                  >
                    <MenuRow
                      icon={<MobileImageBrandIcon provider={option.brand} />}
                      label={option.name}
                      selected={option.id === defaultImageModel}
                    />
                  </DropdownMenuItem>
                ))}
              </div>
            ))}
          </>
        ) : modelMenuView === "video" ? (
          <>
            {modelMenuBack}
            <DropdownMenuSeparator />
            {MOBILE_VIDEO_PROVIDER_LABELS.map((lab) => (
              <div key={lab}>
                <DropdownMenuLabel>{lab}</DropdownMenuLabel>
                {VIDEO_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => (
                  <DropdownMenuItem
                    key={option.id}
                    className={ROW_CLASS}
                    onSelect={() => onDefaultVideoModelChange(option.id)}
                  >
                    <MenuRow
                      icon={<MobileVideoBrandIcon provider={option.brand} />}
                      label={option.name}
                      selected={option.id === defaultVideoModel}
                    />
                  </DropdownMenuItem>
                ))}
              </div>
            ))}
          </>
        ) : (
          modelMenuRoot
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const modelSheets = (
    <>
      <MobileModelDrawer
        modelSheetOpen={modelSheetOpen}
        modelSheetView={modelSheetView}
        submitting={settingsDisabled}
        creatingBusy={false}
        selectedModel={model}
        favoriteModel={favoriteModel}
        defaultImageModel={defaultImageModel}
        defaultVideoModel={defaultVideoModel}
        mobileModelGroups={modelGroups}
        editorRef={editorRef ?? noEditor}
        setModelSheetOpen={setModelSheetOpen}
        setModelSheetView={setModelSheetView}
        handleModelChange={onModelChange}
        handleFavoriteModelChange={onFavoriteModelChange}
        setDefaultImageModel={onDefaultImageModelChange}
        setDefaultVideoModel={onDefaultVideoModelChange}
      />
      <MobileComposerSettingsDrawers
        effortSheetOpen={effortSheetOpen}
        contextSheetOpen={contextSheetOpen}
        submitting={settingsDisabled}
        creatingBusy={false}
        reasoningEffort={savedReasoningEffort}
        fixedReasoningEffort={fixedReasoningEffort}
        model={model}
        // A new chat has no context to show yet.
        contextStats={null}
        editorRef={editorRef ?? noEditor}
        setEffortSheetOpen={setEffortSheetOpen}
        setContextSheetOpen={setContextSheetOpen}
        persistReasoningEffort={onReasoningEffortChange}
      />
    </>
  );

  const projectMenu = (
    <ComposerProjectPicker
      mobile
      layout="icon"
      open={projectSheetOpen}
      onOpenChange={setProjectSheetOpen}
      projects={projects}
      selectedProject={currentProject}
      loading={false}
      disabled={settingsDisabled || projectsDisabled}
      createDisabled={createProjectDisabled}
      onSelect={(projectId) => (projectId === NEW_PROJECT_SENTINEL ? onCreateProject() : onProjectChange(projectId))}
    />
  );

  return (
    <div className="@container/inline-composer flex flex-col gap-3">
      {editorNode}
      {editorAuxNode}
      <div data-composer-toolbar="" className="flex min-w-0 items-center gap-0.5">
        {voiceBusy ? null : (
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            {responsibility === "agent" ? (
              <>
                {responsibilityMenu}
                {sideways ? modelSheets : modelMenu}
              </>
            ) : talentMode.assigneePickerAvailable ? (
              // One Human control: the mode button and the assignee joined, never two loose person icons.
              // Mira's unlayered button radius outranks ButtonGroup's joins, so they are restated with `!`.
              <ButtonGroup className="min-w-0 shrink [&>*:not(:first-child)]:rounded-l-none! [&>*:not(:first-child)]:border-l-0! [&>*:not(:last-child)]:rounded-r-none!">
                {responsibilityMenu}
                <HumanTalentSelector
                  talents={talentMode.talents}
                  assigneeId={talentMode.preferredTalentId}
                  onChange={talentMode.setPreferredTalentId}
                  bestMatchAvailable={talentMode.humanMatchEnabled}
                  expertPicked={talentMode.expertPicked}
                  talentPlanMissing={talentMode.talentPlanMissing}
                  teammates={talentMode.teammates}
                  teammateId={talentMode.teammateId}
                  onTeammateChange={talentMode.pickTeammate}
                  projectName={currentProject?.name ?? null}
                  viewerCanAddToProject={talentMode.viewerCanAddToProject}
                  projectAccessKnown={talentMode.rosterCurrent}
                  disabled={settingsDisabled}
                  attached
                  showIcon={false}
                />
              </ButtonGroup>
            ) : (
              responsibilityMenu
            )}
            {hideProjectPicker ? null : projectMenu}
          </div>
        )}
        <div className={cn("ml-auto flex shrink-0 items-center gap-0.5", voiceBusy && "w-full")}>
          {/* Add and mic icons draw 15% larger on the phone row, each from its own size, without
              moving the buttons; Add takes the 36px box of mic and send. The recording UI keeps its own sizes. */}
          <span className={cn("contents", !voiceBusy && "[&_svg]:scale-115 [&_button]:size-9!")}>
            {voiceBusy ? null : addControl}
            {voiceControl}
          </span>
          {voiceBusy ? null : (
            <Button type="button" onClick={onSubmit} disabled={!canSubmit} aria-label={sendLabel} size="composer-icon">
              {submitting ? (
                <span className="size-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
