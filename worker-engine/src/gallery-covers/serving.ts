import { parseByteRange } from "@/api/lib/http-range.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { parseGalleryCoverPublicPath, validateGalleryCoverStorageOwnership } from "./storage.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";

export async function serveGalleryCover(args: {
  req: Request;
  relPath: string;
  pool: Pick<PgPool, "query">;
  storage: StorageDriver;
}): Promise<Response | null> {
  const parsed = parseGalleryCoverPublicPath(args.relPath);
  if (!parsed)
    return args.relPath === "gallery-covers" || args.relPath.startsWith("gallery-covers/") ? notFound() : null;
  const result = await args.pool.query<{
    storage_key: string;
    bytes: number | string;
    sha256: string;
    source_publish_id: string;
    manifest_hash: string;
    render_spec_version: string;
  }>(
    `SELECT CASE WHEN $2 = 'video' THEN r.video_storage_key ELSE r.poster_storage_key END AS storage_key,
            CASE WHEN $2 = 'video' THEN r.video_bytes ELSE r.poster_bytes END AS bytes,
            CASE WHEN $2 = 'video' THEN r.video_sha256 ELSE r.poster_sha256 END AS sha256,
            r.source_publish_id, r.manifest_hash, r.render_spec_version
       FROM gallery_cover_renders r
       JOIN gallery_items gi ON gi.id = r.gallery_item_id
       JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
      WHERE r.id = $1 AND r.status = 'ready' AND gi.active_cover_render_id = r.id
        AND gi.is_published = TRUE AND gi.status = 'approved'
        AND r.source_publish_id = gp.id AND gp.gallery_item_id = gi.id
        AND gp.status = 'ready' AND gp.manifest_hash = r.manifest_hash
      LIMIT 1`,
    [parsed.renderId, parsed.kind],
  );
  const row = result.rows[0];
  if (!row?.storage_key || !row.sha256) return notFound();
  const size = Number(row.bytes);
  if (!Number.isSafeInteger(size) || size <= 0) return notFound();
  try {
    validateGalleryCoverStorageOwnership({
      key: row.storage_key,
      renderId: parsed.renderId,
      sourcePublishId: row.source_publish_id,
      manifestHash: row.manifest_hash,
      renderSpecVersion: row.render_spec_version,
      digest: row.sha256,
      kind: parsed.kind,
    });
  } catch {
    return notFound();
  }
  const contentType = parsed.kind === "video" ? "video/mp4" : "image/jpeg";
  try {
    const object = await args.storage.head(row.storage_key);
    if (!object || object.size !== size || object.etag !== row.sha256) return notFound();
  } catch {
    return notFound();
  }
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": IMMUTABLE,
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    ETag: `"sha256-${row.sha256}"`,
  });
  const range = args.req.headers.get("Range");
  if (range) {
    const parsedRange = parseByteRange(range, size);
    if (!parsedRange) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const { start, end } = parsedRange;
    headers.set("Content-Length", String(end - start + 1));
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    return new Response(
      args.req.method === "HEAD" ? null : await args.storage.getStream(row.storage_key, { start, end }),
      { status: 206, headers },
    );
  }
  headers.set("Content-Length", String(size));
  return new Response(args.req.method === "HEAD" ? null : await args.storage.getStream(row.storage_key), {
    status: 200,
    headers,
  });
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}
