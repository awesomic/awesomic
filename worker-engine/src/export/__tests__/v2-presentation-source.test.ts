import { afterEach, describe, expect, it } from "bun:test";
import {
  constants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@/agent/session.ts";
import { fakeProjectTreeFiles } from "@/project-files/__tests__/fake-project-tree-files.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { openV2PresentationSource, PresentationSourceError } from "../v2-presentation-source.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];

afterEach(() => {
  while (roots.length) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function fixture(bundleRoot = "decks/launch") {
  const parent = mkdtempSync(join(tmpdir(), "v2-presentation-source-"));
  roots.push(parent);
  const cwd = join(parent, TASK_ID);
  const bundle = join(cwd, bundleRoot);
  mkdirSync(join(bundle, "slides/slide-01"), { recursive: true });
  mkdirSync(join(bundle, "slides/slide-02"), { recursive: true });
  mkdirSync(join(bundle, ".somic"), { recursive: true });
  writeFileSync(join(bundle, "deck-tokens.css"), "body { color: red; }");
  writeFileSync(
    join(bundle, "slides/slide-01/index.html"),
    '<link rel="stylesheet" href="../../deck-tokens.css"><h1>one</h1>',
  );
  writeFileSync(join(bundle, "slides/slide-02/index.html"), "<h1>two</h1>");
  writeFileSync(
    join(bundle, "somic-artifacts.json"),
    JSON.stringify({
      previews: [
        { path: "slides/slide-01/index.html", kind: "slide", slideIndex: 1 },
        { path: "slides/slide-02/index.html", kind: "slide", slideIndex: 2 },
      ],
    }),
  );
  const session = {
    id: SESSION_ID,
    task_id: TASK_ID,
    cwd_path: cwd,
  } as AgentSession;
  const pool = {
    query: async () => ({ rows: [{ project_id: null, slug: null, initialized_at: null }] }),
  } as never;
  return { bundle, cwd, pool, session };
}

describe("openV2PresentationSource", () => {
  it("uses the strict manifest and reconciles the persisted sidecar order", async () => {
    const { bundle, pool, session } = fixture();
    writeFileSync(
      join(bundle, ".somic/slide-order.json"),
      JSON.stringify({
        version: 1,
        order: [
          "decks/launch/slides/slide-02/index.html",
          "decks/launch/slides/slide-03/index.html",
          "decks/launch/slides/slide-01/index.html",
        ],
      }),
    );
    const source = await openV2PresentationSource({ pool, session, bundleRoot: "decks/launch" });
    try {
      expect(source.slides.map((slide) => slide.workspacePath)).toEqual([
        "decks/launch/slides/slide-02/index.html",
        "decks/launch/slides/slide-01/index.html",
      ]);
      expect(source.slides[1]?.baseHref).toBe("https://presentation-export.invalid/decks/launch/slides/slide-01/");
      const asset = await source.resolveAsset("https://presentation-export.invalid/decks/launch/deck-tokens.css");
      expect(asset?.contentType).toBe("text/css");
      expect(new TextDecoder().decode(asset?.body)).toContain("color: red");
      await source.assertUnchanged();
    } finally {
      source.close();
    }
  });

  it("opens a nested deck whose manifest uses workspace-relative slide paths", async () => {
    const { bundle, pool, session } = fixture("decks/launch");
    writeFileSync(
      join(bundle, "somic-artifacts.json"),
      JSON.stringify({
        previews: [
          { path: "decks/launch/slides/slide-01/index.html", kind: "slide", slideIndex: 1 },
          { path: "decks/launch/slides/slide-02/index.html", kind: "slide", slideIndex: 2 },
        ],
      }),
    );

    const source = await openV2PresentationSource({ pool, session, bundleRoot: "decks/launch" });
    try {
      expect(source.slides.map((slide) => slide.workspacePath)).toEqual([
        "decks/launch/slides/slide-01/index.html",
        "decks/launch/slides/slide-02/index.html",
      ]);
      expect(source.slides.map((slide) => slide.html)).toEqual([
        '<link rel="stylesheet" href="../../deck-tokens.css"><h1>one</h1>',
        "<h1>two</h1>",
      ]);
    } finally {
      source.close();
    }
  });

  it("rejects malformed manifest authority and unsafe bundle roots", async () => {
    const { bundle, pool, session } = fixture();
    writeFileSync(
      join(bundle, "somic-artifacts.json"),
      JSON.stringify({ previews: [{ path: "slides/slide-01/index.html", kind: "page" }] }),
    );
    await expect(openV2PresentationSource({ pool, session, bundleRoot: "decks/launch" })).rejects.toMatchObject({
      code: "PRESENTATION_SOURCE_INVALID",
      statusCode: 422,
    });
    await expect(openV2PresentationSource({ pool, session, bundleRoot: "../secret" })).rejects.toBeInstanceOf(
      PresentationSourceError,
    );
  });

  it("detects a render-time slide mutation", async () => {
    const { bundle, pool, session } = fixture();
    const source = await openV2PresentationSource({ pool, session, bundleRoot: "decks/launch" });
    try {
      writeFileSync(join(bundle, "slides/slide-02/index.html"), "<h1>changed</h1>");
      await expect(source.assertUnchanged()).rejects.toMatchObject({
        code: "PRESENTATION_SOURCE_CHANGED",
        statusCode: 409,
      });
    } finally {
      source.close();
    }
  });

  it("rejects symlinked and hardlinked slide leaves", async () => {
    const symlinkFixture = fixture();
    const slide = join(symlinkFixture.bundle, "slides/slide-01/index.html");
    const target = join(symlinkFixture.bundle, "target.html");
    writeFileSync(target, "<h1>target</h1>");
    unlinkSync(slide);
    symlinkSync(target, slide);
    await expect(
      openV2PresentationSource({
        pool: symlinkFixture.pool,
        session: symlinkFixture.session,
        bundleRoot: "decks/launch",
      }),
    ).rejects.toMatchObject({ code: "PRESENTATION_SOURCE_INVALID" });

    const hardlinkFixture = fixture();
    const hardlinkedSlide = join(hardlinkFixture.bundle, "slides/slide-01/index.html");
    const secondName = join(hardlinkFixture.bundle, "second-link.html");
    linkSync(hardlinkedSlide, secondName);
    await expect(
      openV2PresentationSource({
        pool: hardlinkFixture.pool,
        session: hardlinkFixture.session,
        bundleRoot: "decks/launch",
      }),
    ).rejects.toMatchObject({ code: "PRESENTATION_SOURCE_INVALID" });
  });

  it("fails closed for external or cross-bundle assets", async () => {
    const { pool, session } = fixture();
    const source = await openV2PresentationSource({ pool, session, bundleRoot: "decks/launch" });
    try {
      expect(await source.resolveAsset("https://example.com/image.png")).toBeNull();
      expect(await source.resolveAsset("https://presentation-export.invalid/other/secret.png")).toBeNull();
      expect(await source.resolveAsset("https://presentation-export.invalid/decks/launch/.env")).toBeNull();
      expect(
        await source.resolveAsset("https://presentation-export.invalid/decks/launch/node_modules/secret"),
      ).toBeNull();
    } finally {
      source.close();
    }
  });

  it("uses only the active session external-context manifest for a root project deck", async () => {
    const parent = mkdtempSync(join(tmpdir(), "v2-presentation-project-"));
    roots.push(parent);
    const projectId = "33333333-3333-4333-8333-333333333333";
    const cwd = join(parent, "projects", projectId);
    const context = join(parent, "context-a");
    mkdirSync(join(cwd, "slides/slide-01"), { recursive: true });
    mkdirSync(context, { recursive: true });
    writeFileSync(join(cwd, "slides/slide-01/index.html"), "<h1>active</h1>");
    writeFileSync(join(cwd, "somic-artifacts.json"), JSON.stringify({ previews: [] }));
    writeFileSync(
      join(context, "somic-artifacts.json"),
      JSON.stringify({ previews: [{ path: "slides/slide-01/index.html", kind: "slide", slideIndex: 1 }] }),
    );
    const projectSession = {
      id: SESSION_ID,
      task_id: TASK_ID,
      cwd_path: cwd,
    } as AgentSession;
    const pool = { query: async () => ({ rows: [{ project_id: projectId }] }) } as never;
    const source = await openV2PresentationSource(
      { pool, session: projectSession, bundleRoot: "" },
      {
        resolveChatContext: async () => context,
        openChatContextFd: async () => openSync(context, constants.O_RDONLY | constants.O_DIRECTORY),
      },
    );
    try {
      expect(source.slides.map((slide) => slide.html)).toEqual(["<h1>active</h1>"]);
    } finally {
      source.close();
    }
  });

  it("accepts a nested deck path from the active external-context manifest", async () => {
    const parent = mkdtempSync(join(tmpdir(), "v2-presentation-project-nested-"));
    roots.push(parent);
    const projectId = "33333333-3333-4333-8333-333333333333";
    const cwd = join(parent, "projects", projectId);
    const context = join(parent, "context-a");
    const slidePath = "orbitdesk-seed-deck/slides/slide-01/index.html";
    mkdirSync(join(cwd, "orbitdesk-seed-deck/slides/slide-01"), { recursive: true });
    mkdirSync(join(cwd, "other-deck"), { recursive: true });
    mkdirSync(context, { recursive: true });
    writeFileSync(join(cwd, slidePath), '<link rel="stylesheet" href="../../deck-tokens.css"><h1>active</h1>');
    writeFileSync(join(cwd, "orbitdesk-seed-deck/deck-tokens.css"), "body { color: tomato; }");
    writeFileSync(join(cwd, "other-deck/secret.css"), "body { color: secret; }");
    writeFileSync(
      join(context, "somic-artifacts.json"),
      JSON.stringify({ previews: [{ path: slidePath, kind: "slide", slideIndex: 1 }] }),
    );
    mkdirSync(join(cwd, ".somic"), { recursive: true });
    writeFileSync(join(cwd, ".somic/slide-order.json"), JSON.stringify({ version: 1, order: [slidePath] }));
    const projectSession = {
      id: SESSION_ID,
      task_id: TASK_ID,
      cwd_path: cwd,
    } as AgentSession;
    const pool = { query: async () => ({ rows: [{ project_id: projectId }] }) } as never;
    const source = await openV2PresentationSource(
      { pool, session: projectSession, bundleRoot: "" },
      {
        resolveChatContext: async () => context,
        openChatContextFd: async () => openSync(context, constants.O_RDONLY | constants.O_DIRECTORY),
      },
    );
    try {
      expect(source.slides).toEqual([
        {
          workspacePath: slidePath,
          html: '<link rel="stylesheet" href="../../deck-tokens.css"><h1>active</h1>',
          baseHref: "https://presentation-export.invalid/orbitdesk-seed-deck/slides/slide-01/",
        },
      ]);
      expect(
        await source.resolveAsset("https://presentation-export.invalid/orbitdesk-seed-deck/deck-tokens.css"),
      ).not.toBeNull();
      expect(await source.resolveAsset("https://presentation-export.invalid/other-deck/secret.css")).toBeNull();
    } finally {
      source.close();
    }

    const siblingSlidePath = "other-deck/slides/slide-02/index.html";
    mkdirSync(join(cwd, "other-deck/slides/slide-02"), { recursive: true });
    writeFileSync(join(cwd, siblingSlidePath), "<h1>sibling</h1>");
    writeFileSync(
      join(context, "somic-artifacts.json"),
      JSON.stringify({
        previews: [
          { path: slidePath, kind: "slide", slideIndex: 1 },
          { path: siblingSlidePath, kind: "slide", slideIndex: 2 },
        ],
      }),
    );
    await expect(
      openV2PresentationSource(
        { pool, session: projectSession, bundleRoot: "" },
        {
          resolveChatContext: async () => context,
          openChatContextFd: async () => openSync(context, constants.O_RDONLY | constants.O_DIRECTORY),
        },
      ),
    ).rejects.toMatchObject({ code: "PRESENTATION_SOURCE_INVALID", statusCode: 422 });
  });

  it("allows an ordinary references folder as a nested deck path", async () => {
    const parent = mkdtempSync(join(tmpdir(), "v2-presentation-project-denied-"));
    roots.push(parent);
    const projectId = "33333333-3333-4333-8333-333333333333";
    const cwd = join(parent, "projects", projectId);
    const context = join(parent, "context-a");
    const slidePath = "references/orbitdesk/slides/slide-01/index.html";
    mkdirSync(join(cwd, "references/orbitdesk/slides/slide-01"), { recursive: true });
    mkdirSync(context, { recursive: true });
    writeFileSync(join(cwd, slidePath), "<h1>denied</h1>");
    writeFileSync(
      join(context, "somic-artifacts.json"),
      JSON.stringify({ previews: [{ path: slidePath, kind: "slide", slideIndex: 1 }] }),
    );
    const projectSession = {
      id: SESSION_ID,
      task_id: TASK_ID,
      cwd_path: cwd,
    } as AgentSession;
    const pool = { query: async () => ({ rows: [{ project_id: projectId }] }) } as never;
    const source = await openV2PresentationSource(
      { pool, session: projectSession, bundleRoot: "" },
      {
        resolveChatContext: async () => context,
        openChatContextFd: async () => openSync(context, constants.O_RDONLY | constants.O_DIRECTORY),
      },
    );
    try {
      expect(source.slides.map((slide) => slide.workspacePath)).toEqual([slidePath]);
    } finally {
      source.close();
    }
  });
});

describe("openV2PresentationSource on a Drive project", () => {
  const PROJECT = "12121212-1212-4212-8212-121212121212";
  const SLIDE = "decks/launch/slides/slide-01/index.html";
  const DECK: Record<string, string> = {
    "decks/launch/somic-artifacts.json": JSON.stringify({
      previews: [{ path: "slides/slide-01/index.html", kind: "slide", slideIndex: 1 }],
    }),
    [SLIDE]: '<link rel="stylesheet" href="../../deck.css"><h1>drive</h1>',
    "decks/launch/deck.css": "h1 { color: blue; }",
  };

  afterEach(() => configureDriveWriteThrough(null));

  /** The host project folder of a Drive project, holding `hostFiles` (none on a new project). */
  function onDrive(hostFiles: Record<string, string>) {
    configureDriveWriteThrough({
      access: createFakeProjectDriveAccess({ bootstrapped: true }).access,
      isProjectOnDrive: async (projectId) => projectId === PROJECT,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const parent = mkdtempSync(join(tmpdir(), "v2-presentation-drive-"));
    roots.push(parent);
    const cwd = join(parent, "projects", PROJECT);
    mkdirSync(cwd, { recursive: true });
    for (const [path, text] of Object.entries(hostFiles)) {
      mkdirSync(join(cwd, path, ".."), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    return { id: SESSION_ID, task_id: TASK_ID, cwd_path: cwd } as AgentSession;
  }

  it("exports the deck Files holds when the host folder has none (a new project)", async () => {
    const session = onDrive({});
    const files = fakeProjectTreeFiles(PROJECT, DECK);
    const source = await openV2PresentationSource(
      { pool: files.pool as never, session, bundleRoot: "decks/launch" },
      { storage: files.storage },
    );
    try {
      expect(source.slides.map((slide) => slide.html)).toEqual([DECK[SLIDE] ?? ""]);
      const asset = await source.resolveAsset("https://presentation-export.invalid/decks/launch/deck.css");
      expect(new TextDecoder().decode(asset?.body)).toBe("h1 { color: blue; }");
      await source.assertUnchanged();
    } finally {
      source.close();
    }
  });

  it("never exports the frozen host copy of an old project", async () => {
    const session = onDrive({
      "decks/launch/somic-artifacts.json": DECK["decks/launch/somic-artifacts.json"] ?? "",
      [SLIDE]: "<h1>old host copy</h1>",
    });
    const files = fakeProjectTreeFiles(PROJECT, DECK);
    const source = await openV2PresentationSource(
      { pool: files.pool as never, session, bundleRoot: "decks/launch" },
      { storage: files.storage },
    );
    try {
      expect(source.slides[0]?.html).toContain("<h1>drive</h1>");
    } finally {
      source.close();
    }
  });
});
