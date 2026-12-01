import type { PresentationFormat } from "../api/types";

export type { PresentationFormat };

/** Arbitrary page slug decided at brief time, e.g. "donate" or "volunteer". */
export type PageSlug = string;

export interface ManifestPage {
  slug: PageSlug;
  title: string;
  /** Relative path from artifacts/{runId}/, e.g. "ui_design_p_about/index.html". */
  path: string;
  status: "ready" | "missing";
}

export interface ManifestSlide {
  /** 1-based slide index. */
  index: number;
  title: string;
  /** Relative path from artifacts/{runId}/; empty when status is not "ready". */
  path: string;
  status: "ready" | "pending" | "missing";
}

export type ArtifactType = "landing_page" | "site" | "presentation";
export type PresentationAspectRatio = "16:9" | "9:16";

export interface SiteManifest {
  runId: string;
  phase: string | null;
  pages: ManifestPage[];
  artifactType?: ArtifactType;
  slides?: ManifestSlide[];
  aspectRatio?: PresentationAspectRatio;
  expectedSlideCount?: number;
  presentationFormat?: PresentationFormat;
}
