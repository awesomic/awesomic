/**
 * FolderHeuristicPreview — shows the inferred (asset_class, reuse_policy)
 * for a freshly-uploaded file based on its parent folder name. Spec §2.3
 * default folder mapping; user can override via FileSemanticsControls
 * before commit.
 *
 * Pure: heuristic logic lives in `inferFolderHeuristic` so it stays unit
 * testable and matches backend `classifyByFolderName` behaviour.
 */

import { Badge, Button } from "../ui";
import { FileSemanticsControls } from "./FileSemanticsControls";
import { assetClassLabel, reusePolicyLabel } from "./labels";
import type { AssetAuthority, AssetClass, ReusePolicy } from "./types";

interface FolderHeuristic {
  assetClass: AssetClass;
  authority: AssetAuthority;
  reusePolicy: ReusePolicy;
  matchedFolder: string | null;
}

interface Props {
  fileName: string;
  parentFolderName: string | null;
  /** Optional user overrides applied on top of the heuristic. */
  override: Partial<FolderHeuristic>;
  onOverrideChange: (
    patch: Partial<{ assetClass: AssetClass; authority: AssetAuthority; reusePolicy: ReusePolicy }>,
  ) => void;
  onConfirm: () => void;
  disabled?: boolean;
}

export function FolderHeuristicPreview({
  fileName,
  parentFolderName,
  override,
  onOverrideChange,
  onConfirm,
  disabled,
}: Props) {
  const heuristic = inferFolderHeuristic(parentFolderName);
  const effective: FolderHeuristic = {
    assetClass: override.assetClass ?? heuristic.assetClass,
    authority: override.authority ?? heuristic.authority,
    reusePolicy: override.reusePolicy ?? heuristic.reusePolicy,
    matchedFolder: heuristic.matchedFolder,
  };
  const isOverridden =
    override.assetClass !== undefined || override.authority !== undefined || override.reusePolicy !== undefined;

  return (
    <div className="flex flex-col gap-3 p-3 rounded-md border border-border bg-card">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-foreground font-medium truncate" title={fileName}>
          {fileName}
        </span>
        <Badge variant={isOverridden ? "info" : "neutral"} size="sm">
          {isOverridden ? "Overridden" : heuristic.matchedFolder ? `From ${heuristic.matchedFolder}/` : "Default"}
        </Badge>
      </div>

      <p className="text-xs text-muted-foreground">
        Inferred as <strong>{assetClassLabel(effective.assetClass)}</strong> with policy{" "}
        <strong>{reusePolicyLabel(effective.reusePolicy)}</strong>. Adjust below if needed.
      </p>

      <FileSemanticsControls
        assetClass={effective.assetClass}
        authority={effective.authority}
        reusePolicy={effective.reusePolicy}
        onChange={onOverrideChange}
        disabled={disabled ?? false}
      />

      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={onConfirm} disabled={disabled}>
          Confirm classification
        </Button>
      </div>
    </div>
  );
}

const FOLDER_DEFAULTS: Array<{
  match: RegExp;
  matchedFolder: string;
  assetClass: AssetClass;
  authority: AssetAuthority;
  reusePolicy: ReusePolicy;
}> = [
  {
    match: /^logos?$/i,
    matchedFolder: "Logo",
    assetClass: "logo",
    authority: "strict_reuse",
    reusePolicy: "strict_reuse",
  },
  { match: /^fonts?$/i, matchedFolder: "Fonts", assetClass: "font", authority: "canonical", reusePolicy: "reusable" },
  {
    match: /^colou?rs?$/i,
    matchedFolder: "Colors",
    assetClass: "color_palette",
    authority: "canonical",
    reusePolicy: "reusable",
  },
  {
    match: /^bg[\s_-]?images?$/i,
    matchedFolder: "BG Images",
    assetClass: "background_image",
    authority: "reference_only",
    reusePolicy: "reference_only",
  },
  {
    match: /^banners?$/i,
    matchedFolder: "Banners",
    assetClass: "banner",
    authority: "reference_only",
    reusePolicy: "reference_only",
  },
  {
    match: /^graphics?$/i,
    matchedFolder: "Graphics",
    assetClass: "graphic",
    authority: "inspiration",
    reusePolicy: "ask_first",
  },
];

/**
 * Pure folder-name heuristic. Mirrors backend
 * `classifyByFolderName` in `worker-engine/src/tools/mcp-project-files.ts`.
 * Default fallback: `(other, inspiration, ask_first)`.
 */
export function inferFolderHeuristic(parentFolderName: string | null): FolderHeuristic {
  if (parentFolderName) {
    for (const rule of FOLDER_DEFAULTS) {
      if (rule.match.test(parentFolderName)) {
        return {
          assetClass: rule.assetClass,
          authority: rule.authority,
          reusePolicy: rule.reusePolicy,
          matchedFolder: rule.matchedFolder,
        };
      }
    }
  }
  return { assetClass: "other", authority: "inspiration", reusePolicy: "ask_first", matchedFolder: null };
}
