import { cva } from "class-variance-authority";
import { ArrowLeft, UserRound } from "lucide-react";
import { type ReactNode, type RefObject, useMemo, useRef, useState } from "react";
import type { AgentModelId, AgentReasoningEffort, ImageModelId, VideoModelId } from "@/api/agent-session";
import type { Project } from "@/api/projects";
import { FolderIcon } from "@/components/icons";
import { Folder01Icon, UserIcon } from "@/components/maia/hugeicons";
import { ContextWindowStatsCard } from "@/components/prompt/ContextWindowStatsCard";
import { MobileEffortList } from "@/components/prompt/composer-mobile/MobileComposerSettingsDrawers";
import { MobileModelList } from "@/components/prompt/composer-mobile/MobileModelDrawer";
import {
  AgentBrandIcon,
  contextRingToneClass,
  MobileContextRing,
  MobileReasoningBars,
} from "@/components/prompt/composer-mobile/mobile-composer-parts";
import {
  composerCardAnchorRect,
  focusMovedToAnotherCard,
  movesListHighlight,
  PHONE_SE_CARD_CONTENT_CLASS,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { PickerCommand } from "@/components/shared/responsive-command-picker";
import { HumanAssigneeItems, resolveTalentPick } from "@/components/task-settings/HumanTalentSelector";
import {
  Button,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import type { agentModelPickerGroups } from "@/lib/agent-model-toggles";
import { getAgentModelOption, getReasoningLevel, reasoningControlFor } from "@/lib/agent-models";
import { type buildContextWindowStats, shouldShowContextWindowStats } from "@/lib/context-window-stats";
import { trialAgentReasoningEffort, useTrialModelPolicy } from "@/lib/trial-model-policy";
import { ProjectPickerItems } from "../composer-project-picker";
import type { ComposerTalentMode } from "../use-composer-talent-mode";

type SettingsTab = "project" | "model" | "effort" | "context" | "expert";

/**
 * The tabs are one segmented control, as the phone's Agent/Human switch: a soft track, each setting
 * named next to its icon, the active one on a raised white segment.
 */
// Height and padding are pinned: Recents' Maia preset draws every tab list 36px tall with a 3px
// inset, which would leave the 36px tabs hanging below the track.
const TAB_LIST_CLASS = cva("grid h-10! w-full rounded-full! p-0.5!", {
  variants: { count: { 2: "grid-cols-2", 3: "grid-cols-3", 4: "grid-cols-4" } },
});
const TAB_TRIGGER_CLASS = "h-9 gap-1.5 rounded-full! px-1.5 text-sm font-medium";

/**
 * The searchable tabs (Project, Expert) draw their search, rows and icons 15% larger than the
 * pickers' own sheet: 16px text and 18px icons in place of 14px and 16px.
 * Their list fills the card's fixed height rather than stopping at the picker's own 18rem cap, and
 * each row's leading icon sits on a soft rounded tile, so every tab's rows read as one set. The search
 * and rows span the tab track's width; each row's icon tile starts on the search field's left edge,
 * so tiles, section labels and the search line up in one column. Every control is fully
 * round — the tab track, the tabs, the search, the tiles and a row's pressed state — and the search
 * keeps a 1px inset so the list's edge never clips its outline. The list itself stays square: Maia
 * rounds it 32px and it clips its overflow, which would shave the search's top corners.
 */
// They open at the top of their list: preselecting the current pick would scroll it into view while
// the card is still growing in, hiding the first rows. The pick keeps its check mark.
const PICKER_TAB_CLASS =
  "[&_[data-slot=command-input]]:text-base! [&_[data-slot=command-item]]:min-h-13! [&_[data-slot=command-item]]:gap-3! [&_[data-slot=command-item]]:text-base! [&_[data-slot=command-item]>svg:first-child]:size-9! [&_[data-slot=command-item]>svg:first-child]:rounded-full [&_[data-slot=command-item]>svg:first-child]:bg-muted [&_[data-slot=command-item]>svg:first-child]:p-2.5 [&_[data-slot=command-input-wrapper]_svg]:size-4.5! [&_[data-slot=command-list]]:max-h-none! [&_[data-slot=command]]:p-0! [&_[data-slot=command]]:rounded-none! [&_[data-slot=command-input-wrapper]]:p-px! [&_[data-slot=input-group]]:h-10! [&_[data-slot=input-group]]:rounded-full! [&_[data-slot=input-group]]:px-1.5 [&_[data-slot=command-item]]:rounded-full! [&_[cmdk-group]]:px-0! [&_[data-slot=command-item]]:pl-0! [&_[data-slot=command-item]]:pr-3!";

/**
 * Hides the list's highlighted row until a navigation key moves it: under a finger it reads as a second
 * selection, while a hardware keyboard needs to see which row Enter picks.
 */
const QUIET_HIGHLIGHT_CLASS = "[&_[data-slot=command-item][data-selected=true]]:bg-transparent!";

/** The model rows' brand icons (a row's button names it; the bare star button is left alone) sit on the same soft tiles as the project rows' folders. */
const MODEL_TAB_CLASS =
  "[&_button:has(>span)]:pl-0! [&_div.text-xs]:px-0! [&_div:has(>button>span)]:rounded-full! [&_button:has(>span)>svg:first-child]:size-9! [&_button:has(>span)>svg:first-child]:rounded-full! [&_button:has(>span)>svg:first-child]:bg-muted [&_button:has(>span)>svg:first-child]:p-2.5 [&_button:has(>span)]:min-h-13 [&_button:has(>span)]:gap-3";

/**
 * One type scale across the tabs, matching the searchable tabs' 16px rows: a row's or section's
 * title reads 16px and its secondary line or value 14px, so Model, Effort and Context rows — and the
 * context stats card, which is drawn 12px for its desktop popover — sit at the same size as Project.
 */
const TYPE_SCALE_CLASS =
  "[&_[role=tabpanel]_.text-sm]:text-base! [&_[role=tabpanel]_.text-xs]:text-sm! [&_[role=tabpanel]_.font-medium.text-foreground]:text-base!";

/** Context titles take the Effort rows' regular weight; its bars grow with the type, and its sections keep the rows' rhythm. */
const CONTEXT_TAB_CLASS = "[&_.font-medium]:font-normal [&_.h-1]:h-1.5 [&_dl]:gap-4";

/** Each icon in the capsule sits in the same 36px circle a picker had, so the row never moves. */
/** The segmented track holds two to four settings: Project and Expert, up to Project · Model · Effort · Context. */
function tabCount(length: number): 2 | 3 | 4 {
  if (length <= 2) return 2;
  return length === 3 ? 3 : 4;
}

function CapsuleSlot({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("flex size-9 shrink-0 items-center justify-center", className)}>{children}</span>;
}

interface ComposerSettingsCardProps {
  talentMode: ComposerTalentMode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  projects: readonly Project[];
  selectedProject: Project | null;
  /** Why the project cannot change right now (attachments added, projects loading), or null. */
  projectLockReason: string | null;
  createProjectDisabled: boolean;
  onProjectChange: (projectId: string) => void;
  model: AgentModelId;
  favoriteModel: AgentModelId | null;
  defaultImageModel: ImageModelId | null;
  defaultVideoModel: VideoModelId | null;
  modelGroups: ReturnType<typeof agentModelPickerGroups>;
  onModelChange: (model: AgentModelId) => void;
  onFavoriteModelChange: (model: AgentModelId) => void;
  onDefaultImageModelChange: (model: ImageModelId) => void;
  onDefaultVideoModelChange: (model: VideoModelId) => void;
  reasoningEffort: AgentReasoningEffort;
  fixedReasoningEffort: AgentReasoningEffort | undefined;
  onReasoningEffortChange: (effort: AgentReasoningEffort) => void;
  contextStats: ReturnType<typeof buildContextWindowStats>;
}

/**
 * The phone new-chat row's settings capsule — project, then the mode's settings, as icons — and the
 * card it opens above the composer: one pill tab per setting (Project · Model · Effort · Context for
 * the Agent, Project · Expert for a Human), each showing the same list its own sheet shows elsewhere.
 * A pick closes the card; Context is information only.
 */
export function ComposerSettingsCard({
  talentMode,
  open,
  onOpenChange,
  disabled,
  editorRef,
  projects,
  selectedProject,
  projectLockReason,
  createProjectDisabled,
  onProjectChange,
  model,
  favoriteModel,
  defaultImageModel,
  defaultVideoModel,
  modelGroups,
  onModelChange,
  onFavoriteModelChange,
  onDefaultImageModelChange,
  onDefaultVideoModelChange,
  reasoningEffort: savedReasoningEffort,
  fixedReasoningEffort,
  onReasoningEffortChange,
  contextStats,
}: ComposerSettingsCardProps) {
  const { responsibility } = talentMode;
  const human = responsibility === "human";
  const [tab, setTab] = useState<SettingsTab>("project");
  const [query, setQuery] = useState("");
  const [modelView, setModelView] = useState<"root" | "image" | "video">("root");
  const [keyboardNav, setKeyboardNav] = useState(false);
  const trialPolicy = useTrialModelPolicy();
  const effort = fixedReasoningEffort ?? trialAgentReasoningEffort(trialPolicy, model, savedReasoningEffort);
  const effortLevel = getReasoningLevel(effort);
  const showEffort = reasoningControlFor(model) !== "none";
  const showContext = shouldShowContextWindowStats(contextStats);
  const talentPick = resolveTalentPick({
    talents: talentMode.talents,
    assigneeId: talentMode.preferredTalentId,
    bestMatchAvailable: talentMode.humanMatchEnabled,
    expertPicked: talentMode.expertPicked,
    teammates: talentMode.teammates,
    teammateId: talentMode.teammateId,
  });

  const tabs: { value: SettingsTab; label: string; icon: ReactNode }[] = [
    {
      value: "project",
      label: "Project",
      icon: <ScopedIcon lucide={FolderIcon} hugeicons={Folder01Icon} className="size-4" />,
    },
    ...(human
      ? talentMode.assigneePickerAvailable
        ? [
            {
              value: "expert" as const,
              label: "Expert",
              icon: <ScopedIcon lucide={UserRound} hugeicons={UserIcon} className="size-4" />,
            },
          ]
        : []
      : [
          { value: "model" as const, label: "Model", icon: <AgentBrandIcon model={getAgentModelOption(model)} /> },
          ...(showEffort
            ? [
                {
                  value: "effort" as const,
                  label: "Effort",
                  icon: <MobileReasoningBars activeBars={effortLevel.bars} />,
                },
              ]
            : []),
          ...(showContext
            ? [
                {
                  value: "context" as const,
                  label: "Context",
                  icon: (
                    <span className={cn("flex", contextRingToneClass(contextStats.tone))}>
                      <MobileContextRing percent={contextStats.usedPercent} />
                    </span>
                  ),
                },
              ]
            : []),
        ]),
  ];
  // A tab the mode no longer offers (Effort after switching to Human) falls back to Project.
  const activeTab = tabs.some((entry) => entry.value === tab) ? tab : "project";
  const changeTab = (next: string) => {
    setTab(next as SettingsTab);
    setQuery("");
    setModelView("root");
  };
  // Every close — a pick, outside tap, Escape — goes through here: Radix does not call `onOpenChange`
  // when `open` turns false from outside, and the card stays mounted, so it reopens on Project, unfiltered.
  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      changeTab("project");
      setKeyboardNav(false);
    }
  };
  const close = () => handleOpenChange(false);
  // A sub-list opens from a row low in the model list; it starts at its top, where its back row is.
  const modelPanelRef = useRef<HTMLDivElement>(null);
  const showModelView = (view: "root" | "image" | "video") => {
    setModelView(view);
    modelPanelRef.current?.scrollTo({ top: 0 });
  };
  // The card takes the composer's edges, not the capsule's, and opens from the capsule's row.
  // A fresh anchor per opening: Radix re-claims a virtual anchor only when it changes, and React's
  // StrictMode replay (dev) hands the anchor to the trigger's discarded first button, which measures
  // as an empty box — the card then opened in the screen's corner, one button wide.
  const triggerRef = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `open` renews the anchor's identity; it is not read.
  const anchor = useMemo(
    () => ({ current: { getBoundingClientRect: () => composerCardAnchorRect(triggerRef.current) } }),
    [open],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverTrigger ref={triggerRef} asChild>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled}
          aria-label={
            human
              ? `Settings: ${selectedProject?.name ?? "No project"}, ${talentPick.label}`
              : `Settings: ${selectedProject?.name ?? "No project"}, ${getAgentModelOption(model).label}`
          }
          data-composer-settings-capsule=""
          className="h-11 min-h-11 w-38 shrink-0 justify-start gap-0! rounded-full! px-0.5! font-normal"
        >
          <CapsuleSlot>
            <ScopedIcon lucide={FolderIcon} hugeicons={Folder01Icon} className="size-4" />
          </CapsuleSlot>
          {human ? (
            talentPick.needsTeammatePick ? (
              // Send waits for a pick, so the capsule says so instead of showing a bare person icon.
              <span className="min-w-0 truncate pr-2.5 pl-0.5 text-xs text-foreground">{talentPick.label}</span>
            ) : (
              <CapsuleSlot>
                <ScopedIcon lucide={UserRound} hugeicons={UserIcon} className="size-4" />
              </CapsuleSlot>
            )
          ) : (
            <>
              <CapsuleSlot>
                <AgentBrandIcon model={getAgentModelOption(model)} />
              </CapsuleSlot>
              {showEffort ? (
                <CapsuleSlot>
                  <MobileReasoningBars activeBars={effortLevel.bars} />
                </CapsuleSlot>
              ) : null}
              {showContext ? (
                <CapsuleSlot className={contextRingToneClass(contextStats.tone)}>
                  <MobileContextRing percent={contextStats.usedPercent} />
                </CapsuleSlot>
              ) : null}
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={10}
        collisionPadding={12}
        // iOS slides the composer down as the keyboard closes without a resize event, so the card
        // re-measures its anchor every frame instead of staying where the composer was.
        updatePositionStrategy="always"
        className="flex h-[min(23rem,57dvh)] max-h-(--radix-popover-content-available-height) max-[340px]:h-[min(19.5rem,49dvh)] w-(--radix-popover-trigger-width) flex-col gap-0 overflow-hidden rounded-3xl p-2"
        aria-label="Chat settings"
        onKeyDown={(event) => {
          if (movesListHighlight(event)) setKeyboardNav(true);
        }}
        onPointerDown={() => setKeyboardNav(false)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!focusMovedToAnotherCard()) editorRef.current?.focus();
        }}
      >
        <Tabs
          value={activeTab}
          onValueChange={changeTab}
          className={cn("min-h-0 flex-1 gap-2", TYPE_SCALE_CLASS, PHONE_SE_CARD_CONTENT_CLASS)}
        >
          <TabsList className={TAB_LIST_CLASS({ count: tabCount(tabs.length) })}>
            {tabs.map((entry) => (
              <TabsTrigger key={entry.value} value={entry.value} aria-label={entry.label} className={TAB_TRIGGER_CLASS}>
                {entry.icon}
                {entry.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent
            value="project"
            className={cn("flex min-h-0 flex-1 flex-col", PICKER_TAB_CLASS, !keyboardNav && QUIET_HIGHLIGHT_CLASS)}
          >
            {projectLockReason ? (
              <p className="px-1 pt-1 pb-2 text-sm text-muted-foreground">{projectLockReason}</p>
            ) : null}
            <PickerCommand
              surface="sheet"
              title="Project"
              searchPlaceholder="Search projects…"
              query={query}
              onQueryChange={setQuery}
            >
              {(currentQuery, surface) => (
                <ProjectPickerItems
                  query={currentQuery}
                  surface={surface}
                  projects={projects}
                  selectedProjectId={selectedProject?.id ?? null}
                  createDisabled={createProjectDisabled}
                  disabled={projectLockReason !== null}
                  onPick={(projectId) => {
                    close();
                    onProjectChange(projectId);
                  }}
                />
              )}
            </PickerCommand>
          </TabsContent>
          <TabsContent
            ref={modelPanelRef}
            value="model"
            className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain pb-1", MODEL_TAB_CLASS)}
          >
            <div className="flex flex-col gap-0.5">
              {modelView === "root" ? null : (
                <div className="flex min-h-11 items-center gap-1 px-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Back to models"
                    onClick={() => showModelView("root")}
                    className="size-11 min-h-11 shrink-0 rounded-full!"
                  >
                    <ArrowLeft className="size-4" />
                  </Button>
                  <span className="text-base text-foreground">
                    {modelView === "image" ? "Image model" : "Video model"}
                  </span>
                </div>
              )}
              <MobileModelList
                view={modelView}
                onViewChange={showModelView}
                selectedModel={model}
                favoriteModel={favoriteModel}
                defaultImageModel={defaultImageModel}
                defaultVideoModel={defaultVideoModel}
                groups={modelGroups}
                onDone={close}
                handleModelChange={onModelChange}
                handleFavoriteModelChange={onFavoriteModelChange}
                setDefaultImageModel={onDefaultImageModelChange}
                setDefaultVideoModel={onDefaultVideoModelChange}
              />
            </div>
          </TabsContent>
          <TabsContent value="effort" className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-1">
            {fixedReasoningEffort ? (
              <p className="px-3 py-3 text-sm text-muted-foreground">
                {`${effortLevel.label} — this model always runs at this effort.`}
              </p>
            ) : (
              <div className="flex flex-col divide-y divide-border">
                <MobileEffortList
                  showBars
                  model={model}
                  selectedEffort={effort}
                  onPick={(next) => {
                    close();
                    onReasoningEffortChange(next);
                  }}
                />
              </div>
            )}
          </TabsContent>
          {/* The stats card is a run of sections that relies on its surface for the gap between them,
              as the context sheet and the desktop popover give it. */}
          <TabsContent
            value="context"
            className={cn(
              "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-3 pt-3 pb-3",
              CONTEXT_TAB_CLASS,
            )}
          >
            {showContext ? <ContextWindowStatsCard stats={contextStats} /> : null}
          </TabsContent>
          <TabsContent
            value="expert"
            className={cn("flex min-h-0 flex-1 flex-col", PICKER_TAB_CLASS, !keyboardNav && QUIET_HIGHLIGHT_CLASS)}
          >
            <PickerCommand
              surface="sheet"
              title="Assign to"
              searchPlaceholder="Search people…"
              query={query}
              onQueryChange={setQuery}
            >
              {(currentQuery, surface) => (
                <HumanAssigneeItems
                  query={currentQuery}
                  surface={surface}
                  talents={talentMode.talents}
                  assigneeId={talentMode.preferredTalentId}
                  onChange={talentMode.setPreferredTalentId}
                  bestMatchAvailable={talentMode.humanMatchEnabled}
                  expertPicked={talentMode.expertPicked}
                  talentPlanMissing={talentMode.talentPlanMissing}
                  teammates={talentMode.teammates}
                  teammateId={talentMode.teammateId}
                  onTeammateChange={talentMode.pickTeammate}
                  projectName={selectedProject?.name ?? null}
                  viewerCanAddToProject={talentMode.viewerCanAddToProject}
                  projectAccessKnown={talentMode.rosterCurrent}
                  onDone={close}
                />
              )}
            </PickerCommand>
          </TabsContent>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}
