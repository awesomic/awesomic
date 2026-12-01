import { describe, expect, test } from "bun:test";
import { createBrandLogoHandler, MAX_BRAND_LOGO_BYTES, storeBrandLogo } from "@/api/routes/brand-logo.ts";
import { MAX_TEAM_LOGO_DIMENSION } from "@/api/routes/team-logo.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";

/**
 * The brand logo route (AWE-244).
 *
 * The bytes are served on Studio's own origin, so the route has to be sure
 * what it serves: the content type comes from the bytes, never from a header,
 * and the response is locked down.
 */

const TEAM = "66666666-6666-4666-8666-666666666666";

/** A PNG header (signature + IHDR) of the given pixel size: all the reader looks at. */
function pngOfSize(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

const PNG = pngOfSize(64, 64);

/** A storage driver that keeps what was put, in memory. */
function fakeStorage() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    objects,
    driver: {
      put: async (key: string, stream: ReadableStream<Uint8Array>, opts: { contentType: string }) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        objects.set(key, { bytes, contentType: opts.contentType });
        return { etag: "etag" };
      },
      head: async (key: string) => {
        const found = objects.get(key);
        return found ? { size: found.bytes.byteLength, etag: "etag", contentType: found.contentType } : null;
      },
      getStream: async (key: string) => {
        const found = objects.get(key);
        if (!found) throw new NotFoundError("brand logo", key);
        // Copied into a fresh buffer: the bytes are a plain `Uint8Array`.
        const copy = new Uint8Array(found.bytes.byteLength);
        copy.set(found.bytes);
        return new Response(new Blob([copy])).body as ReadableStream<Uint8Array>;
      },
    },
  };
}

/** A pool that knows which teams still exist: all the serve handler asks it. */
function teamPool(teams: string[]) {
  return {
    query: async (_sql: string, params: unknown[] = []) => ({
      rows: teams.includes(params[0] as string) ? [{ "?column?": 1 }] : [],
    }),
  } as never;
}

describe("the brand logo route", () => {
  test("the bytes are stored and served with the type the bytes have", async () => {
    const storage = fakeStorage();
    const url = await storeBrandLogo(TEAM, PNG, { storage: storage.driver });
    expect(url).toBe(`/api/teams/${TEAM}/brand-logo?v=${url?.split("v=")[1]}`);

    const handler = createBrandLogoHandler({ storage: storage.driver, pool: teamPool([TEAM]) });
    // The server strips the /api prefix before the route matches.
    const response = await handler.handleGetLogo(
      new Request(`http://localhost/teams/${TEAM}/brand-logo?v=${url?.split("v=")[1]}`),
    );
    expect(response.status).toBe(200);
    // The type comes from the bytes, and the response cannot be sniffed into
    // something else.
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
  });

  test("a deleted team's logo is never served, even while its bytes are still in storage", async () => {
    const storage = fakeStorage();
    const url = await storeBrandLogo(TEAM, PNG, { storage: storage.driver });
    const version = url?.split("v=")[1] ?? "";
    const handler = createBrandLogoHandler({ storage: storage.driver, pool: teamPool([]) });
    await expect(
      handler.handleGetLogo(new Request(`http://localhost/teams/${TEAM}/brand-logo?v=${version}`)),
    ).rejects.toThrow(NotFoundError);
  });

  test("bytes that are not an image are never stored and never served", async () => {
    const storage = fakeStorage();
    // A script, not an image: the content type is read from the bytes.
    const url = await storeBrandLogo(TEAM, new Uint8Array([0x3c, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74]), {
      storage: storage.driver,
    });
    expect(url).toBeNull();
    expect(storage.objects.size).toBe(0);
  });

  test("a logo over the size limit is refused", async () => {
    const storage = fakeStorage();
    const big = new Uint8Array(MAX_BRAND_LOGO_BYTES + 1);
    big.set(PNG);
    const url = await storeBrandLogo(TEAM, big, { storage: storage.driver });
    expect(url).toBeNull();
    expect(storage.objects.size).toBe(0);
  });

  test("a logo over the team logo's pixel cap is no logo, small on disk or not", async () => {
    const storage = fakeStorage();
    // A few dozen bytes that would decode to a huge bitmap.
    for (const bomb of [pngOfSize(MAX_TEAM_LOGO_DIMENSION + 1, 10), pngOfSize(10, 50_000)]) {
      expect(await storeBrandLogo(TEAM, bomb, { storage: storage.driver })).toBeNull();
    }
    // Exactly at the cap is still a logo.
    expect(
      await storeBrandLogo(TEAM, pngOfSize(MAX_TEAM_LOGO_DIMENSION, MAX_TEAM_LOGO_DIMENSION), {
        storage: storage.driver,
      }),
    ).not.toBeNull();
    expect(storage.objects.size).toBe(1);

    // A stored file over the cap is never served either.
    const key = [...storage.objects.keys()][0] as string;
    storage.objects.set(key, { bytes: pngOfSize(4096, 4096), contentType: "image/png" });
    const version =
      key
        .split("/")
        .pop()
        ?.replace(/^logo-/, "") ?? "";
    const handler = createBrandLogoHandler({ storage: storage.driver, pool: teamPool([TEAM]) });
    await expect(
      handler.handleGetLogo(new Request(`http://localhost/teams/${TEAM}/brand-logo?v=${version}`)),
    ).rejects.toThrow(NotFoundError);
  });

  test("a type the team logo does not take is no logo", async () => {
    const storage = fakeStorage();
    const jpeg = new Uint8Array(64);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
    expect(await storeBrandLogo(TEAM, jpeg, { storage: storage.driver })).toBeNull();
    expect(storage.objects.size).toBe(0);
  });

  test("a team id that is not a team id is refused, and a version that is not a version is nothing", async () => {
    const storage = fakeStorage();
    const handler = createBrandLogoHandler({ storage: storage.driver, pool: teamPool([TEAM]) });

    await expect(
      handler.handleGetLogo(new Request("http://localhost/teams/not-a-team/brand-logo?v=1-aaaaaaaa")),
    ).rejects.toThrow(ValidationError);
    // The version is the secret: a client that guesses one gets nothing.
    await expect(
      handler.handleGetLogo(new Request(`http://localhost/teams/${TEAM}/brand-logo?v=nope`)),
    ).rejects.toThrow(NotFoundError);
  });
});
