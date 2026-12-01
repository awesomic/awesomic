import type { GalleryStorage } from "@/api/routes/gallery-upload.ts";
import type { Range } from "@/storage/driver.ts";

/** In-memory gallery storage that rejects a body larger than its declared size, like the real drivers. */
export class MemoryGalleryStorage implements GalleryStorage {
  readonly objects = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];

  async put(key: string, stream: ReadableStream, opts: { sizeBytes: number }): Promise<{ etag: string }> {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes.byteLength > opts.sizeBytes) throw new Error(`upload exceeds declared size_bytes (${opts.sizeBytes})`);
    this.objects.set(key, bytes);
    return { etag: "etag" };
  }

  async getStream(key: string, range?: Range): Promise<ReadableStream> {
    const bytes = this.objects.get(key) ?? new Uint8Array();
    const slice = range ? bytes.slice(range.start, range.end === undefined ? undefined : range.end + 1) : bytes;
    return new Blob([Uint8Array.from(slice)]).stream();
  }

  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.byteLength, etag: `etag-${bytes.byteLength}`, contentType: "" } : null;
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}
