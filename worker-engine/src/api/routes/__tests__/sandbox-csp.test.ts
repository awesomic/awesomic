import { describe, expect, test } from "bun:test";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import { detectMime } from "@/agent/workspace.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { artifactStaticHeaders } from "@/api/routes/artifact-static.ts";
import { createFileContentHandlers } from "@/api/routes/files-content-handlers.ts";
import { type FileRow, isAllowedMime, safeInlineContentType } from "@/api/routes/files-helpers.ts";
import {
  ARTIFACT_SANDBOX_CSP,
  FETCH_DEST_HEADER,
  rendersInertAsTopLevelPage,
  SANDBOX_CSP_EXEMPT_MIME_TYPES,
  sandboxCspFor,
  sandboxedResponseHeaders,
  TOP_LEVEL_DOCUMENT_FETCH_DEST,
} from "@/api/routes/sandbox-csp.ts";
import { allowedExtensions } from "@/imports/file-type-policy.ts";
import type { StorageDriver } from "@/storage/index.ts";

// Types a browser renders as a script-capable document. Chromium 152 was
// checked by hand: an XHTML body served as application/xml or text/xml runs
// script with the page origin unless the sandbox CSP is present.
const ACTIVE_XML_FAMILY = [
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/xslt+xml",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/html",
];

// Extensions every Studio serving path can map to a type — read from the
// sources that own those maps, so a new extension there joins this contract
// without anyone editing the test.
async function servedExtensions(): Promise<string[]> {
  const workspaceSource = await Bun.file(new URL("../../../agent/workspace.ts", import.meta.url)).text();
  const mimeDetectSource = await Bun.file(new URL("../../../agent/mime-detect.ts", import.meta.url)).text();
  const fromDetectMime = [...workspaceSource.matchAll(/case "(\.[a-z0-9]+)":/g)].map((m) => m[1] as string);
  const fromMimeFromPath = [...mimeDetectSource.matchAll(/endsWith\("(\.[a-z0-9]+)"\)/g)].map((m) => m[1] as string);
  // Extensions an agent or an import commonly writes that only Bun's own type
  // table (used by /api/artifacts) knows about.
  const bunOnly = [".xml", ".xsl", ".xslt", ".rss", ".atom", ".rdf", ".mml", ".xsd", ".xhtml", ".vtt", ".wasm"];
  return [...new Set([...fromDetectMime, ...fromMimeFromPath, ...allowedExtensions(), ...bunOnly])].sort();
}

async function servedContentTypes(): Promise<Map<string, string>> {
  const byType = new Map<string, string>();
  for (const ext of await servedExtensions()) {
    const name = `probe${ext}`;
    for (const type of [Bun.file(name).type, detectMime(name), mimeFromPath(name)]) {
      if (!byType.has(type)) byType.set(type, ext);
    }
  }
  return byType;
}

