/**
 * ConsistencyBundleViewer — renders the manifest of a published
 * consistency-asset version (Feature 09 §2.7 / API §2.8).
 *
 * Reads camelCase shape from `api/consistency-assets.ts` (the snake↔camel
 * conversion happens in `api/client.ts`). The manifest itself is open-shape
 * `Record<string, unknown>` per spec §2.7 — backend never freezes it because
 * different bundle types ship different file lists. We render it as a
 * navigable tree without imposing structure.
 */

import type { ConsistencyAssetVersion } from "../../api/consistency-assets";
import { Badge, Card, CardContent } from "../ui";

interface Props {
  version: ConsistencyAssetVersion;
}

export function ConsistencyBundleViewer({ version }: Props) {
  const fileCount = countManifestFiles(version.manifest);

  return (
    <div className="flex flex-col gap-3">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium text-foreground">v{version.versionNumber}</span>
          {version.checksumSha256 && (
            <code className="text-xs text-muted-foreground font-mono" title={version.checksumSha256}>
              {version.checksumSha256.slice(0, 8)}…
            </code>
          )}
        </div>
        <Badge variant="info" size="sm">
          {fileCount} file{fileCount === 1 ? "" : "s"}
        </Badge>
      </header>

      <Card size="sm">
        <CardContent className="overflow-x-auto">
          <ManifestTree node={version.manifest} depth={0} />
        </CardContent>
      </Card>

      {!version.designMdFileId && !version.manifestFileId && !version.bundleFolderId && (
        <p className="text-xs text-muted-foreground italic">
          No source files attached. The bundle was created with manifest-only metadata.
        </p>
      )}
    </div>
  );
}

/**
 * Recursive tree renderer. Caps depth at 6 so a malformed manifest can't
 * stack-overflow the renderer (a bundle nested deeper than 6 is almost
 * certainly mis-classified, not legitimate).
 */
function ManifestTree({ node, depth }: { node: unknown; depth: number }) {
  if (depth > 6) {
    return <span className="text-xs text-muted-foreground italic">…</span>;
  }
  if (node === null || node === undefined) {
    return <span className="text-xs text-muted-foreground">null</span>;
  }
  if (typeof node === "string") {
    return <span className="text-xs text-foreground font-mono break-all">{node}</span>;
  }
  if (typeof node === "number" || typeof node === "boolean") {
    return <span className="text-xs text-muted-foreground tabular-nums">{String(node)}</span>;
  }
  if (Array.isArray(node)) {
    if (node.length === 0) {
      return <span className="text-xs text-muted-foreground">[]</span>;
    }
    return (
      <ul className="flex flex-col gap-0.5 pl-3 border-l border-border">
        {node.map((item, idx) => (
          <li key={idx} className="flex items-start gap-2">
            <span className="text-xs text-muted-foreground tabular-nums">{idx}</span>
            <ManifestTree node={item} depth={depth + 1} />
          </li>
        ))}
      </ul>
    );
  }
  if (typeof node === "object") {
    const entries = Object.entries(node as Record<string, unknown>);
    if (entries.length === 0) {
      return <span className="text-xs text-muted-foreground">{`{}`}</span>;
    }
    return (
      <ul className="flex flex-col gap-0.5 pl-3 border-l border-border">
        {entries.map(([key, value]) => (
          <li key={key} className="flex items-start gap-2">
            <span className="text-xs text-muted-foreground font-medium shrink-0">{key}:</span>
            <div className="min-w-0">
              <ManifestTree node={value} depth={depth + 1} />
            </div>
          </li>
        ))}
      </ul>
    );
  }
  return null;
}

/**
 * Count "file-shaped" entries — strings or objects with a `path`/`file_path`
 * key — anywhere in the manifest. Bounded depth (6) for the same safety as
 * the renderer.
 */
export function countManifestFiles(manifest: unknown, depth = 0): number {
  if (depth > 6 || manifest == null) return 0;
  if (typeof manifest === "string") return 1;
  if (Array.isArray(manifest)) {
    return manifest.reduce<number>((acc, item) => acc + countManifestFiles(item, depth + 1), 0);
  }
  if (typeof manifest === "object") {
    const entries = Object.entries(manifest as Record<string, unknown>);
    const isFileShape = entries.some(([k]) => k === "path" || k === "file_path" || k === "filePath");
    if (isFileShape) return 1;
    return entries.reduce<number>((acc, [, value]) => acc + countManifestFiles(value, depth + 1), 0);
  }
  return 0;
}
