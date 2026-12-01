import { Download, Loader2, MessageSquarePlus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { videoAssetUrl } from "../../api/video-studio";
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  PauseIcon,
  PlayIcon,
  SpeakerIcon,
  SpeakerMutedIcon,
} from "../icons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { VideoCommentLayer } from "./comments/VideoCommentLayer";
import { VideoCommentTimeline } from "./comments/VideoCommentTimeline";
import { SceneStrip } from "./SceneStrip";
import type { SceneTakes } from "./scene-versions";
import {
  aspectRatioValue,
  formatTimecode,
  fractionFromPointer,
  playedFraction,
  timeFromFraction,
  VIDEO_ASPECT_RATIOS,
  type VideoAspectRatio,
  type VideoPreviewMode,
} from "./video-player-utils";

export interface VideoPlayerClip {
  id: string;
  url: string;
  label?: string | undefined;
  thumbnailUrl?: string | undefined;
}

export interface VideoPlayerProps {
  clips: VideoPlayerClip[];
  scenes: SceneTakes[];
  projectId: string;
  selectedClipId?: string | null;
  finalVideoUrl?: string | null;
  mode?: VideoPreviewMode;
  aspectRatio?: VideoAspectRatio;
  exportStale?: boolean;
  onAspectChange?: ((ratio: VideoAspectRatio) => void) | undefined;
  onSelectClip?: (clipId: string) => void;
  onSelectFinal?: () => void;
  onUseTake?: (sceneNodeId: string, oldAssetId: string, newAssetId: string) => void;
  onDeleteTake?: (assetId: string) => void;
  commentAssetId?: string | undefined;
  className?: string;
}

const EMPTY_CLIPS: VideoPlayerClip[] = [];
const EMPTY_SCENES: SceneTakes[] = [];
type MediaLoadState = "idle" | "loading" | "ready" | "error";

