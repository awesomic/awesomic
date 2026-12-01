import {
  BookOpen,
  Brush,
  Code2,
  Compass,
  FileText,
  Lightbulb,
  type LucideIcon,
  Megaphone,
  MessageSquareText,
  Palette,
  PenTool,
  Play,
  Rocket,
  Sparkles,
  Wand2,
} from "lucide-react";
import { useState } from "react";
import type { Skill, SkillKind } from "@/api/skills";
import { ExploreStage } from "@/components/explore/detail/ExploreStage";
import {
  galleryMediaUrl,
  galleryPosterImageProps,
  useGalleryVideoPlayback,
} from "@/components/gallery/use-gallery-video-playback";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";

export interface SkillCoverPreview {
  kind: "image" | "video" | "none";
  url: string | null;
  poster: string | null;
}

const NO_COVER: SkillCoverPreview = { kind: "none", url: null, poster: null };
// Clip extensions of the cover upload grammar (`/skills/{id}/cover/{uuid}.{ext}`); every other accepted ext is a still.
const CLIP_EXTENSION = /\.(mp4|webm|mov)$/i;

export function skillCoverPreview(skill: Pick<Skill, "coverUrl" | "coverPosterUrl">): SkillCoverPreview {
  if (!skill.coverUrl) return NO_COVER;
  return {
    kind: CLIP_EXTENSION.test(skill.coverUrl) ? "video" : "image",
    url: skill.coverUrl,
    poster: skill.coverPosterUrl,
  };
}

/** A cover path the browser can load, or null for anything that is not a same-origin media path. */
export function skillCoverSrc(path: string | null): string | null {
  if (!path) return null;
  try {
    return galleryMediaUrl(path);
  } catch {
    return null;
  }
}

function stillOf(preview: SkillCoverPreview): string | null {
  if (preview.kind === "image") return skillCoverSrc(preview.url);
  if (preview.kind === "video") return skillCoverSrc(preview.poster);
  return null;
}

const FALLBACK_ICONS: readonly LucideIcon[] = [
  Sparkles,
  Wand2,
  Lightbulb,
  Rocket,
  Palette,
  PenTool,
  Brush,
  Code2,
  Compass,
  FileText,
  Megaphone,
  BookOpen,
];
const FALLBACK_TONES: readonly string[] = [
  "bg-muted",
  "bg-accent",
  "bg-secondary",
  "bg-card",
  "bg-muted/80",
  "bg-accent/80",
  "bg-secondary/80",
  "bg-card/80",
];

interface SkillFallbackArt {
  Icon: LucideIcon;
  tone: string;
}

/** Stable icon + tone for a cover-less skill, derived from its slug (same slug, same art on every render). */
export function skillFallbackArt(slug: string): SkillFallbackArt {
  let hash = 2166136261;
  for (let index = 0; index < slug.length; index += 1) {
    hash ^= slug.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const Icon = FALLBACK_ICONS[hash % FALLBACK_ICONS.length] ?? Sparkles;
  const tone = FALLBACK_TONES[(hash >>> 8) % FALLBACK_TONES.length] ?? "bg-muted";
  return { Icon, tone };
}

export function SkillCoverThumb({
  kind,
  preview,
  slug,
}: {
  kind: SkillKind;
  preview: SkillCoverPreview;
  /** Seeds the generated fallback art; without it a cover-less thumb shows the plain kind icon. */
  slug?: string;
}) {
  const still = stillOf(preview);
  const [broken, setBroken] = useState<string | null>(null);
  if (still && still !== broken) {
    return (
      <img
        src={still}
        alt=""
        loading="lazy"
        onError={() => setBroken(still)}
        className="size-full rounded-md object-cover"
      />
    );
  }
  if (slug) {
    const { Icon, tone } = skillFallbackArt(slug);
    return (
      <span
        data-testid="skill-fallback-art"
        className={cn("flex size-full items-center justify-center rounded-md text-muted-foreground", tone)}
      >
        {kind === "prompt" ? <MessageSquareText className="size-1/2" /> : <Icon className="size-1/2" />}
      </span>
    );
  }
  return kind === "prompt" ? <MessageSquareText className="size-4" /> : <BookOpen className="size-4" />;
}

/** Detail stage for a skill cover; renders nothing without one so the page keeps its cover-less look. */
export function SkillCoverStage({
  ownerId,
  title,
  preview,
}: {
  ownerId: string;
  title: string;
  preview: SkillCoverPreview;
}) {
  if (preview.kind === "none") return null;
  const still = skillCoverSrc(preview.url);
  return (
    <ExploreStage className="relative">
      {preview.kind === "video" ? (
        <SkillCoverClip ownerId={ownerId} title={title} preview={preview} />
      ) : (
        still && (
          <img {...galleryPosterImageProps(true)} src={still} alt={title} className="h-full w-full object-contain" />
        )
      )}
    </ExploreStage>
  );
}

function SkillCoverClip({ ownerId, title, preview }: { ownerId: string; title: string; preview: SkillCoverPreview }) {
  const playback = useGalleryVideoPlayback(ownerId, preview.url);
  const poster = skillCoverSrc(preview.poster) ?? undefined;
  return (
    <div ref={playback.containerRef} className="absolute inset-0">
      {poster ? (
        <img {...galleryPosterImageProps(true)} src={poster} alt={title} className="h-full w-full object-contain" />
      ) : null}
      <video
        ref={playback.videoRef}
        aria-label={title}
        muted
        loop
        playsInline
        preload="none"
        poster={poster}
        onCanPlay={playback.onCanPlay}
        onPlaying={playback.onPlaying}
        onError={playback.onError}
        className={cn(
          "pointer-events-none absolute inset-0 h-full w-full object-contain opacity-0",
          (playback.videoPlaying || !poster) && "opacity-100",
        )}
      />
      {playback.showPlayPreview ? (
        <div className="absolute inset-x-2 bottom-2 flex items-start">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="gap-1.5 bg-background/90"
            onClick={playback.playExplicitly}
          >
            <Play className="size-3.5" />
            Play preview
          </Button>
        </div>
      ) : null}
    </div>
  );
}