describe("sandbox CSP contract: every served type except the named exemptions is sandboxed", () => {
  test("the derived universe actually reaches the XML family and the maps it was read from", async () => {
    const extensions = await servedExtensions();
    // Guards against the source-derivation regexes silently matching nothing.
    expect(extensions).toContain(".html");
    expect(extensions).toContain(".woff2");
    expect(extensions).toContain(".pptx");
    const types = await servedContentTypes();
    for (const mime of ["application/xml", "application/rss+xml", "application/atom+xml", "application/xslt+xml"]) {
      expect(types.has(mime)).toBe(true);
    }
  });

  test("every derived type gets the sandbox unless it is a named exemption", async () => {
    const unsandboxed: string[] = [];
    for (const [mime, ext] of await servedContentTypes()) {
      const csp = artifactStaticHeaders({ request: visit(), contentType: mime, cacheControl: "no-cache" }).get(
        "Content-Security-Policy",
      );
      if (SANDBOX_CSP_EXEMPT_MIME_TYPES.has(mime)) {
        expect(csp).toBeNull();
      } else if (csp !== ARTIFACT_SANDBOX_CSP) {
        unsandboxed.push(`${ext} -> ${mime}`);
      }
    }
    expect(unsandboxed).toEqual([]);
  });

  test("the exemption list is exactly PDF; widening it is a reviewed change", () => {
    expect([...SANDBOX_CSP_EXEMPT_MIME_TYPES]).toEqual(["application/pdf"]);
  });

  test("active document types always get the sandbox, with and without parameters", () => {
    for (const mime of ACTIVE_XML_FAMILY) {
      expect(sandboxCspFor(mime)).toBe(ARTIFACT_SANDBOX_CSP);
      expect(sandboxCspFor(`${mime.toUpperCase()}; charset=utf-8`)).toBe(ARTIFACT_SANDBOX_CSP);
    }
  });

  test("a missing, unknown, malformed or comma-joined type fails closed", () => {
    for (const value of [
      null,
      undefined,
      "",
      "application/x-made-up",
      "not a mime",
      // Fetch keeps the LAST comma-separated type: this renders as HTML.
      "application/pdf;x=,text/html",
      "application/pdf, text/html",
      "image/png;x=,text/html",
    ]) {
      expect(sandboxCspFor(value)).toBe(ARTIFACT_SANDBOX_CSP);
    }
  });

  test("PDF keeps rendering without the sandbox; the preview policy is passed through", () => {
    expect(sandboxCspFor("application/pdf")).toBeNull();
    expect(sandboxCspFor("Application/PDF; name=x.pdf")).toBeNull();
    expect(sandboxCspFor("text/xml", "sandbox allow-scripts allow-forms")).toBe("sandbox allow-scripts allow-forms");
  });

  test("sandboxedResponseHeaders always carries nosniff", () => {
    expect(sandboxedResponseHeaders("application/xml", visit())).toEqual({
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": ARTIFACT_SANDBOX_CSP,
      Vary: FETCH_DEST_HEADER,
    });
    expect(sandboxedResponseHeaders("application/pdf", visit())).toEqual({
      "X-Content-Type-Options": "nosniff",
      Vary: FETCH_DEST_HEADER,
    });
  });
});

describe("a top-level page visit to user bytes on Studio's origin is a download", () => {
  const INERT_TOP_LEVEL = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "video/mp4",
    "video/webm",
    "audio/mpeg",
    "application/pdf",
    "text/plain; charset=utf-8",
  ];

  test("a top-level visit to an HTML page answers as a download, not a page", () => {
    const headers = sandboxedResponseHeaders("text/html", visit(TOP_LEVEL_DOCUMENT_FETCH_DEST));
    expect(headers["Content-Disposition"]).toBe("attachment");
    expect(headers["Content-Security-Policy"]).toBe(ARTIFACT_SANDBOX_CSP);
    expect(headers.Vary).toBe(FETCH_DEST_HEADER);
  });

  test("every active, unknown or malformed type downloads on a top-level visit", () => {
    for (const value of [...ACTIVE_XML_FAMILY, null, "", "application/x-made-up", "image/png;x=,text/html"]) {
      expect(rendersInertAsTopLevelPage(value)).toBe(false);
      expect(sandboxedResponseHeaders(value, visit("Document"))["Content-Disposition"]).toBe("attachment");
    }
  });

  test("images, video, audio, PDF and plain text still open in the browser's own viewer", () => {
    for (const mime of INERT_TOP_LEVEL) {
      expect(rendersInertAsTopLevelPage(mime)).toBe(true);
      expect(
        sandboxedResponseHeaders(mime, visit(TOP_LEVEL_DOCUMENT_FETCH_DEST))["Content-Disposition"],
      ).toBeUndefined();
    }
  });

  test("in-app previews (frames, img, fetch) and clients without Fetch Metadata keep the inline page", () => {
    for (const dest of ["iframe", "frame", "image", "empty", "video", "style", "script", undefined]) {
      expect(sandboxedResponseHeaders("text/html", visit(dest))["Content-Disposition"]).toBeUndefined();
    }
  });

  test("every type Studio serves either opens inert or downloads on a top-level visit", async () => {
    const renderedAsPage: string[] = [];
    for (const [mime, ext] of await servedContentTypes()) {
      const headers = artifactStaticHeaders({
        request: visit(TOP_LEVEL_DOCUMENT_FETCH_DEST),
        contentType: mime,
        cacheControl: "no-cache",
      });
      expect(headers.get("Vary")).toBe(FETCH_DEST_HEADER);
      if (!rendersInertAsTopLevelPage(mime) && headers.get("Content-Disposition") !== "attachment") {
        renderedAsPage.push(`${ext} -> ${mime}`);
      }
    }
    expect(renderedAsPage).toEqual([]);
  });
});

