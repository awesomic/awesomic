import { describe, expect, it } from "bun:test";
import type { ArtifactDiscoveryResponse } from "../../api/artifact-discovery";
import { previewRouteProbeSessionId, resolveAgentArtifactSelection } from "../agent-artifact-selection";

const baseDiscovery: ArtifactDiscoveryResponse = {
  previews: [
    { path: "index.html", kind: "single", label: "index" },
    { path: "pages/about.html", kind: "page", label: "About" },
  ],
  downloads: [],
  items: [
    {
      type: "preview",
      path: "index.html",
      label: "index",
      mimeType: "text/html",
      size: 100,
      previewKind: "single",
    },
    {
      type: "preview",
      path: "pages/about.html",
      label: "About",
      mimeType: "text/html",
      size: 100,
      previewKind: "page",
    },
  ],
  preferredPath: "index.html",
  preferredDownloadPath: null,
  preferredItem: {
    type: "preview",
    path: "index.html",
    label: "index",
    mimeType: "text/html",
    size: 100,
    previewKind: "single",
  },
  manifestPreferredPath: "index.html",
};

describe("resolveAgentArtifactSelection", () => {
  it("switches the active bundle and filters downloads when a deck file is selected", () => {
    const deckDiscovery: ArtifactDiscoveryResponse = {
      previews: [
        {
          path: "decks/alpha/slides/slide-01/index.html",
          bundleRoot: "decks/alpha",
          kind: "slide",
          slideIndex: 1,
        },
        {
          path: "decks/bravo/slides/slide-01/index.html",
          bundleRoot: "decks/bravo",
          kind: "slide",
          slideIndex: 1,
        },
      ],
      downloads: [
        {
          path: "decks/alpha/alpha.pdf",
          bundleRoot: "decks/alpha",
          mimeType: "application/pdf",
          size: 100,
        },
        {
          path: "decks/bravo/bravo.pdf",
          bundleRoot: "decks/bravo",
          mimeType: "application/pdf",
          size: 200,
        },
        {
          path: "decks/bravo/bravo.pptx",
          bundleRoot: "decks/bravo",
          mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          size: 300,
        },
      ],
      items: [
        {
          type: "download",
          path: "decks/alpha/alpha.pdf",
          bundleRoot: "decks/alpha",
          mimeType: "application/pdf",
          size: 100,
        },
        {
          type: "download",
          path: "decks/bravo/bravo.pdf",
          bundleRoot: "decks/bravo",
          mimeType: "application/pdf",
          size: 200,
        },
      ],
      preferredPath: null,
      preferredDownloadPath: "decks/alpha/alpha.pdf",
      preferredItem: {
        type: "download",
        path: "decks/alpha/alpha.pdf",
        bundleRoot: "decks/alpha",
        mimeType: "application/pdf",
        size: 100,
      },
      manifestPreferredPath: "decks/alpha/alpha.pdf",
    };

    const selection = resolveAgentArtifactSelection({
      discovery: deckDiscovery,
      selectedPath: "decks/bravo/slides/slide-01/index.html",
      files: new Map(),
    });

    expect(selection.activeBundleRoot).toBe("decks/bravo");
    expect(selection.downloads.map((download) => download.path)).toEqual([
      "decks/bravo/bravo.pdf",
      "decks/bravo/bravo.pptx",
    ]);
    expect(selection.currentItem?.path).toBe("decks/bravo/bravo.pdf");
    expect(selection.previewPath).toBe("decks/bravo/slides/slide-01/index.html");
  });

  it("treats missing bundleRoot metadata as the legacy root bundle", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "pages/about.html",
      files: new Map(),
    });

    expect(selection.activeBundleRoot).toBe("");
    expect(selection.downloads).toEqual([]);
  });

  it("honors an explicitly chosen previewable workspace file before discovery indexes it", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "match-now.png",
      files: new Map(),
      allowUnlistedSelectedPath: true,
    });

    expect(selection.previewPath).toBe("match-now.png");
    expect(selection.routePath).toBe("match-now.png");
    expect(selection.selectedWasStale).toBe(false);
  });

  it("does not honor an explicitly chosen path with an unsupported preview type", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "archive.zip",
      files: new Map(),
      allowUnlistedSelectedPath: true,
    });

    expect(selection.previewPath).toBe("index.html");
    expect(selection.selectedWasStale).toBe(true);
  });

  it("does not honor an explicitly chosen path known to be deleted", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "match-now.png",
      files: new Map([["match-now.png", { path: "match-now.png", deletedAt: "2026-07-21T00:00:00Z" }]]),
      allowUnlistedSelectedPath: true,
    });

    expect(selection.previewPath).toBe("index.html");
    expect(selection.selectedWasStale).toBe(true);
  });

  it("keeps an explicit valid preview selection", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "pages/about.html",
      files: new Map([["pages/about.html", { path: "pages/about.html", deletedAt: null }]]),
    });

    expect(selection.previewPath).toBe("pages/about.html");
    expect(selection.routePath).toBe("pages/about.html");
    expect(selection.selectedWasStale).toBe(false);
    expect(selection.currentItem?.path).toBe("index.html");
  });

  it("clears a stale selected path to the valid preferred preview", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "missing.html",
      files: new Map([["index.html", { path: "index.html", deletedAt: null }]]),
    });

    expect(selection.previewPath).toBe("index.html");
    expect(selection.routePath).toBe("index.html");
    expect(selection.selectedWasStale).toBe(true);
  });

  it("prevents a stale ?file URL from forcing a 404 over a preferred artifact", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: "missing.html",
      files: new Map(),
    });

    expect(selection.previewPath).toBe("index.html");
    expect(selection.routePath).toBe("index.html");
  });

  it("clears a deleted preferred preview instead of selecting it", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: baseDiscovery,
      selectedPath: null,
      files: new Map([["index.html", { path: "index.html", deletedAt: "2026-06-03T00:00:00Z" }]]),
    });

    expect(selection.currentItem).toBeNull();
    expect(selection.preferredPreviewPath).toBeNull();
    expect(selection.previewPath).toBeNull();
    expect(selection.routePath).toBeNull();
  });

  it("does not fall back to another preview when the preferred manifest path is missing", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        ...baseDiscovery,
        preferredPath: null,
        preferredItem: null,
        manifestPreferredPath: "missing.html",
      },
      selectedPath: null,
      files: new Map([["index.html", { path: "index.html", deletedAt: null }]]),
    });

    expect(selection.currentItem).toBeNull();
    expect(selection.previewPath).toBeNull();
    expect(selection.routePath).toBeNull();
  });

  it("keeps a preferred download current while opening the first available preview", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        ...baseDiscovery,
        preferredPath: null,
        preferredDownloadPath: "final.zip",
        preferredItem: {
          type: "download",
          path: "final.zip",
          label: "Final ZIP",
          mimeType: "application/zip",
          size: 2048,
        },
        downloads: [{ path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        items: [
          { type: "download", path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 },
          ...baseDiscovery.items,
        ],
      },
      selectedPath: null,
      files: new Map([["final.zip", { path: "final.zip", deletedAt: null }]]),
    });

    expect(selection.currentItem?.type).toBe("download");
    expect(selection.preferredPreviewPath).toBe("index.html");
    expect(selection.previewPath).toBe("index.html");
    expect(selection.routePath).toBe("index.html");
  });

  it("keeps a preferred download current while honoring an explicit preview selection", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        ...baseDiscovery,
        preferredPath: null,
        preferredDownloadPath: "final.zip",
        preferredItem: {
          type: "download",
          path: "final.zip",
          label: "Final ZIP",
          mimeType: "application/zip",
          size: 2048,
        },
        downloads: [{ path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        items: [
          { type: "download", path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 },
          ...baseDiscovery.items,
        ],
      },
      selectedPath: "pages/about.html",
      files: new Map([
        ["final.zip", { path: "final.zip", deletedAt: null }],
        ["index.html", { path: "index.html", deletedAt: null }],
        ["pages/about.html", { path: "pages/about.html", deletedAt: null }],
      ]),
    });

    expect(selection.currentItem?.type).toBe("download");
    expect(selection.preferredPreviewPath).toBe("index.html");
    expect(selection.previewPath).toBe("pages/about.html");
    expect(selection.routePath).toBe("pages/about.html");
  });

  it("skips deleted previews when deriving a fallback beside a preferred download", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        ...baseDiscovery,
        preferredPath: null,
        preferredDownloadPath: "final.zip",
        preferredItem: {
          type: "download",
          path: "final.zip",
          label: "Final ZIP",
          mimeType: "application/zip",
          size: 2048,
        },
        downloads: [{ path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        items: [
          { type: "download", path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 },
          ...baseDiscovery.items,
        ],
      },
      selectedPath: null,
      files: new Map([
        ["final.zip", { path: "final.zip", deletedAt: null }],
        ["index.html", { path: "index.html", deletedAt: "2026-06-20T00:00:00Z" }],
        ["pages/about.html", { path: "pages/about.html", deletedAt: null }],
      ]),
    });

    expect(selection.currentItem?.type).toBe("download");
    expect(selection.preferredPreviewPath).toBe("pages/about.html");
    expect(selection.previewPath).toBe("pages/about.html");
    expect(selection.routePath).toBe("pages/about.html");
  });

  it("keeps a preferred download empty when every preview sibling is deleted", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        ...baseDiscovery,
        preferredPath: null,
        preferredDownloadPath: "final.zip",
        preferredItem: {
          type: "download",
          path: "final.zip",
          label: "Final ZIP",
          mimeType: "application/zip",
          size: 2048,
        },
        downloads: [{ path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        items: [
          { type: "download", path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 },
          ...baseDiscovery.items,
        ],
      },
      selectedPath: null,
      files: new Map([
        ["final.zip", { path: "final.zip", deletedAt: null }],
        ["index.html", { path: "index.html", deletedAt: "2026-06-20T00:00:00Z" }],
        ["pages/about.html", { path: "pages/about.html", deletedAt: "2026-06-20T00:00:00Z" }],
      ]),
    });

    expect(selection.currentItem?.type).toBe("download");
    expect(selection.preferredPreviewPath).toBeNull();
    expect(selection.previewPath).toBeNull();
    expect(selection.routePath).toBeNull();
  });

  it("keeps a download-only artifact empty when there is no preview sibling", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: {
        previews: [],
        downloads: [{ path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        items: [{ type: "download", path: "final.zip", label: "Final ZIP", mimeType: "application/zip", size: 2048 }],
        preferredPath: null,
        preferredDownloadPath: "final.zip",
        preferredItem: {
          type: "download",
          path: "final.zip",
          label: "Final ZIP",
          mimeType: "application/zip",
          size: 2048,
        },
        manifestPreferredPath: "final.zip",
      },
      selectedPath: null,
      files: new Map([["final.zip", { path: "final.zip", deletedAt: null }]]),
    });

    expect(selection.currentItem?.type).toBe("download");
    expect(selection.preferredPreviewPath).toBeNull();
    expect(selection.previewPath).toBeNull();
    expect(selection.routePath).toBeNull();
  });
});