export function VideoPlayer({
  clips = EMPTY_CLIPS,
  scenes = EMPTY_SCENES,
  projectId,
  selectedClipId = null,
  finalVideoUrl = null,
  mode = "clip",
  aspectRatio = "16:9",
  exportStale = false,
  onAspectChange,
  onSelectClip,
  onSelectFinal,
  onUseTake,
  onDeleteTake,
  commentAssetId,
  className,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const scrubberRef = useRef<HTMLDivElement>(null);

  const aspect = aspectRatio;
  const [isPlaying, setIsPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [commentMode, setCommentMode] = useState(false);
  const [mediaLoadState, setMediaLoadState] = useState<MediaLoadState>("idle");
  const [mediaAttempt, setMediaAttempt] = useState(0);

  const selectedClip = clips.find((clip) => clip.id === selectedClipId) ?? null;
  const isFinal = mode === "final" && finalVideoUrl !== null;
  const clipSource = selectedClip?.url ?? (selectedClipId ? videoAssetUrl(projectId, selectedClipId) : null);
  const source = isFinal ? finalVideoUrl : clipSource;
  const hasSource = source !== null;
  const mediaReady = hasSource && mediaLoadState === "ready";
  const selectedSceneLabel = useMemo(() => {
    if (!selectedClipId) return null;
    for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex += 1) {
      const scene = scenes[sceneIndex];
      if (!scene) continue;
      const takeIndex = scene.takes.findIndex((take) => take.id === selectedClipId);
      if (takeIndex >= 0) {
        const sceneLabel = `Scene ${sceneIndex + 1}`;
        return scene.takes.length > 1 ? `${sceneLabel} · Take ${takeIndex + 1}` : sceneLabel;
      }
    }
    return null;
  }, [scenes, selectedClipId]);
  const previewLabel = isFinal
    ? exportStale
      ? "Previous final · re-export to update"
      : "Assembled sequence"
    : (selectedSceneLabel ?? selectedClip?.label ?? (hasSource ? "Selected scene" : "No scene selected"));

  // Reset transport when the underlying source changes — a stale currentTime
  // from the previous clip would briefly flash the wrong scrubber position.
  useEffect(() => {
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setMediaLoadState(source ? "loading" : "idle");
  }, [source]);

  const retryMedia = useCallback(() => {
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setMediaLoadState(source ? "loading" : "idle");
    setMediaAttempt((attempt) => attempt + 1);
  }, [source]);

  const onAspectKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (!onAspectChange) return;
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (index + 1) % VIDEO_ASPECT_RATIOS.length;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (index - 1 + VIDEO_ASPECT_RATIOS.length) % VIDEO_ASPECT_RATIOS.length;
      } else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = VIDEO_ASPECT_RATIOS.length - 1;
      if (nextIndex === null) return;
      event.preventDefault();
      const nextRatio = VIDEO_ASPECT_RATIOS[nextIndex];
      if (!nextRatio) return;
      onAspectChange(nextRatio);
      const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]');
      radios?.[nextIndex]?.focus();
    },
    [onAspectChange],
  );

  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    if (commentMode) videoRef.current?.pause();
  }, [commentMode]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || !source) return;
    if (video.paused) {
      void video.play();
    } else {
      video.pause();
    }
  }, [source]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const next = !video.muted;
    video.muted = next;
    setMuted(next);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void stage.requestFullscreen();
    }
  }, []);

  const seekToPointer = useCallback(
    (clientX: number) => {
      const video = videoRef.current;
      const track = scrubberRef.current;
      if (!video || !track || duration <= 0) return;
      const fraction = fractionFromPointer(clientX, track.getBoundingClientRect());
      const next = timeFromFraction(fraction, duration);
      video.currentTime = next;
      setCurrentTime(next);
    },
    [duration],
  );

  const seekToTime = useCallback(
    (seconds: number) => {
      const video = videoRef.current;
      if (!video || duration <= 0) return;
      const next = Math.min(duration, Math.max(0, seconds));
      video.currentTime = next;
      setCurrentTime(next);
    },
    [duration],
  );

  useEffect(() => {
    if (!scrubbing) return;
    const onMove = (e: PointerEvent) => seekToPointer(e.clientX);
    const onUp = () => setScrubbing(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [scrubbing, seekToPointer]);

  const onScrubberKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const video = videoRef.current;
      if (!video || duration <= 0) return;
      const step = e.shiftKey ? 10 : 5;
      let next: number | null = null;
      if (e.key === "ArrowRight") next = Math.min(duration, video.currentTime + step);
      else if (e.key === "ArrowLeft") next = Math.max(0, video.currentTime - step);
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = duration;
      if (next === null) return;
      e.preventDefault();
      video.currentTime = next;
      setCurrentTime(next);
    },
    [duration],
  );

  const fillFraction = playedFraction(currentTime, duration);

  return (
    <div
      data-testid="video-player"
      className={cn("flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-white", className)}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-3 py-2">
        <div className="flex items-center gap-2 ">
          <Badge variant={isFinal ? "success" : "info"} size="default">
            {isFinal ? "Final video" : "Current scene"}
          </Badge>
          <span className="truncate text-xs font-medium text-text-secondary">{previewLabel}</span>
        </div>
        <div className="flex items-center gap-2">
          {commentAssetId && hasSource && (
            <Button
              size="sm"
              variant={commentMode ? "default" : "ghost"}
              aria-pressed={commentMode}
              onClick={() => setCommentMode((on) => !on)}
              title={commentMode ? "Click the frame to comment" : "Add frame comments"}
            >
              <MessageSquarePlus className="size-3.5" />
              Comment
            </Button>
          )}
          {onAspectChange && (
            <div
              role="radiogroup"
              aria-label="Output aspect ratio"
              className="flex items-center gap-0.5 rounded-md bg-surface p-0.5"
            >
              {VIDEO_ASPECT_RATIOS.map((ratio, index) => {
                const active = ratio === aspect;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: button-styled radio group with aria-checked.
                  <button
                    key={ratio}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={`${ratio} output aspect ratio`}
                    tabIndex={active ? 0 : -1}
                    onClick={() => onAspectChange(ratio)}
                    onKeyDown={(event) => onAspectKeyDown(event, index)}
                    className={cn(
                      "rounded-sm px-2 py-0.5 text-xs font-medium tabular-nums transition-colors cursor-pointer",
                      active ? "bg-white text-text-primary shadow-soft" : "text-text-secondary hover:text-text-primary",
                    )}
                  >
                    {ratio}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </header>

      <div
        ref={stageRef}
        className={cn("flex min-h-0 flex-1 items-center justify-center p-3", isFullscreen ? "bg-black" : "bg-surface")}
      >
        <div
          className="relative h-full max-h-full w-auto max-w-full overflow-hidden rounded-md bg-black shadow-soft"
          style={{ aspectRatio: aspectRatioValue(aspect) }}
        >
          {hasSource ? (
            // biome-ignore lint/a11y/useMediaCaption: generated preview clips have no caption track — caption generation is out of scope
            <video
              key={`${source}-${mediaAttempt}`}
              ref={videoRef}
              src={source}
              className="h-full w-full object-contain"
              playsInline
              onLoadStart={() => setMediaLoadState("loading")}
              onClick={togglePlay}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onTimeUpdate={(e) => !scrubbing && setCurrentTime(e.currentTarget.currentTime)}
              onLoadedMetadata={(e) => {
                setDuration(e.currentTarget.duration);
                setMuted(e.currentTarget.muted);
                setMediaLoadState("ready");
              }}
              onCanPlay={() => setMediaLoadState("ready")}
              onError={() => {
                setIsPlaying(false);
                setMediaLoadState("error");
              }}
              onEnded={() => setIsPlaying(false)}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-6 text-center text-xs text-text-muted">
              Select a clip or assemble the final video to preview it here.
            </div>
          )}
          {hasSource && mediaLoadState === "loading" ? (
            <div
              role="status"
              className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-black/45 text-xs font-medium text-white"
            >
              <Loader2 className="size-4 animate-spin" />
              Loading video…
            </div>
          ) : null}
          {hasSource && mediaLoadState === "error" ? (
            <div
              role="alert"
              className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-5 text-center text-white"
            >
              <div>
                <p className="text-sm font-semibold">This video couldn’t be loaded or decoded.</p>
                <p className="mt-1 text-xs text-white/75">Retry playback or download the source file.</p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button type="button" size="sm" variant="secondary" onClick={retryMedia}>
                  <RotateCcw className="size-3.5" />
                  Retry
                </Button>
                <Button asChild size="sm" variant="secondary">
                  <a href={source} download>
                    <Download className="size-3.5" />
                    Download source
                  </a>
                </Button>
              </div>
            </div>
          ) : null}
          {/* Frame-anchored comment overlay (Frame.io-style): pins at the
              commented pixel for the current timecode; click-to-add in comment mode. */}
          {commentAssetId && hasSource && (
            <VideoCommentLayer
              assetId={commentAssetId}
              currentTimecode={currentTime}
              commentMode={commentMode}
              onSeek={seekToTime}
              onSelectClip={onSelectClip}
            />
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-2 px-3 py-2.5">
        <div
          ref={scrubberRef}
          role="slider"
          tabIndex={mediaReady ? 0 : -1}
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(duration)}`}
          onPointerDown={(e) => {
            if (!mediaReady) return;
            setScrubbing(true);
            seekToPointer(e.clientX);
          }}
          onKeyDown={onScrubberKeyDown}
          className={cn(
            "group relative h-4 shrink-0 select-none",
            mediaReady ? "cursor-pointer" : "cursor-not-allowed opacity-50",
            "focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 rounded-full",
          )}
        >
          <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-border" />
          <div
            className="absolute left-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-accent"
            style={{ width: `${fillFraction * 100}%` }}
          />
          <div
            className={cn(
              "absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow-soft transition-transform",
              scrubbing ? "scale-125" : "scale-0 group-hover:scale-100",
            )}
            style={{ left: `${fillFraction * 100}%` }}
          />
          {commentAssetId && <VideoCommentTimeline assetId={commentAssetId} duration={duration} onSeek={seekToTime} />}
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={isPlaying ? "Pause" : "Play"}
              onClick={togglePlay}
              disabled={!mediaReady}
            >
              {isPlaying ? <PauseIcon className="size-5" /> : <PlayIcon className="size-5" />}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={muted ? "Unmute" : "Mute"}
              onClick={toggleMute}
              disabled={!mediaReady}
            >
              {muted ? <SpeakerMutedIcon className="size-5" /> : <SpeakerIcon className="size-5" />}
            </Button>
            <span className="ml-1 text-xs tabular-nums text-text-secondary">
              {formatTimecode(currentTime)} / {formatTimecode(duration)}
            </span>
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
            onClick={toggleFullscreen}
            disabled={!mediaReady}
          >
            {isFullscreen ? <ArrowsPointingInIcon className="size-5" /> : <ArrowsPointingOutIcon className="size-5" />}
          </Button>
        </div>
      </div>

      <SceneStrip
        scenes={scenes}
        projectId={projectId}
        selectedClipId={selectedClipId}
        isFinal={isFinal}
        finalVideoUrl={finalVideoUrl}
        exportStale={exportStale}
        onSelectClip={onSelectClip}
        onSelectFinal={onSelectFinal}
        onUseTake={onUseTake}
        onDeleteTake={onDeleteTake}
      />
    </div>
  );
}
