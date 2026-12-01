/**
 * Deploy asset delivery: make a deploy dir self-contained.
 *
 * `deploy_preview` writes only the HTML into `artifacts/deploys/{id}/`. The
 * images it references live at `{cwd}/images/` (the workspace root), so the
 * deploy dir's `./images/*` paths resolve to nothing and the page renders broken
 * boxes (P1 image-delivery bug). These helpers find the HTML's local asset refs
 * and mirror the real files into the deploy dir, preserving the relative path so
 * `images/hero.png` lands at `{deploy}/images/hero.png`.
 */

import { join } from "node:path";
import { extractLocalAssetRefs } from "@/shared/html-asset-refs.ts";

// Shared with site publishing — the HTML's own references decide what ships.
export { extractLocalAssetRefs };

/**
 * Copy every local asset the HTML references from `fromDir` into `toDir`,
 * preserving relative paths. Missing source files are skipped (an HTML may
 * reference an asset that was never produced). Returns the relative paths copied.
 */
export async function copyReferencedAssets(
  html: string,
  fromDir: string | null | undefined,
  toDir: string,
): Promise<string[]> {
  if (!fromDir) return [];

  const copied: string[] = [];
  for (const ref of extractLocalAssetRefs(html)) {
    const source = Bun.file(join(fromDir, ref));
    if (!(await source.exists())) continue;
    await Bun.write(join(toDir, ref), source);
    copied.push(ref);
  }
  return copied;
}
