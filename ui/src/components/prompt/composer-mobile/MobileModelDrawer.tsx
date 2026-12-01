import { ArrowLeft, Check, ChevronRight, ImageIcon, Star, Video } from "lucide-react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { memo } from "react";
import type { AgentModelId, ImageModelId, VideoModelId } from "@/api/agent-session";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { TrialLockedModelRow } from "@/components/task-settings/trial-locked-model";
import { Button, Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { agentModelPickerGroups } from "@/lib/agent-model-toggles";
import { getAgentModelOption, getAgentProviderLabel } from "@/lib/agent-models";
import { IMAGE_MODEL_OPTIONS } from "@/lib/image-models";
import { VIDEO_MODEL_OPTIONS } from "@/lib/video-models";
import {
  AgentBrandIcon,
  MOBILE_IMAGE_PROVIDER_LABELS,
  MOBILE_VIDEO_PROVIDER_LABELS,
  MobileImageBrandIcon,
  MobileVideoBrandIcon,
  WidePhoneSettingLabel,
} from "./mobile-composer-parts";
import { WIDE_PHONE_LABELLED_SETTING_CLASS } from "./mobile-composer-surface";

export interface MobileModelDrawerProps {
  modelSheetOpen: boolean;
  modelSheetView: "root" | "image" | "video";
  submitting: boolean;
  creatingBusy: boolean;
  selectedModel: AgentModelId;
  favoriteModel: AgentModelId | null;
  defaultImageModel: ImageModelId | null;
  defaultVideoModel: VideoModelId | null;
  mobileModelGroups: ReturnType<typeof agentModelPickerGroups>;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  setModelSheetOpen: Dispatch<SetStateAction<boolean>>;
  setModelSheetView: Dispatch<SetStateAction<"root" | "image" | "video">>;
  handleModelChange: (model: AgentModelId) => void;
  handleFavoriteModelChange: (model: AgentModelId) => void;
  setDefaultImageModel: (model: ImageModelId) => void;
  setDefaultVideoModel: (model: VideoModelId) => void;
}

export const MobileModelDrawer = memo(function MobileModelDrawer({
  modelSheetOpen,
  modelSheetView,
  submitting,
  creatingBusy,
  selectedModel,
  favoriteModel,
  defaultImageModel,
  defaultVideoModel,
  mobileModelGroups,
  editorRef,
  setModelSheetOpen,
  setModelSheetView,
  handleModelChange,
  handleFavoriteModelChange,
  setDefaultImageModel,
  setDefaultVideoModel,
}: MobileModelDrawerProps) {
  return (
    <Drawer
      open={modelSheetOpen}
      onOpenChange={(open) => {
        setModelSheetOpen(open);
        if (!open) setModelSheetView("root");
      }}
    >
      <DrawerTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting || creatingBusy}
          aria-label="Model"
          data-composer-setting
          onClick={() => setModelSheetView("root")}
          className={cn("size-9 min-h-9 shrink-0 px-0 font-normal", WIDE_PHONE_LABELLED_SETTING_CLASS)}
        >
          <AgentBrandIcon model={getAgentModelOption(selectedModel)} />
          <WidePhoneSettingLabel>{getAgentModelOption(selectedModel).label}</WidePhoneSettingLabel>
        </Button>
      </DrawerTrigger>
      <DrawerContent
        className="max-h-[70dvh] pb-[calc(var(--app-inset-bottom)+0.5rem)]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          editorRef.current?.focus();
        }}
      >
        <DrawerHeader className={modelSheetView === "root" ? undefined : "flex-row items-center gap-1 space-y-0"}>
          {modelSheetView !== "root" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Back to models"
              onClick={() => setModelSheetView("root")}
              className="-ml-1 size-8 min-h-8 shrink-0"
            >
              <ArrowLeft className="size-4" />
            </Button>
          ) : null}
          <DrawerTitle>
            {modelSheetView === "image" ? "Image model" : modelSheetView === "video" ? "Video model" : "Model"}
          </DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-0.5 overflow-y-auto px-2 pb-2">
          <MobileModelList
            view={modelSheetView}
            onViewChange={setModelSheetView}
            selectedModel={selectedModel}
            favoriteModel={favoriteModel}
            defaultImageModel={defaultImageModel}
            defaultVideoModel={defaultVideoModel}
            groups={mobileModelGroups}
            onDone={() => setModelSheetOpen(false)}
            handleModelChange={handleModelChange}
            handleFavoriteModelChange={handleFavoriteModelChange}
            setDefaultImageModel={setDefaultImageModel}
            setDefaultVideoModel={setDefaultVideoModel}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
});

export interface MobileModelListProps {
  view: "root" | "image" | "video";
  onViewChange: (view: "root" | "image" | "video") => void;
  selectedModel: AgentModelId;
  favoriteModel: AgentModelId | null;
  defaultImageModel: ImageModelId | null;
  defaultVideoModel: VideoModelId | null;
  groups: ReturnType<typeof agentModelPickerGroups>;
  /** A pick is made; the surface holding the list closes. */
  onDone: () => void;
  handleModelChange: (model: AgentModelId) => void;
  handleFavoriteModelChange: (model: AgentModelId) => void;
  setDefaultImageModel: (model: ImageModelId) => void;
  setDefaultVideoModel: (model: VideoModelId) => void;
}

