import { FileCode, FileText, Film, Image, type LucideIcon, Presentation, Table } from "lucide-react";
import type { CSSProperties } from "react";

export type PreviewContentKind = "document" | "image" | "data" | "presentation" | "code" | "video";

/* Brand surface values mirror the homepage system (DESIGN.md § Canonical Source):
 * white canvas, the #ECECEE dotted grid, the hero AI gradient as a soft blurred accent,
 * and light tiles with #E5E7EB borders. Inline styles on purpose — the placeholder
 * stays light-first even in dark mode, matching real (light) artifact screenshots. */
const CANVAS_STYLE: CSSProperties = {
  backgroundColor: "#FFFFFF",
  backgroundImage: "radial-gradient(circle, #ECECEE 1px, transparent 1px)",
  backgroundSize: "16px 16px",
};

const BRAND_GRADIENT = "linear-gradient(180deg, #7EA2D4 0%, #9696D3 50%, #FD9B82 100%)";

const TILE_STYLE: CSSProperties = {
  backgroundColor: "#FFFFFF",
  border: "1px solid #E5E7EB",
  color: "#09090B",
  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.06), 0 4px 12px rgba(0, 0, 0, 0.04)",
};

export interface PlaceholderOrb {
  top: string;
  left: string;
}

const ORB_PLACEMENTS: readonly PlaceholderOrb[] = [
  { top: "-55%", left: "-30%" },
  { top: "-55%", left: "45%" },
  { top: "45%", left: "-30%" },
  { top: "45%", left: "45%" },
  { top: "-62%", left: "8%" },
  { top: "52%", left: "8%" },
] as const;

const CONTENT_KIND_ICONS: Record<PreviewContentKind, LucideIcon> = {
  document: FileText,
  image: Image,
  data: Table,
  presentation: Presentation,
  code: FileCode,
  video: Film,
};

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function placeholderOrbFor(seed: string): PlaceholderOrb {
  const orb = ORB_PLACEMENTS[hashSeed(seed) % ORB_PLACEMENTS.length];
  if (!orb) throw new Error("placeholder orb placement missing");
  return orb;
}

export function previewContentKindIcon(kind: string | null | undefined): LucideIcon {
  switch (kind) {
    case "image":
      return CONTENT_KIND_ICONS.image;
    case "data":
      return CONTENT_KIND_ICONS.data;
    case "presentation":
      return CONTENT_KIND_ICONS.presentation;
    case "code":
      return CONTENT_KIND_ICONS.code;
    case "video":
      return CONTENT_KIND_ICONS.video;
    default:
      return CONTENT_KIND_ICONS.document;
  }
}

export function BrandedPreviewPlaceholder({
  seed,
  contentKinds = [],
  compact = false,
  className,
}: {
  seed: string;
  contentKinds?: readonly string[] | undefined;
  compact?: boolean;
  className?: string | undefined;
}) {
  const orb = placeholderOrbFor(seed);
  const kinds = contentKinds.length > 0 ? Array.from(new Set(contentKinds)).slice(0, 2) : ["document"];

  return (
    <div
      data-testid="branded-preview-placeholder"
      data-orb={`${orb.top}:${orb.left}`}
      className={`absolute inset-0 overflow-hidden ${className ?? ""}`}
      style={CANVAS_STYLE}
    >
      <div
        aria-hidden
        className="absolute aspect-square rounded-full"
        style={{
          top: orb.top,
          left: orb.left,
          width: "85%",
          background: BRAND_GRADIENT,
          filter: compact ? "blur(9px)" : "blur(28px)",
          opacity: 0.5,
        }}
      />
      <div className={`absolute inset-0 flex items-center justify-center ${compact ? "gap-1" : "gap-2"}`}>
        {kinds.map((kind) => {
          const Icon = previewContentKindIcon(kind);
          return (
            <span
              key={kind}
              className={`flex items-center justify-center ${compact ? "size-6 rounded-md" : "size-10 rounded-lg"}`}
              style={TILE_STYLE}
            >
              <Icon aria-hidden className={compact ? "size-3.5" : "size-5"} strokeWidth={1.75} />
            </span>
          );
        })}
      </div>
    </div>
  );
}