describe("resolveAgentArtifactSelection — the page this chat made", () => {
  // A project whose earlier chat made index.html; this chat kept it and wrote ranok.html.
  const projectDiscovery: ArtifactDiscoveryResponse = {
    ...baseDiscovery,
    previews: [...baseDiscovery.previews, { path: "ranok.html", kind: "single", label: "ranok" }],
    items: [
      ...baseDiscovery.items,
      { type: "preview", path: "ranok.html", label: "ranok", mimeType: "text/html", size: 100, previewKind: "single" },
    ],
  };
  const write = (path: string, seq: number, deletedAt: string | null = null) =>
    [path, { path, deletedAt, seq }] as const;

  it("opens the page this chat wrote instead of the project entry another chat made", () => {
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: null,
      files: new Map([write("ranok.html", 12)]),
      chatWrites: new Map([write("ranok.html", 12)]),
    });

    expect(selection.previewPath).toBe("ranok.html");
    expect(selection.routePath).toBe("ranok.html");
    expect(selection.selectedWasStale).toBe(false);
  });

  it("opens the page this chat wrote or changed last", () => {
    const writes = new Map([write("ranok.html", 12), write("pages/about.html", 30)]);
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: null,
      files: writes,
      chatWrites: writes,
    });

    expect(selection.previewPath).toBe("pages/about.html");
  });

  it("keeps the project entry when this chat wrote no page", () => {
    const writes = new Map([write("styles.css", 12), write("notes.md", 14)]);
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: null,
      files: writes,
      chatWrites: writes,
    });

    expect(selection.previewPath).toBe("index.html");
  });

  it("keeps the project entry when this chat wrote it, even with a later page", () => {
    const writes = new Map([write("index.html", 10), write("pages/about.html", 11)]);
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: null,
      files: writes,
      chatWrites: writes,
    });

    expect(selection.previewPath).toBe("index.html");
  });

  it("skips a page this chat deleted and a page discovery does not list", () => {
    const writes = new Map([
      write("ranok.html", 12),
      write("pages/about.html", 20, "2026-11-25T00:00:00Z"),
      write("draft/unlisted.html", 30),
    ]);
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: null,
      files: writes,
      chatWrites: writes,
    });

    expect(selection.previewPath).toBe("ranok.html");
  });

  it("lets an explicit choice win over the page this chat wrote", () => {
    const writes = new Map([write("ranok.html", 12)]);
    const selection = resolveAgentArtifactSelection({
      discovery: projectDiscovery,
      selectedPath: "index.html",
      files: writes,
      chatWrites: writes,
    });

    expect(selection.previewPath).toBe("index.html");
    expect(selection.routePath).toBe("index.html");
  });

  it("follows the bundle of the deck this chat made, opening its own entry", () => {
    const deckDiscovery: ArtifactDiscoveryResponse = {
      previews: [
        { path: "decks/alpha/slides/slide-01/index.html", bundleRoot: "decks/alpha", kind: "slide", slideIndex: 1 },
        { path: "decks/bravo/slides/slide-01/index.html", bundleRoot: "decks/bravo", kind: "slide", slideIndex: 1 },
        { path: "decks/bravo/slides/slide-02/index.html", bundleRoot: "decks/bravo", kind: "slide", slideIndex: 2 },
      ],
      downloads: [],
      items: [
        {
          type: "preview",
          path: "decks/alpha/slides/slide-01/index.html",
          bundleRoot: "decks/alpha",
          mimeType: "text/html",
          size: 100,
          previewKind: "slide",
        },
        {
          type: "preview",
          path: "decks/bravo/slides/slide-01/index.html",
          bundleRoot: "decks/bravo",
          mimeType: "text/html",
          size: 100,
          previewKind: "slide",
        },
        {
          type: "preview",
          path: "decks/bravo/slides/slide-02/index.html",
          bundleRoot: "decks/bravo",
          mimeType: "text/html",
          size: 100,
          previewKind: "slide",
        },
      ],
      preferredPath: "decks/alpha/slides/slide-01/index.html",
      preferredDownloadPath: null,
      preferredItem: {
        type: "preview",
        path: "decks/alpha/slides/slide-01/index.html",
        bundleRoot: "decks/alpha",
        mimeType: "text/html",
        size: 100,
        previewKind: "slide",
      },
      manifestPreferredPath: null,
    };
    const writes = new Map([
      write("decks/bravo/slides/slide-01/index.html", 10),
      write("decks/bravo/slides/slide-02/index.html", 11),
    ]);
    const selection = resolveAgentArtifactSelection({
      discovery: deckDiscovery,
      selectedPath: null,
      files: writes,
      chatWrites: writes,
    });

    expect(selection.activeBundleRoot).toBe("decks/bravo");
    expect(selection.previewPath).toBe("decks/bravo/slides/slide-01/index.html");
  });
});

describe("previewRouteProbeSessionId", () => {
  const link = {
    routeFilePath: "Awesomic Supernova - Final/index.html",
    explicitSessionId: null,
    sessionId: "session-a",
    routeFileIsStaleSelection: true,
    routeFileWasDeleted: false,
  };

  it("checks a session-less link against the current chat when the chat does not list its file", () => {
    expect(previewRouteProbeSessionId(link)).toBe("session-a");
  });

  it("does not check a link whose file the chat already lists", () => {
    expect(previewRouteProbeSessionId({ ...link, routeFileIsStaleSelection: false })).toBeNull();
  });

  it("always checks a link that names its session", () => {
    expect(
      previewRouteProbeSessionId({ ...link, explicitSessionId: "session-b", routeFileIsStaleSelection: false }),
    ).toBe("session-b");
  });

  it("lets a file this chat deleted fall back instead of checking it", () => {
    expect(previewRouteProbeSessionId({ ...link, routeFileWasDeleted: true })).toBeNull();
  });

  it("needs a file and a session", () => {
    expect(previewRouteProbeSessionId({ ...link, routeFilePath: null })).toBeNull();
    expect(previewRouteProbeSessionId({ ...link, sessionId: null })).toBeNull();
  });
});
