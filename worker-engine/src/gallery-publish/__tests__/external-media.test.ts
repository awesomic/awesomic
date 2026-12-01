import { expect, test } from "bun:test";
import { declaredExternalMediaRefs } from "../../shared/html-asset-refs.ts";
import { snapshotGalleryMedia, validateGalleryMediaBytes, validateGalleryMediaUrl } from "../external-media.ts";

const remote = "https://cdn.example/hero.mp4?a=1&b=2";
const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");

test("canonical declared refs retain exact ranges, URL escaping and exclude navigation", () => {
  const html = `<a href="${remote}">link</a><video><source src="${remote.replace("&", "&amp;")}"></video><script>const v='${remote}'</script>`;
  const refs = declaredExternalMediaRefs(html, false);
  expect(refs).toHaveLength(2);
  for (const ref of refs) {
    expect(html.slice(ref.start, ref.end)).toBe(ref.raw);
    expect(ref.url).toBe(remote);
  }
  const css = '.hero{background:url("https://cdn.example/a%20b.png")}';
  expect(declaredExternalMediaRefs(css, true)[0]?.url).toBe("https://cdn.example/a%20b.png");
});

test("media admission rejects auth, HTTP, ports and reserved destinations before transport", () => {
  for (const url of [
    "http://cdn.example/a.mp4",
    "https://u:p@cdn.example/a.mp4",
    "https://cdn.example:8443/a.mp4",
    "https://127.0.0.1/a.mp4",
    "https://[::ffff:7f00:1]/a.mp4",
  ])
    expect(() => validateGalleryMediaUrl(url)).toThrow();
  expect(validateGalleryMediaUrl(remote).hostname).toBe("cdn.example");
});

test("declared container and response MIME must match media bytes", () => {
  expect(() => validateGalleryMediaBytes(mp4, ".mp4", "video/mp4")).not.toThrow();
  for (const [bytes, ext, type] of [
    [Buffer.from("<html>denied</html>"), ".mp4", "video/mp4"],
    [mp4, ".mp4", "text/html"],
    [mp4, ".png", "image/png"],
    [Buffer.alloc(0), ".mp4", "video/mp4"],
  ] as const)
    expect(() => validateGalleryMediaBytes(bytes, ext, type)).toThrow();
});

test("snapshot rewrites only refs and owns immutable exact bytes", async () => {
  const html = `<p>${remote}</p><video src="${remote}"></video>`;
  const files = new Map([["pages/index.html", Buffer.from(html)]]);
  const source = {
    readBytes: async (p: string) => files.get(p) ?? null,
    readText: async (p: string) => files.get(p)?.toString() ?? null,
    exists: async (p: string) => files.has(p),
  };
  let calls = 0;
  const result = await snapshotGalleryMedia(source, [...files.keys()], async () => {
    calls++;
    return mp4;
  });
  expect(calls).toBe(1);
  const mediaPath = result.files.find((path) => path.endsWith(".mp4"));
  if (!mediaPath) throw new Error("missing frozen media");
  expect(mediaPath).toMatch(/^gallery-media\/[a-f0-9]{64}\.mp4$/);
  expect(await result.source.readText("pages/index.html")).toBe(
    `<p>${remote}</p><video src="../${mediaPath}"></video>`,
  );
  expect(await result.source.readBytes(mediaPath)).toEqual(mp4);
  expect(await source.readText("pages/index.html")).toBe(html);
});

test("private DNS answers fail closed before any socket, including a mixed answer set", async () => {
  const { spyOn } = await import("bun:test");
  const dns = await import("node:dns/promises");
  const { readGalleryPublicMedia } = await import("../external-media.ts");
  const lookup = spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ] as never);
  const request = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("unexpected socket");
  }) as never);
  try {
    await expect(readGalleryPublicMedia("https://media.invalid/a.mp4", AbortSignal.timeout(1000))).rejects.toThrow(
      "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE",
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    request.mockRestore();
  }
});

