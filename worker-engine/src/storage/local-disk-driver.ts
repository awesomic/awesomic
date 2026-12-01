/**
 * Local-disk storage driver — writes under `PROJECTS_STORAGE_ROOT` using the
 * `teams/{team_id}/projects/{project_id}/files/{file_id}/v{n}{ext}` key
 * scheme (`storage/keys.ts`).
 *
 * v1 choice per FINAL-PLAN §3.2: server-proxy uploads only. Routes stream
 * bytes through the backend via `put()` + `getStream()`. If v1.5 switches
 * to direct S3 PUT / presigned GET, add those methods back to the driver
 * interface and wire a `/api/files/by-key` verifier route at the same time.
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { pipeline, Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { nodeReadableToWeb } from "@/shared/node-readable-to-web.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "./driver.ts";

const pipelineAsync = promisify(pipeline);

export interface LocalDiskDriverConfig {
  /** Absolute path to the storage root. All keys resolve underneath this. */
  root: string;
}

export class LocalDiskDriver implements StorageDriver {
  readonly kind = "local" as const;

  constructor(private readonly config: LocalDiskDriverConfig) {}

  async put(key: string, stream: ReadableStream, opts: PutOptions): Promise<PutResult> {
    const abs = this.resolveKey(key);
    await mkdir(dirname(abs), { recursive: true });

    // Stream-pipe to a temp path then atomic-rename: a crash mid-upload
    // can't leave a half-written blob at the final path. Buffering the
    // whole body in RAM (Codex /review P2 — 2026-04-22) hit OOM at
    // concurrent large uploads × N; piping through a hash-tap keeps
    // memory ~64KB regardless of file size.
    const tmpAbs = `${abs}.tmp-${crypto.randomUUID()}`;
    const hasher = createHash("sha256");
    // `sizeBytes` comes from the caller-signed upload-init envelope.
    // Enforce it here so a client that advertised 1KB at init can't PUT
    // a 10GB stream and fill the disk (the checksum check at upload-
    // complete fires too late — disk is already full).
    const maxBytes = opts.sizeBytes > 0 ? opts.sizeBytes : Number.POSITIVE_INFINITY;
    let written = 0;

    const nodeStream = Readable.fromWeb(stream as unknown as NodeReadableStream);
    const hashTap = new Transform({
      transform(chunk, _enc, cb) {
        const buf = chunk instanceof Buffer ? chunk : Buffer.from(chunk as ArrayBufferLike);
        written += buf.byteLength;
        if (written > maxBytes) {
          cb(new Error(`upload exceeds declared size_bytes (${maxBytes})`));
          return;
        }
        hasher.update(buf);
        cb(null, buf);
      },
    });
    const fileSink = createWriteStream(tmpAbs);
    try {
      await pipelineAsync(nodeStream, hashTap, fileSink);
    } catch (err) {
      // Best-effort cleanup of the orphan temp file.
      await unlink(tmpAbs).catch(() => undefined);
      throw err;
    }
    await rename(tmpAbs, abs);
    return { etag: hasher.digest("hex") };
  }

  async getStream(key: string, range?: Range): Promise<ReadableStream> {
    const abs = this.resolveKey(key);
    if (range) {
      const stream = createReadStream(abs, {
        start: range.start,
        ...(range.end !== undefined ? { end: range.end } : {}),
      });
      return nodeReadableToWeb(stream) as unknown as ReadableStream;
    }
    return Bun.file(abs).stream();
  }

  async head(key: string): Promise<HeadResult | null> {
    const abs = this.resolveKey(key);
    try {
      const s = await stat(abs);
      // ETag MUST be the real content SHA-256 — assembly verification
      // compares the computed digest against this field to gate integrity.
      // Returning a stat-derived hash there
      // breaks every happy-path upload (Codex /review, P1 — 2026-04-22).
      // S3 returns a content-addressable strong-match ETag; LocalDisk
      // re-hashes the file. Cost: one full-file stream read on each head() call.
      const file = Bun.file(abs);
      const hasher = createHash("sha256");
      const stream = file.stream();
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
      }
      const etag = hasher.digest("hex");
      return { size: s.size, etag, contentType: "application/octet-stream" };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const abs = this.resolveKey(key);
    try {
      await unlink(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async copy(srcKey: string, dstKey: string): Promise<void> {
    const srcAbs = this.resolveKey(srcKey);
    const dstAbs = this.resolveKey(dstKey);
    await mkdir(dirname(dstAbs), { recursive: true });
    const data = await Bun.file(srcAbs).arrayBuffer();
    await Bun.write(dstAbs, data);
  }

  /**
   * Path-traversal guard: resolves `key` under `root`. Rejects keys that
   * escape the root or contain suspicious segments. Matches the intent of
   * `artifact-editor.ts`'s `realpath.startsWith(allowed_root)` check.
   */
  private resolveKey(key: string): string {
    if (key.includes("\0")) throw new Error("invalid key: null byte");
    const normalized = normalize(key);
    if (normalized.startsWith("..") || normalized.startsWith("/")) {
      throw new Error(`invalid key: ${key}`);
    }
    const root = resolve(this.config.root);
    const abs = resolve(join(root, normalized));
    const rel = relative(root, abs);
    if (rel.startsWith("..") || rel.startsWith("/")) {
      throw new Error(`invalid key: escapes storage root (${key})`);
    }
    return abs;
  }
}
