import { useState } from "react";
import { videoAssetUrl } from "../../api/video-studio";
import { CheckIcon, ExclamationTriangleIcon, PlayIcon, TrashIcon } from "../icons";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { cn } from "../ui/cn";
import type { SceneTakes } from "./scene-versions";

export interface SceneStripProps {
  scenes: SceneTakes[];
  projectId: string;
  selectedClipId?: string | null;
  isFinal: boolean;
  finalVideoUrl?: string | null;
  exportStale?: boolean;
  onSelectClip?: ((assetId: string) => void) | undefined;
  onSelectFinal?: (() => void) | undefined;
  onUseTake?: ((sceneNodeId: string, oldAssetId: string, newAssetId: string) => void) | undefined;
  onDeleteTake?: ((assetId: string) => void) | undefined;
}

function takeThumbUrl(projectId: string, assetId: string): string {
  return `${videoAssetUrl(projectId, assetId)}#t=0.1`;
}

function videoThumbUrl(url: string): string {
  return `${url}#t=0.1`;
}

const CARD_BASE =
  "flex shrink-0 flex-col gap-1 rounded-md border p-1 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const CARD_SELECTED = "border-accent bg-accent-muted shadow-soft ring-2 ring-accent/45 ring-offset-1 ring-offset-white";
const CARD_IDLE = "border-border bg-white hover:border-border-strong hover:bg-surface";
const CARD_STALE = "border-warning/70 bg-white ring-1 ring-warning/25 hover:border-warning";
const LABEL_BASE =
  "block w-20 truncate rounded-sm bg-white px-1 py-0.5 text-center font-semibold text-foreground shadow-sm";

function SelectedMarker({ compact = false }: { compact?: boolean }) {
  return (
    <span className="absolute bottom-1 left-1 inline-flex items-center gap-0.5 rounded-sm bg-accent px-1 py-0.5 text-[9px] font-semibold leading-none text-white shadow-soft">
      <CheckIcon className="size-2.5" />
      {compact ? null : "Selected"}
    </span>
  );
}

/**
 * The clip strip below the player, grouped into per-scene version stacks: the
 * selected take sits on top, its non-selected takes ("drafts") render beneath
 * as smaller thumbnails with hover/focus
 */