async function withMediaResponse(
  status: number,
  headers: Record<string, string>,
  chunks: Buffer[],
  run: (options: () => Record<string, unknown>) => Promise<void>,
) {
  const { spyOn } = await import("bun:test");
  const dns = await import("node:dns/promises");
  let seen: Record<string, unknown> = {};
  const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
  const request = spyOn(globalThis, "fetch").mockImplementation((async (
    url: unknown,
    options: Record<string, unknown>,
  ) => {
    seen = { ...options, url: String(url) };
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { status, headers },
    );
  }) as never);
  try {
    await run(() => seen);
  } finally {
    lookup.mockRestore();
    request.mockRestore();
  }
}

test("transport pins socket IP while preserving TLS identity and sends no auth/cookies", async () => {
  const { readGalleryPublicMedia } = await import("../external-media.ts");
  await withMediaResponse(200, { "content-type": "video/mp4" }, [mp4], async (options) => {
    expect(await readGalleryPublicMedia(remote, AbortSignal.timeout(1000))).toEqual(mp4);
    expect(options()).toMatchObject({
      url: "https://93.184.216.34/hero.mp4?a=1&b=2",
      redirect: "error",
      credentials: "omit",
      proxy: "",
      headers: { Host: "cdn.example", "Accept-Encoding": "identity" },
    });
    expect(Object.keys(options().headers as object).sort()).toEqual(["Accept", "Accept-Encoding", "Host"]);
    const tls = options().tls as {
      rejectUnauthorized?: boolean;
      checkServerIdentity: (host: string, certificate: unknown) => Error | undefined;
    };
    expect(tls.rejectUnauthorized).not.toBe(false);
    // Connecting to the pinned IP still names the site, or Cloudflare refuses the handshake.
    expect(options().tls).toMatchObject({ serverName: "cdn.example" });
    expect(tls.checkServerIdentity("93.184.216.34", { subjectaltname: "DNS:cdn.example" })).toBeUndefined();
    expect(tls.checkServerIdentity("cdn.example", { subjectaltname: "DNS:attacker.example" })).toBeInstanceOf(Error);
  });
});

test("redirects, encoded bodies, oversized declared and streamed bodies fail closed", async () => {
  const { readGalleryPublicMedia } = await import("../external-media.ts");
  for (const [status, headers, chunks] of [
    [302, { location: "http://127.0.0.1/secret" }, []],
    [200, { "content-encoding": "gzip" }, []],
    [200, { "content-length": String(33 * 1024 * 1024) }, []],
    [200, { "content-type": "video/mp4" }, [Buffer.alloc(33 * 1024 * 1024)]],
  ] as const)
    await withMediaResponse(status, headers, [...chunks], async () => {
      await expect(readGalleryPublicMedia(remote, AbortSignal.timeout(1000))).rejects.toThrow(
        "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE",
      );
    });
});

test("DNS resolution cannot outlive the existing fetch deadline", async () => {
  const { spyOn } = await import("bun:test");
  const dns = await import("node:dns/promises");
  const { readGalleryPublicMedia } = await import("../external-media.ts");
  const lookup = spyOn(dns, "lookup").mockImplementation(() => new Promise(() => {}) as never);
  try {
    await expect(readGalleryPublicMedia(remote, AbortSignal.timeout(20))).rejects.toThrow(
      "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE",
    );
  } finally {
    lookup.mockRestore();
  }
});

