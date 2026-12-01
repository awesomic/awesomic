import { WorkerError } from "@/shared/index.ts";

export const AMBIGUOUS_SITE_ASSETS_ERROR_CODE = "AMBIGUOUS_SITE_ASSETS";

/** One address that different files claim, and the project files (or pages) claiming it. */
export interface SitePublishAddressConflict {
  path: string;
  claimants: readonly string[];
}

/** Conflicts, and claimants per conflict, spelled out in the message; the rest are counted, so one broken build cannot flood the agent's context. */
const DESCRIBED_LIMIT = 5;

function describeConflict({ path, claimants }: SitePublishAddressConflict): string {
  const distinct = [...new Set(claimants)];
  // Two rows at one saved path: the workspace shows one file, Files holds two,
  // so neither rewriting nor deleting the workspace file clears it.
  if (distinct.length < 2) {
    return `${path} is saved more than once in Files, with different content: delete the extra copy in Files, since the workspace shows only one.`;
  }
  const named = distinct.slice(0, DESCRIBED_LIMIT);
  const more = distinct.length - named.length;
  const last = more > 0 ? `${more} more` : named.pop();
  return `${path} is claimed by ${named.join(", ")} and ${last}.`;
}

/**
 * The first line stays `ambiguous_assets: [...]`: `site_publishes.error` keeps
 * the message and `classifySitePublishFailure` counts the addresses from that
 * line. The lines below are for whoever has to fix it, usually the agent: which
 * files collide, and what to do about it.
 */
function ambiguousAssetsMessage(conflicts: readonly SitePublishAddressConflict[]): string {
  const described = conflicts.slice(0, DESCRIBED_LIMIT).map(describeConflict);
  const more = conflicts.length - described.length;
  return [
    `ambiguous_assets: ${JSON.stringify(conflicts.map((conflict) => conflict.path))}`,
    ...described,
    ...(more > 0
      ? [more === 1 ? "1 more address collides the same way." : `${more} more addresses collide the same way.`]
      : []),
    "Each address must come from one file: remove, rename or move the extra file or page, then publish again.",
  ].join("\n");
}

export class AmbiguousSitePublishAssetsError extends WorkerError {
  public readonly ambiguous_assets: string[];

  constructor(conflicts: readonly SitePublishAddressConflict[]) {
    const sorted = [...conflicts].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    super(ambiguousAssetsMessage(sorted), AMBIGUOUS_SITE_ASSETS_ERROR_CODE, 409);
    this.name = "AmbiguousSitePublishAssetsError";
    this.ambiguous_assets = sorted.map((conflict) => conflict.path);
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), ambiguous_assets: this.ambiguous_assets };
  }
}
