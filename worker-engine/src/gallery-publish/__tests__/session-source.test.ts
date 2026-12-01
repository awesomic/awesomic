import { describe, expect, test } from "bun:test";
import { ForbiddenError, NotFoundError } from "../../shared/index.ts";
import { runGalleryPreflight } from "../preflight.ts";
import { type AgentCwd, createSessionGalleryPreflightSource } from "../session-source.ts";

function fakeAgentCwd(files: Record<string, string>, forbidden: ReadonlySet<string> = new Set()): AgentCwd {
  return {
    async read(_req: Request, _sessionId: string, relPath: string) {
      if (forbidden.has(relPath)) throw new ForbiddenError("You do not have access to this file");
      if (!(relPath in files)) throw new NotFoundError("File", relPath);
      return new Response(files[relPath], { status: 200 });
    },
  } as unknown as AgentCwd;
}

describe("createSessionGalleryPreflightSource", () => {
  test("readText returns file content for a readable file", async () => {
    const source = createSessionGalleryPreflightSource(fakeAgentCwd({ "index.html": "<h1>hi</h1>" }), "session-1");
    expect(await source.readText("index.html")).toBe("<h1>hi</h1>");
  });

  test("readText returns null for a missing file (thrown NotFoundError)", async () => {
    const source = createSessionGalleryPreflightSource(fakeAgentCwd({}), "session-1");
    expect(await source.readText("ghost.css")).toBeNull();
  });

  test("readText returns null for a private/forbidden file, not a thrown error", async () => {
    const source = createSessionGalleryPreflightSource(
      fakeAgentCwd({ "secret.html": "private" }, new Set(["secret.html"])),
      "session-1",
    );
    expect(await source.readText("secret.html")).toBeNull();
  });

  test("exists is true for a readable file and false for a missing or forbidden one", async () => {
    const source = createSessionGalleryPreflightSource(
      fakeAgentCwd({ "images/hero.png": "binary" }, new Set(["secret.png"])),
      "session-1",
    );
    expect(await source.exists("images/hero.png")).toBe(true);
    expect(await source.exists("images/ghost.png")).toBe(false);
    expect(await source.exists("secret.png")).toBe(false);
  });

  test("readBytes returns the exact bytes for a readable file and null otherwise", async () => {
    const source = createSessionGalleryPreflightSource(
      fakeAgentCwd({ "images/hero.png": "binary-bytes" }, new Set(["secret.png"])),
      "session-1",
    );
    expect(await source.readBytes("images/hero.png")).toEqual(new TextEncoder().encode("binary-bytes"));
    expect(await source.readBytes("images/ghost.png")).toBeNull();
    expect(await source.readBytes("secret.png")).toBeNull();
  });

  test("the owner reader reads as the owner, confined to the page and the assets a shared page may carry", async () => {
    const readers: string[] = [];
    const files: Record<string, string> = {
      "index.html": "<h1>hi</h1>",
      "css/site.css": "h1{}",
      "app.js": "1",
      "fonts/a.woff2": "f",
      "data.json": "{}",
      "notes.md": "private",
      "other.html": "<p>other</p>",
    };
    const agentCwd = {
      async read(_req: Request, _sessionId: string, relPath: string, ctx: { userId: string }) {
        readers.push(ctx.userId);
        if (!(relPath in files)) throw new NotFoundError("File", relPath);
        return new Response(files[relPath], { status: 200 });
      },
    } as unknown as AgentCwd;
    const owner = { ctx: { userId: "owner-1" } as never, entryPath: "index.html" };
    const source = createSessionGalleryPreflightSource(agentCwd, "session-1", owner);

    expect(await source.readText("index.html")).toBe("<h1>hi</h1>");
    expect(await source.readText("css/site.css")).toBe("h1{}");
    expect(await source.exists("app.js")).toBe(true);
    expect(await source.readBytes("fonts/a.woff2")).toEqual(new TextEncoder().encode("f"));
    for (const outside of ["data.json", "notes.md", "other.html"]) {
      expect(await source.readText(outside)).toBeNull();
      expect(await source.exists(outside)).toBe(false);
      expect(await source.readBytes(outside)).toBeNull();
    }
    // Confined paths never reach the file handler at all; every read that did was the owner's.
    expect(readers).toEqual(["owner-1", "owner-1", "owner-1", "owner-1"]);
  });

  test("an owner's page that links its web app manifest submits, and a type a copy can't carry is named, not called missing", async () => {
    const owner = { ctx: { userId: "owner-1" } as never, entryPath: "page.html" };
    const page = '<link rel="manifest" href="app.webmanifest"><link rel="icon" href="images/icon.png">';
    const files = { "page.html": page, "app.webmanifest": "{}", "images/icon.png": "png" };
    expect(
      await runGalleryPreflight(
        createSessionGalleryPreflightSource(fakeAgentCwd(files), "session-1", owner),
        "page.html",
      ),
    ).toEqual({ ok: true, files: ["app.webmanifest", "images/icon.png", "page.html"] });

    const withData = {
      ...files,
      "page.html": `${page}<link rel="preload" href="data.json" as="fetch">`,
      "data.json": "{}",
    };
    expect(
      await runGalleryPreflight(
        createSessionGalleryPreflightSource(fakeAgentCwd(withData), "session-1", owner),
        "page.html",
      ),
    ).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: "page.html", ref: "data.json" }],
    });
  });

  test("the default reader is anonymous", async () => {
    const readers: string[] = [];
    const agentCwd = {
      async read(_req: Request, _sessionId: string, _relPath: string, ctx: { userId: string; userRole: string }) {
        readers.push(`${ctx.userRole}:${ctx.userId}`);
        return new Response("x", { status: 200 });
      },
    } as unknown as AgentCwd;
    await createSessionGalleryPreflightSource(agentCwd, "session-1").readText("data.json");
    expect(readers).toEqual(["guest:"]);
  });
});