test("snapshot deduplicates URLs and rejects count, total bytes and path collisions", async () => {
  const makeSource = (count: number) => {
    const text = Array.from({ length: count }, (_, i) => `<img src="https://cdn.example/${i}.png">`).join("");
    return { readBytes: async () => Buffer.from(text), readText: async () => text, exists: async () => false };
  };
  await expect(snapshotGalleryMedia(makeSource(17), ["index.html"], async () => mp4)).rejects.toThrow();
  await expect(
    snapshotGalleryMedia(makeSource(3), ["index.html"], async () => Buffer.alloc(24 * 1024 * 1024)),
  ).rejects.toThrow();
  await expect(
    snapshotGalleryMedia({ ...makeSource(1), exists: async () => true }, ["index.html"], async () => mp4),
  ).rejects.toThrow();
  let calls = 0;
  const src = makeSource(1);
  const text = (await src.readText()) + (await src.readText());
  await snapshotGalleryMedia({ ...src, readBytes: async () => Buffer.from(text) }, ["index.html"], async () => {
    calls++;
    return mp4;
  });
  expect(calls).toBe(1);
});

test("failed media never activates a publish, and changed bytes create a new immutable manifest", async () => {
  const { freezeGalleryShowcase } = await import("../freeze.ts");
  const { mkdtemp, rm, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "gallery-media-freeze-"));
  const text = `<video src="${remote}"></video>`;
  const source = { readBytes: async () => Buffer.from(text), readText: async () => text, exists: async () => false };
  const options = {
    publishRoot: root,
    galleryItemId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    entryPath: "index.html",
    idempotencyKey: "one",
    actor: { kind: "runner", principal: "test" } as const,
  };
  try {
    await withMediaResponse(403, {}, [], async () => {
      expect(await freezeGalleryShowcase(source, options)).toEqual({
        ok: false,
        rejections: [{ code: "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE", path: "index.html" }],
      });
      expect(await readdir(root)).toEqual([]);
    });
    let firstDigest = "";
    await withMediaResponse(200, { "content-type": "video/mp4" }, [mp4], async () => {
      const first = await freezeGalleryShowcase(source, options);
      expect(first.ok).toBe(true);
      if (first.ok) {
        firstDigest = first.bundleDigest;
        expect(first.files).toHaveLength(2);
      }
    });
    await withMediaResponse(
      200,
      { "content-type": "video/mp4" },
      [Buffer.concat([mp4, Buffer.from("changed")])],
      async () => {
        const next = await freezeGalleryShowcase(source, { ...options, idempotencyKey: "two" });
        expect(next.ok).toBe(true);
        if (next.ok) expect(next.bundleDigest).not.toBe(firstDigest);
        expect(await source.readText()).toBe(text);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("media fragments survive rewriting while fetch and dedup use the hashless URL", async () => {
  const text = `<video src="${remote}#t=5"></video><video src="${remote}#t=8"></video>`;
  const source = { readBytes: async () => Buffer.from(text), readText: async () => text, exists: async () => false };
  const urls: string[] = [];
  const snapshot = await snapshotGalleryMedia(source, ["index.html"], async (url) => {
    urls.push(url);
    return mp4;
  });
  expect(urls).toEqual([remote]);
  const rewritten = await snapshot.source.readText("index.html");
  expect(rewritten).toContain(".mp4#t=5");
  expect(rewritten).toContain(".mp4#t=8");
});

test("remaining aggregate capacity bounds response headers and streamed bytes before retention", async () => {
  const { readGalleryPublicMedia } = await import("../external-media.ts");
  for (const headers of [
    { "content-type": "video/mp4" },
    { "content-type": "video/mp4", "content-length": "24" },
  ] as Record<string, string>[]) {
    await withMediaResponse(200, headers, [mp4], async () => {
      await expect(readGalleryPublicMedia(remote, AbortSignal.timeout(1000), 8)).rejects.toThrow();
    });
  }
});

test("script URL strings retain literal ampersand entities unlike HTML attributes", () => {
  const url = "https://cdn.example/a.mp4?x=1&amp;y=2";
  const refs = declaredExternalMediaRefs(`<script>const video='${url}'</script><video src="${url}"></video>`, false);
  expect(refs.map((ref) => ref.url)).toEqual([url.replace("&amp;", "&"), url]);
});