export function SceneStrip({
  scenes,
  projectId,
  selectedClipId = null,
  isFinal,
  finalVideoUrl = null,
  exportStale = false,
  onSelectClip,
  onSelectFinal,
  onUseTake,
  onDeleteTake,
}: SceneStripProps) {
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const sceneCount = scenes.length;

  return (
    <div className="flex shrink-0 items-start gap-2 overflow-x-auto border-t border-border bg-white px-3 py-2 scrollbar-thin">
      <div className="flex shrink-0 flex-col pr-1 pt-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-secondary">Assembly</span>
        {sceneCount > 0 ? (
          <span className="text-xs text-text-secondary">
            {sceneCount} {sceneCount === 1 ? "scene" : "scenes"} in order
          </span>
        ) : finalVideoUrl === null ? (
          <span className="mt-0.5 max-w-36 text-[11px] leading-tight text-text-muted">
            Completed scenes added to the sequence appear here.
          </span>
        ) : null}
      </div>
      {scenes.length === 0 && finalVideoUrl === null ? null : (
        <>
          {scenes.map((scene, index) => {
            const selected = scene.selectedAssetId;
            const selectedActive = !isFinal && selected !== null && selected === selectedClipId;
            const drafts = scene.takes.filter((take) => take.id !== selected);
            const total = scene.takes.length;
            const takeNumber = (assetId: string) => {
              const newestFirstIndex = scene.takes.findIndex((t) => t.id === assetId);
              return newestFirstIndex >= 0 ? total - newestFirstIndex : 1;
            };
            return (
              <div key={scene.sceneNodeId} className="flex shrink-0 flex-col gap-1">
                <button
                  type="button"
                  aria-pressed={selectedActive}
                  aria-current={selectedActive ? "true" : undefined}
                  aria-label={`Scene ${index + 1}`}
                  onClick={() => selected && onSelectClip?.(selected)}
                  className={cn(CARD_BASE, selectedActive ? CARD_SELECTED : CARD_IDLE)}
                >
                  <div className="relative h-12 w-20 overflow-hidden rounded-sm bg-surface">
                    {selected ? (
                      <video
                        src={takeThumbUrl(projectId, selected)}
                        muted
                        preload="metadata"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-text-muted">
                        <PlayIcon className="size-4" />
                      </div>
                    )}
                    <span className="absolute left-1 top-1 rounded-sm bg-black/70 px-1 text-[10px] font-medium tabular-nums text-white">
                      {index + 1}
                    </span>
                    {total > 1 && selected && (
                      <span className="absolute right-1 top-1 rounded-sm bg-accent/80 px-1 text-[10px] font-medium tabular-nums text-white">
                        Take {takeNumber(selected)}
                      </span>
                    )}
                    {selectedActive && <SelectedMarker />}
                  </div>
                  <span
                    className={cn(
                      LABEL_BASE,
                      "text-[11px]",
                      selectedActive ? "ring-1 ring-accent/35" : "ring-1 ring-border/60",
                    )}
                  >
                    Scene {index + 1}
                  </span>
                </button>

                {drafts.map((take) => {
                  const draftActive = !isFinal && take.id === selectedClipId;
                  return (
                    <div key={take.id} className="group/take relative w-20">
                      <button
                        type="button"
                        aria-pressed={draftActive}
                        aria-current={draftActive ? "true" : undefined}
                        aria-label={`Take ${takeNumber(take.id)} of scene ${index + 1}`}
                        onClick={() => onSelectClip?.(take.id)}
                        className={cn(
                          "block w-20 overflow-hidden rounded-sm border transition-colors cursor-pointer",
                          draftActive
                            ? "border-accent bg-accent-muted shadow-soft ring-2 ring-accent/35 ring-offset-1 ring-offset-white"
                            : "border-border bg-white hover:border-border-strong",
                        )}
                      >
                        <div className="relative">
                          <video
                            src={takeThumbUrl(projectId, take.id)}
                            muted
                            preload="metadata"
                            className="pointer-events-none h-9 w-20 bg-surface object-cover"
                          />
                          {draftActive && <SelectedMarker compact />}
                        </div>
                      </button>
                      <span className="pointer-events-none absolute left-1 top-1 rounded-sm bg-black/70 px-1 text-[10px] font-medium tabular-nums text-white">
                        Take {takeNumber(take.id)}
                      </span>
                      <span
                        className={cn(
                          "mt-0.5 block w-20 truncate rounded-sm bg-white px-1 py-0.5 text-center text-[10px] font-semibold shadow-sm",
                          draftActive
                            ? "text-text-primary ring-1 ring-accent/35"
                            : "text-text-secondary ring-1 ring-border/60",
                        )}
                      >
                        Take {takeNumber(take.id)}
                      </span>
                      {(onDeleteTake || (onUseTake && selected)) && (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1 rounded-sm bg-black/45 opacity-0 transition-opacity group-hover/take:opacity-100 group-focus-within/take:opacity-100">
                          {onUseTake && selected && (
                            <button
                              type="button"
                              aria-label={`Use take ${takeNumber(take.id)} for scene ${index + 1}`}
                              onClick={() => onUseTake(scene.sceneNodeId, selected, take.id)}
                              className="pointer-events-auto rounded-sm bg-white/90 px-1.5 py-0.5 text-[10px] font-semibold text-text-primary hover:bg-white"
                            >
                              Use
                            </button>
                          )}
                          {onDeleteTake && (
                            <button
                              type="button"
                              aria-label={`Delete take ${takeNumber(take.id)} of scene ${index + 1}`}
                              onClick={() => setPendingDeleteId(take.id)}
                              className="pointer-events-auto rounded-sm bg-white/90 p-1 text-error hover:bg-white"
                            >
                              <TrashIcon className="size-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}

          {finalVideoUrl !== null && (
            <>
              {scenes.length > 0 && <span className="mx-1 h-12 w-px shrink-0 bg-border" aria-hidden="true" />}
              <button
                type="button"
                aria-pressed={isFinal}
                aria-current={isFinal ? "true" : undefined}
                aria-label={exportStale ? "Previous final video" : "Final assembled video"}
                onClick={() => onSelectFinal?.()}
                className={cn(CARD_BASE, isFinal ? CARD_SELECTED : exportStale ? CARD_STALE : CARD_IDLE)}
              >
                <div className="relative flex h-12 w-20 items-center justify-center overflow-hidden rounded-sm bg-text-primary">
                  <video
                    src={videoThumbUrl(finalVideoUrl)}
                    muted
                    preload="metadata"
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                  <span className="absolute inset-0 bg-black/25" aria-hidden="true" />
                  <span className="relative grid size-6 place-items-center rounded-full bg-black/70 text-white shadow-soft">
                    <PlayIcon className="size-3.5" />
                  </span>
                  {isFinal && <SelectedMarker />}
                  {exportStale && (
                    <span
                      className="absolute right-1 top-1 rounded-full bg-warning p-0.5 text-white"
                      title="Re-export to update the final video"
                    >
                      <ExclamationTriangleIcon className="size-2.5" />
                    </span>
                  )}
                </div>
                <span
                  className={cn(
                    LABEL_BASE,
                    "text-xs",
                    isFinal
                      ? "ring-1 ring-accent/35"
                      : exportStale
                        ? "ring-1 ring-warning/35"
                        : "ring-1 ring-border/60",
                  )}
                >
                  {exportStale ? "Previous final" : "Final video"}
                </span>
              </button>
            </>
          )}
        </>
      )}

      <ConfirmDialog
        open={pendingDeleteId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteId(null);
        }}
        title="Delete this take?"
        description="This permanently removes the generated clip from the project. It can't be undone."
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          if (pendingDeleteId) onDeleteTake?.(pendingDeleteId);
          setPendingDeleteId(null);
        }}
      />
    </div>
  );
}