function visit(fetchDest?: string): Request {
  return new Request("http://studio.test/x", { headers: fetchDest ? { [FETCH_DEST_HEADER]: fetchDest } : {} });
}

describe("project file MIME boundary", () => {
  test("an upload declaring a comma-joined type is refused at ingest", () => {
    expect(isAllowedMime("image/png")).toBe(true);
    expect(isAllowedMime("image/png;x=,text/html")).toBe(false);
    expect(isAllowedMime("image/png, text/html")).toBe(false);
  });

  test("a stored comma-joined type is served as a download, not passed through", () => {
    expect(safeInlineContentType("image/png;x=,text/html")).toBe("application/octet-stream");
    expect(safeInlineContentType("text/css; charset=utf-8")).toBe("text/css; charset=utf-8");
  });
});

describe("project file responses carry the sandbox", () => {
  const FILE_ID = "11111111-1111-4111-8111-111111111111";
  const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

  function handlersFor(mime: string) {
    const storage = {
      kind: "local",
      put: async () => ({ etag: "etag" }),
      copy: async () => {},
      head: async () => null,
      getStream: async () => new Response("<x/>").body as ReadableStream,
      delete: async () => {},
    } as StorageDriver;
    const file = {
      id: FILE_ID,
      project_id: PROJECT_ID,
      name: "feed.xml",
      mime_type: mime,
      size_bytes: 4,
      storage_path: "teams/t/projects/p/files/f/v1.xml",
      upload_status: "active",
      deleted_at: null,
    } as FileRow;
    return createFileContentHandlers({
      pool: { query: async () => ({ rows: [{ storage_path: file.storage_path }] }) } as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 1,
      loadFile: async () => file,
      storage,
    });
  }
  const ctx = { projectId: PROJECT_ID } as ProjectAccessContext;
  const req = (headers: Record<string, string> = {}) => new Request("http://studio.test/x", { headers });

  test("stream, ranged stream, version content and download of an XML file are sandboxed", async () => {
    for (const mime of ["application/xml", "text/xml", "application/rss+xml", "image/png;x=,text/html"]) {
      const handlers = handlersFor(mime);
      const responses = [
        await handlers.stream(req(), ctx),
        await handlers.stream(req({ Range: "bytes=0-1" }), ctx),
        await handlers.versionContent(req(), ctx),
        await handlers.download(req(), ctx),
      ];
      for (const res of responses) {
        expect(res.headers.get("Content-Security-Policy")).toBe(ARTIFACT_SANDBOX_CSP);
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
    }
  });

  test("a top-level visit to a project file downloads it; the download route keeps its filename", async () => {
    const handlers = handlersFor("application/xml");
    const visit = req({ [FETCH_DEST_HEADER]: TOP_LEVEL_DOCUMENT_FETCH_DEST });
    expect((await handlers.stream(visit, ctx)).headers.get("Content-Disposition")).toBe("attachment");
    expect((await handlers.versionContent(visit, ctx)).headers.get("Content-Disposition")).toBe("attachment");
    expect((await handlers.download(visit, ctx)).headers.get("Content-Disposition")).toBe(
      "attachment; filename*=UTF-8''feed.xml",
    );
    expect(
      (await handlers.stream(req({ [FETCH_DEST_HEADER]: "iframe" }), ctx)).headers.get("Content-Disposition"),
    ).toBe(null);
  });

  test("a PDF project file stays unsandboxed so the inline viewer keeps working", async () => {
    const res = await handlersFor("application/pdf").stream(req(), ctx);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
  });
});
