import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { dirname, extname, relative } from "node:path";
import { checkServerIdentity } from "node:tls";
import { isReservedIp, validateRemoteMcpUrl } from "../security/egress-policy.ts";
import { declaredExternalMediaRefs } from "../shared/html-asset-refs.ts";
import { PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION } from "../sites-publish-bundle/constants.ts";
import type { GalleryPreflightSource } from "./preflight.ts";

const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_MEDIA_COUNT = 16;
const MEDIA_DEADLINE_MS = 15_000;
const SNAPSHOT_DEADLINE_MS = 60_000;
const failure = () => new Error("GALLERY_EXTERNAL_MEDIA_UNAVAILABLE");

export function validateGalleryMediaUrl(raw: string): URL {
  if (!validateRemoteMcpUrl(raw).ok) throw failure();
  const url = new URL(raw);
  if (url.port || raw.length > 4096) throw failure();
  url.hash = "";
  return url;
}

export function validateGalleryMediaBytes(bytes: Uint8Array, extension: string, contentType: string): void {
  const b = Buffer.from(bytes);
  const mime =
    PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION[extension as keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION];
  const valid =
    extension === ".png"
      ? b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : extension === ".jpg" || extension === ".jpeg"
        ? b[0] === 255 && b[1] === 216 && b[2] === 255
        : extension === ".gif"
          ? /GIF8[79]a/.test(b.subarray(0, 6).toString())
          : extension === ".webp"
            ? b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP"
            : extension === ".mp4"
              ? b.length >= 24 &&
                b.subarray(4, 8).toString() === "ftyp" &&
                /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(b.subarray(8, 12).toString())
              : extension === ".webm"
                ? b.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])) &&
                  b.subarray(0, 256).includes(Buffer.from("webm"))
                : false;
  if (!valid || !mime || contentType.split(";")[0]?.trim().toLowerCase() !== mime || b.length > MAX_MEDIA_BYTES)
    throw failure();
}

/** No global agent/proxy/cookies. The validated IP is the actual socket target;
 * Host and standard certificate verification retain the original URL hostname. */
export async function readGalleryPublicMedia(
  raw: string,
  signal: AbortSignal,
  remainingBytes = MAX_MEDIA_BYTES,
): Promise<Uint8Array> {
  const maxBytes = Math.min(MAX_MEDIA_BYTES, remainingBytes);
  if (maxBytes <= 0) throw failure();
  const url = validateGalleryMediaUrl(raw);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        const abort = () => reject(failure());
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        lookup(hostname, { all: true })
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", abort));
      });
  signal.throwIfAborted();
  const pinned = addresses[0];
  if (!pinned || addresses.some(({ address }) => isReservedIp(address))) throw failure();
  const pinnedUrl = new URL(url);
  pinnedUrl.hostname = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  if (pinnedUrl.hostname.replace(/^\[|\]$/g, "") !== pinned.address) throw failure();
  const response = await fetch(pinnedUrl, {
    signal,
    redirect: "error",
    credentials: "omit",
    proxy: "",
    keepalive: false,
    headers: { Host: url.host, Accept: "image/*,video/mp4,video/webm", "Accept-Encoding": "identity" },
    // Bun's node:https shim does not reliably forward TLS identity options.
    // Native fetch invokes the standard hostname verifier; chain validation stays on.
    tls: {
      rejectUnauthorized: true,
      // The socket goes to the pinned IP; Cloudflare-style front doors refuse a
      // handshake that does not name the site.
      ...(isIP(hostname) ? {} : { serverName: hostname }),
      checkServerIdentity: (_host: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
        checkServerIdentity(hostname, certificate),
    },
  });
  const reader = response.body?.getReader();
  try {
    if (
      response.status !== 200 ||
      !reader ||
      (response.headers.get("content-encoding") && response.headers.get("content-encoding") !== "identity") ||
      Number(response.headers.get("content-length") ?? 0) > maxBytes
    )
      throw failure();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > maxBytes) throw failure();
      chunks.push(chunk.value);
    }
    const bytes = Buffer.concat(chunks);
    validateGalleryMediaBytes(bytes, extname(url.pathname).toLowerCase(), response.headers.get("content-type") ?? "");
    return bytes;
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

/** Overlay, never edit source or an existing immutable publish. The ordinary
 * materializer hashes rewritten documents and media together in one manifest. */
export async function snapshotGalleryMedia(
  source: GalleryPreflightSource,
  files: readonly string[],
  readMedia = readGalleryPublicMedia,
): Promise<{ source: GalleryPreflightSource; files: string[] }> {
  const overlay = new Map<string, Uint8Array>();
  const downloaded = new Map<string, string>();
  let total = 0;
  const snapshotSignal = AbortSignal.timeout(SNAPSHOT_DEADLINE_MS);
  for (const path of files) {
    if (![".html", ".htm", ".css"].includes(extname(path))) continue;
    const bytes = await source.readBytes(path);
    if (!bytes) continue; // Ordinary materialize owns vanished-file rejection.
    let text = new TextDecoder().decode(bytes);
    const refs = declaredExternalMediaRefs(text, extname(path) === ".css");
    for (const ref of refs) {
      const url = validateGalleryMediaUrl(ref.url);
      let mediaPath = downloaded.get(url.href);
      if (!mediaPath) {
        if (downloaded.size >= MAX_MEDIA_COUNT) throw failure();
        const signal = AbortSignal.any([snapshotSignal, AbortSignal.timeout(MEDIA_DEADLINE_MS)]);
        const media = await readMedia(url.href, signal, MAX_TOTAL_BYTES - total);
        signal.throwIfAborted();
        total += media.length;
        if (!media.length || media.length > MAX_MEDIA_BYTES || total > MAX_TOTAL_BYTES) throw failure();
        mediaPath = `gallery-media/${createHash("sha256").update(media).digest("hex")}${extname(url.pathname).toLowerCase()}`;
        if (await source.exists(mediaPath)) throw failure();
        overlay.set(mediaPath, media);
        downloaded.set(url.href, mediaPath);
      }
      text =
        text.slice(0, ref.start) + relative(dirname(path), mediaPath) + new URL(ref.url).hash + text.slice(ref.end);
    }
    if (refs.length) overlay.set(path, new TextEncoder().encode(text));
  }
  return {
    files: [...new Set([...files, ...overlay.keys()])].sort(),
    source: {
      readBytes: async (path) => overlay.get(path) ?? source.readBytes(path),
      readText: async (path) =>
        overlay.has(path) ? new TextDecoder().decode(overlay.get(path)) : source.readText(path),
      exists: async (path) => overlay.has(path) || source.exists(path),
    },
  };
}