/**
 * The phone's model list — the agent models by provider with the favorite star, then the default
 * image and video models, each opening in place of the root view. Shared by the model sheet and the
 * new-chat settings card.
 */
export function MobileModelList({
  view,
  onViewChange,
  selectedModel,
  favoriteModel,
  defaultImageModel,
  defaultVideoModel,
  groups,
  onDone,
  handleModelChange,
  handleFavoriteModelChange,
  setDefaultImageModel,
  setDefaultVideoModel,
}: MobileModelListProps) {
  return (
    <>
      {view === "root" ? (
        <>
          {groups.map((group) => (
            <div key={group.provider} className="flex flex-col gap-0.5">
              <div className="px-3 pb-1 pt-2 text-xs text-muted-foreground">
                {getAgentProviderLabel(group.provider)}
              </div>
              {group.rows.map(({ option, hiddenSelected, locked }) =>
                locked ? (
                  <TrialLockedModelRow
                    key={option.id}
                    icon={<AgentBrandIcon model={option} />}
                    label={option.label}
                    mobile
                    onOpen={() => onDone()}
                  />
                ) : hiddenSelected ? (
                  <div
                    key={option.id}
                    className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm opacity-60"
                  >
                    <AgentBrandIcon model={option} />
                    <span className="min-w-0 flex-1 truncate text-foreground">{option.label}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">Hidden in your settings</span>
                    {option.id === selectedModel ? <Check className="size-4 shrink-0 text-foreground" /> : null}
                  </div>
                ) : (
                  <div
                    key={option.id}
                    className="flex min-h-11 w-full items-center gap-1 rounded-md pr-1 hover:bg-accent"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onDone();
                        handleModelChange(option.id);
                      }}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-3 text-left text-sm text-foreground"
                    >
                      <AgentBrandIcon model={option} />
                      <span className="min-w-0 flex-1 truncate">{option.label}</span>
                      {option.id === selectedModel ? <Check className="size-4 shrink-0 text-foreground" /> : null}
                    </button>
                    <button
                      type="button"
                      aria-label={`Favorite ${option.label}`}
                      onClick={() => {
                        onDone();
                        handleFavoriteModelChange(option.id);
                        handleModelChange(option.id);
                      }}
                      className="inline-flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                    >
                      <Star className={cn("size-4", option.id === favoriteModel && "fill-current text-foreground")} />
                    </button>
                  </div>
                ),
              )}
            </div>
          ))}
          <button
            type="button"
            onClick={() => onViewChange("image")}
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-foreground hover:bg-accent"
          >
            <ImageIcon className="size-4 shrink-0" />
            <span className="shrink-0">Image model</span>
            <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
              {IMAGE_MODEL_OPTIONS.find((option) => option.id === defaultImageModel)?.name}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
          <button
            type="button"
            onClick={() => onViewChange("video")}
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-foreground hover:bg-accent"
          >
            <Video className="size-4 shrink-0" />
            <span className="shrink-0">Video model</span>
            <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
              {VIDEO_MODEL_OPTIONS.find((option) => option.id === defaultVideoModel)?.name}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </>
      ) : view === "image" ? (
        <ImageModelList
          defaultImageModel={defaultImageModel}
          onSelect={(id) => {
            onDone();
            setDefaultImageModel(id);
          }}
        />
      ) : (
        <VideoModelList
          defaultVideoModel={defaultVideoModel}
          onSelect={(id) => {
            onDone();
            setDefaultVideoModel(id);
          }}
        />
      )}
    </>
  );
}

function ImageModelList({
  defaultImageModel,
  onSelect,
}: {
  defaultImageModel: ImageModelId | null;
  onSelect: (model: ImageModelId) => void;
}) {
  return (
    <>
      {MOBILE_IMAGE_PROVIDER_LABELS.map((lab) => (
        <div key={lab} className="flex flex-col gap-0.5">
          <div className="px-3 pb-0.5 pt-1 text-xs text-muted-foreground">{lab}</div>
          {IMAGE_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => onSelect(option.id)}
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-foreground hover:bg-accent"
            >
              <MobileImageBrandIcon provider={option.brand} />
              <span className="min-w-0 flex-1 truncate">{option.name}</span>
              {option.id === defaultImageModel ? <Check className="size-4 shrink-0 text-foreground" /> : null}
            </button>
          ))}
        </div>
      ))}
    </>
  );
}

function VideoModelList({
  defaultVideoModel,
  onSelect,
}: {
  defaultVideoModel: VideoModelId | null;
  onSelect: (model: VideoModelId) => void;
}) {
  return (
    <>
      {MOBILE_VIDEO_PROVIDER_LABELS.map((lab) => (
        <div key={lab} className="flex flex-col gap-0.5">
          <div className="px-3 pb-0.5 pt-1 text-xs text-muted-foreground">{lab}</div>
          {VIDEO_MODEL_OPTIONS.filter((option) => option.lab === lab).map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => onSelect(option.id)}
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-foreground hover:bg-accent"
            >
              <MobileVideoBrandIcon provider={option.brand} />
              <span className="min-w-0 flex-1 truncate">{option.name}</span>
              {option.id === defaultVideoModel ? <Check className="size-4 shrink-0 text-foreground" /> : null}
            </button>
          ))}
        </div>
      ))}
    </>
  );
}
