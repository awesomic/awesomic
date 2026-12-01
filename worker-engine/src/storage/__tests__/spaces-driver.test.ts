import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PutOptions } from "../driver.ts";
import { LocalDiskDriver } from "../local-disk-driver.ts";
import {
  SHA256_METADATA_HEADER,
  SPACES_REQUEST_TIMEOUT_MS,
  SpacesDriver,
  type SpacesDriverConfig,
  type SpacesS3Client,
  type SpacesS3File,
  type SpacesS3Writer,
} from "../spaces-driver.ts";

function makeStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
}

async function readText(stream: ReadableStream): Promise<string> {
  return await new Response(stream).text();
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface FakeObject {
  bytes: Uint8Array;
  contentType: string;
  metadata: Record<string, string>;
}

class FakeS3Writer implements SpacesS3Writer {
  readonly chunks: Uint8Array[] = [];
  closed = false;

  constructor(
    private readonly client: FakeS3Client,
    private readonly key: string,
    private readonly options: Record<string, unknown>,
  ) {}

  write(chunk: string | Uint8Array): number {
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
    this.chunks.push(bytes);
    return bytes.byteLength;
  }

  async flush(): Promise<void> {}

  async end(): Promise<void> {
    this.closed = true;
    this.client.objects.set(this.key, {
      bytes: concat(this.chunks),
      contentType: String(this.options.type ?? "application/octet-stream"),
      metadata: { ...((this.options.metadata as Record<string, string> | undefined) ?? {}) },
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeS3File implements SpacesS3File {
  constructor(
    private readonly client: FakeS3Client,
    private readonly key: string,
    private readonly start?: number,
    private readonly end?: number,
  ) {}

  writer(options?: Record<string, unknown>): SpacesS3Writer {
    const writer = new FakeS3Writer(this.client, this.key, options ?? {});
    this.client.writerOptions.push({ key: this.key, options: options ?? {}, writer });
    return writer;
  }

  slice(start?: number, end?: number): SpacesS3File {
    return new FakeS3File(this.client, this.key, start, end);
  }

  stream(): ReadableStream<Uint8Array> {
    const object = this.client.objects.get(this.key);
    if (!object) return makeStream(new Uint8Array());
    return makeStream(object.bytes.slice(this.start ?? 0, this.end));
  }
}

class FakeS3Client implements SpacesS3Client {
  readonly objects = new Map<string, FakeObject>();
  readonly fileCalls: string[] = [];
  readonly deleteCalls: string[] = [];
  readonly writerOptions: Array<{ key: string; options: Record<string, unknown>; writer: FakeS3Writer }> = [];

  file(path: string): SpacesS3File {
    this.fileCalls.push(path);
    return new FakeS3File(this, path);
  }

  async delete(path: string): Promise<void> {
    this.deleteCalls.push(path);
    if (!this.objects.delete(path)) {
      const err = new Error("missing");
      Object.assign(err, { status: 404, code: "NoSuchKey" });
      throw err;
    }
  }
}

function fakeSpacesConfig(): SpacesDriverConfig {
  return {
    endpoint: "https://nyc3.spaces.example.test",
    bucket: "studio-project-files",
    region: "nyc3",
    accessKeyId: "spaces-access-key",
    secretAccessKey: "spaces-secret-key",
  };
}

function fakeDriver(client = new FakeS3Client()): { driver: SpacesDriver; client: FakeS3Client; requests: Request[] } {
  const requests: Request[] = [];
  const driver = new SpacesDriver(fakeSpacesConfig(), {
    client,
    request: async (request) => {
      requests.push(request);
      const url = new URL(request.url);
      const key = decodeURIComponent(url.pathname.replace(/^\/studio-project-files\//, ""));

      if (request.method === "HEAD") {
        const object = client.objects.get(key);
        if (!object) return new Response(null, { status: 404 });
        const headers = new Headers({
          "content-length": String(object.bytes.byteLength),
          "content-type": object.contentType,
          etag: '"raw-s3-etag-must-not-leak"',
        });
        for (const [name, value] of Object.entries(object.metadata)) {
          headers.set(`x-amz-meta-${name}`, value);
        }
        return new Response(null, { status: 200, headers });
      }

      if (request.method === "PUT" && request.headers.has("x-amz-copy-source")) {
        const source = decodeURIComponent(request.headers.get("x-amz-copy-source") ?? "").replace(
          /^\/studio-project-files\//,
          "",
        );
        const object = client.objects.get(source);
        if (!object) return new Response(null, { status: 404 });
        const directive = request.headers.get("x-amz-metadata-directive");
        const metadata =
          directive === "REPLACE"
            ? { sha256: request.headers.get(SHA256_METADATA_HEADER) ?? "" }
            : { ...object.metadata };
        client.objects.set(key, {
          bytes: object.bytes,
          contentType: request.headers.get("content-type") ?? object.contentType,
          metadata,
        });
        return new Response(null, { status: 200 });
      }

      return new Response(null, { status: 500 });
    },
  });
  return { driver, client, requests };
}

function putOptions(bytes: Uint8Array, contentType = "text/plain"): PutOptions {
  return { contentType, sizeBytes: bytes.byteLength };
}

describe("SpacesDriver", () => {
  let localRoot: string;
  let localDriver: LocalDiskDriver;

  beforeAll(async () => {
    localRoot = await mkdtemp(join(tmpdir(), "somic-spaces-parity-"));
    await mkdir(localRoot, { recursive: true });
    localDriver = new LocalDiskDriver({ root: localRoot });
  });

  afterAll(async () => {
    await rm(localRoot, { recursive: true, force: true });
  });

  test("put writes privately, stores sha256 metadata, and head returns sha256 not raw S3 ETag", async () => {
    const { driver, client, requests } = fakeDriver();
    const data = new TextEncoder().encode("hello spaces");
    const expectedSha = sha256Hex(data);

    const put = await driver.put("teams/t/projects/p/files/f/v1.txt", makeStream(data), putOptions(data));
    const head = await driver.head("teams/t/projects/p/files/f/v1.txt");

    expect(put.etag).toBe(expectedSha);
    expect(head).toEqual({ size: data.byteLength, etag: expectedSha, contentType: "text/plain" });
    expect(client.writerOptions[0]?.options).toMatchObject({ acl: "private", type: "text/plain" });
    expect(client.objects.get("teams/t/projects/p/files/f/v1.txt")?.metadata.sha256).toBe(expectedSha);
    expect(head?.etag).not.toBe('"raw-s3-etag-must-not-leak"');
    expect(requests.some((request) => request.method === "PUT" && request.headers.has("x-amz-copy-source"))).toBe(true);
  });

  test("head falls back to streaming sha256 when metadata is missing", async () => {
    const client = new FakeS3Client();
    const { driver } = fakeDriver(client);
    const data = new TextEncoder().encode("foreign writer");
    client.objects.set("teams/t/projects/p/files/foreign/v1.txt", {
      bytes: data,
      contentType: "text/plain",
      metadata: {},
    });

    const head = await driver.head("teams/t/projects/p/files/foreign/v1.txt");

    expect(head).toEqual({ size: data.byteLength, etag: sha256Hex(data), contentType: "text/plain" });
  });

  test("getStream range semantics match LocalDiskDriver", async () => {
    const { driver } = fakeDriver();
    const data = new TextEncoder().encode("0123456789");
    const key = "teams/t/projects/p/files/range/v1.txt";
    await localDriver.put(key, makeStream(data), putOptions(data));
    await driver.put(key, makeStream(data), putOptions(data));

    expect(await readText(await driver.getStream(key, { start: 2, end: 5 }))).toBe(
      await readText(await localDriver.getStream(key, { start: 2, end: 5 })),
    );
    expect(await readText(await driver.getStream(key, { start: 6 }))).toBe(
      await readText(await localDriver.getStream(key, { start: 6 })),
    );
  });

  test("put/head etag contract matches LocalDiskDriver sha256", async () => {
    const { driver } = fakeDriver();
    const data = new TextEncoder().encode("same bytes, same etag");
    const key = "teams/t/projects/p/files/etag/v1.txt";

    const localPut = await localDriver.put(key, makeStream(data), putOptions(data));
    const spacesPut = await driver.put(key, makeStream(data), putOptions(data));
    const localHead = await localDriver.head(key);
    const spacesHead = await driver.head(key);

    expect(spacesPut.etag).toBe(localPut.etag);
    expect(spacesHead?.etag).toBe(localHead?.etag);
    expect(spacesHead?.etag).toBe(sha256Hex(data));
  });

  test("copy uses server-side copy and preserves sha256 metadata", async () => {
    const { driver, client, requests } = fakeDriver();
    const data = new TextEncoder().encode("copy me");
    await driver.put("teams/t/projects/p/files/src/v1.txt", makeStream(data), putOptions(data));

    await driver.copy("teams/t/projects/p/files/src/v1.txt", "teams/t/projects/p/files/dst/v1.txt");

    expect(await readText(await driver.getStream("teams/t/projects/p/files/dst/v1.txt"))).toBe("copy me");
    expect(client.objects.get("teams/t/projects/p/files/dst/v1.txt")?.metadata.sha256).toBe(sha256Hex(data));
    expect(
      requests.some(
        (request) =>
          request.method === "PUT" &&
          request.headers.get("x-amz-copy-source") === "/studio-project-files/teams/t/projects/p/files/src/v1.txt",
      ),
    ).toBe(true);
  });

  test("delete is idempotent for missing keys", async () => {
    const { driver } = fakeDriver();

    await driver.delete("teams/t/projects/p/files/missing/v1.txt");
  });

  test.each([
    "../escape",
    "teams/t/../evil",
    "/leading/slash",
    "teams/t/\0evil",
  ])("rejects invalid key %p before S3 calls", async (key) => {
    const { driver, client, requests } = fakeDriver();
    const data = new Uint8Array([1]);

    await expect(driver.put(key, makeStream(data), putOptions(data))).rejects.toThrow(/invalid key/);
    await expect(driver.getStream(key)).rejects.toThrow(/invalid key/);
    await expect(driver.head(key)).rejects.toThrow(/invalid key/);
    await expect(driver.delete(key)).rejects.toThrow(/invalid key/);

    expect(client.fileCalls).toHaveLength(0);
    expect(client.deleteCalls).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  test("bounds the default signed request so a silent Spaces cannot pin a pooled DB client", async () => {
    const originalFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as typeof fetch;

    try {
      const driver = new SpacesDriver(fakeSpacesConfig(), { client: new FakeS3Client() });
      await driver.head("teams/t/projects/p/files/deadline/v1.txt");
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(SPACES_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
  });

  test("put rejects when stream exceeds declared sizeBytes and deletes any completed object", async () => {
    const { driver, client } = fakeDriver();
    const key = "teams/t/projects/p/files/oversize/v1.txt";
    const data = new Uint8Array(1024);

    await expect(
      driver.put(key, makeStream(data), { contentType: "application/octet-stream", sizeBytes: 100 }),
    ).rejects.toThrow(/exceeds declared size_bytes/);

    expect(client.objects.has(key)).toBe(false);
  });
});
