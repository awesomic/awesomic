import { describe, expect, it } from "bun:test";
import JSZip from "jszip";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { PptxRenderError, PptxSidecarUnavailable } from "@/export/pptx-sidecar-client.ts";
import { PptxAssetUnavailableError, PptxJobTimeoutError } from "@/export/renderers/pptx-screens.ts";
import type { V2PresentationSource } from "@/export/v2-presentation-source.ts";
import { createAgentSessionPresentationExportHandler } from "../agent-session-presentation-export.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const PPTX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]);
const ctx = { userId: "user-1", teamId: null, userRole: "member" } as AuthContext;

function session(): AgentSession {
  return { id: SESSION_ID, task_id: TASK_ID, cwd_path: `/tmp/${TASK_ID}` } as AgentSession;
}

type RenderInput = {
  slides: V2PresentationSource["slides"];
  signal: AbortSignal;
  resolveAsset: V2PresentationSource["resolveAsset"];
};

function setup(
  overrides: {
    assertUnchanged?: () => Promise<void>;
    openSource?: () => Promise<V2PresentationSource>;
    render?: (input: RenderInput) => Promise<Uint8Array>;
  } = {},
) {
  const queries: string[] = [];
  let closed = 0;
  const pool = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes("FROM agent_sessions")) {
        return { rows: [{ created_by: "user-1", team_id: null, project_id: null }] };
      }
      if (sql.includes("FROM tasks")) return { rows: [{ title: "Launch: Q4 / Plan" }] };
      return { rows: [] };
    },
  } as unknown as PgPool;
  const store = { getById: async () => session() } as unknown as AgentSessionStore;
  const source = {
    bundleRoot: "decks/launch",
    slides: [
      {
        workspacePath: "decks/launch/slides/slide-01/index.html",
        html: "<h1>x</h1>",
        baseHref: "https://presentation-export.invalid/",
      },
    ],
    resolveAsset: async () => null,
    assertUnchanged: overrides.assertUnchanged ?? (async () => undefined),
    close: () => {
      closed += 1;
    },
  } satisfies V2PresentationSource;
  const handler = createAgentSessionPresentationExportHandler(pool, store, {
    openSource: overrides.openSource ?? (async () => source),
    render: overrides.render ?? (async () => PPTX),
  });
  return {
    handler,
    queries,
    get closed() {
      return closed;
    },
  };
}

function request(body: unknown, suffix = ""): Request {
  return new Request(`http://localhost/agent/sessions/${SESSION_ID}/presentation-export${suffix}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("agent session presentation export", () => {
  it("returns direct authenticated PPTX bytes with deterministic no-store headers", async () => {
    const fixture = setup();
    const response = await fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PPTX);
    expect(response.headers.get("Content-Type")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="Launch-Q4-Plan.pptx"');
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(response.headers.get("Content-Length")).toBe(String(PPTX.byteLength));
    expect(fixture.closed).toBe(1);
    expect(fixture.queries.join("\n")).not.toMatch(/\b(?:runs|steps)\b/i);
  });

  it("rejects unsupported body fields and query parameters before authorization", async () => {
    const fixture = setup();
    await expect(fixture.handler(request({ bundle_root: "", task_id: TASK_ID }), ctx)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
    });
    await expect(fixture.handler(request({ bundle_root: "" }, "?file=secret"), ctx)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
    });
    expect(fixture.queries).toHaveLength(0);
  });

  it("discards bytes, closes the source, and preserves a source-changed conflict", async () => {
    const changed = Object.assign(new Error("changed"), { code: "PRESENTATION_SOURCE_CHANGED", statusCode: 409 });
    const fixture = setup({
      assertUnchanged: async () => {
        throw changed;
      },
    });
    await expect(fixture.handler(request({ bundle_root: "decks/launch" }), ctx)).rejects.toBe(changed);
    expect(fixture.closed).toBe(1);
  });

  it("maps source, sidecar, render, and timeout failures without leaking internals", async () => {
    const cases = [
      { error: new PptxAssetUnavailableError(), code: "PRESENTATION_SOURCE_INVALID", statusCode: 422 },
      {
        error: new PptxSidecarUnavailable(new Error("private address")),
        code: "PPTX_SIDECAR_UNAVAILABLE",
        statusCode: 503,
      },
      { error: new PptxRenderError("private render details"), code: "PPTX_RENDER_FAILED", statusCode: 502 },
      { error: new PptxJobTimeoutError(1, 2), code: "PPTX_JOB_TIMEOUT", statusCode: 504 },
    ];
    for (const expected of cases) {
      const fixture = setup({
        render: async () => {
          throw expected.error;
        },
      });
      await expect(fixture.handler(request({ bundle_root: "decks/launch" }), ctx)).rejects.toMatchObject({
        code: expected.code,
        statusCode: expected.statusCode,
      });
      expect(fixture.closed).toBe(1);
    }
  });

  it("returns a ZIP whose persisted PowerPoint slide count is exact", async () => {
    const zip = new JSZip();
    for (let index = 1; index <= 10; index += 1) zip.file(`ppt/slides/slide${index}.xml`, `<slide>${index}</slide>`);
    const pptx = await zip.generateAsync({ type: "uint8array" });
    const fixture = setup({ render: async () => pptx });
    const response = await fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    const parsed = await JSZip.loadAsync(await response.arrayBuffer());
    const slideEntries = Object.keys(parsed.files).filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path));
    expect(slideEntries).toHaveLength(10);
  });

  it("coalesces concurrent exports of the same exact persisted source", async () => {
    let renderCalls = 0;
    let releaseRender!: () => void;
    const renderWait = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    const fixture = setup({
      render: async () => {
        renderCalls += 1;
        await renderWait;
        return PPTX;
      },
    });

    const first = fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    const second = fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    while (renderCalls === 0) await Promise.resolve();
    expect(renderCalls).toBe(1);
    releaseRender();

    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(renderCalls).toBe(1);
    expect(fixture.closed).toBe(2);
  });

  it("does not coalesce identical HTML when a nested CSS asset changes", async () => {
    const oldPptx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]);
    const newPptx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 2]);
    const cssUrl = "https://presentation-export.invalid/decks/launch/theme.css";
    const imageUrl = "https://presentation-export.invalid/decks/launch/hero.png";
    let imageVersion = 1;
    let renderCalls = 0;
    let releaseFirstRender!: () => void;
    const firstRenderWait = new Promise<void>((resolve) => {
      releaseFirstRender = resolve;
    });

    const openSource = async (): Promise<V2PresentationSource> => {
      const capturedImage = new Uint8Array([imageVersion]);
      return {
        bundleRoot: "decks/launch",
        slides: [
          {
            workspacePath: "decks/launch/slides/slide-01/index.html",
            html: '<link rel="stylesheet" href="../../theme.css"><h1>x</h1>',
            baseHref: "https://presentation-export.invalid/decks/launch/slides/slide-01/",
          },
        ],
        resolveAsset: async (url) => {
          if (url === cssUrl) {
            return { body: new TextEncoder().encode('.hero{background:url("hero.png")}'), contentType: "text/css" };
          }
          if (url === imageUrl) return { body: capturedImage, contentType: "image/png" };
          return null;
        },
        assertUnchanged: async () => undefined,
        close: () => undefined,
      };
    };
    const fixture = setup({
      openSource,
      render: async ({ resolveAsset }) => {
        renderCalls += 1;
        const asset = await resolveAsset(imageUrl);
        if (renderCalls === 1) await firstRenderWait;
        return asset?.body[0] === 1 ? oldPptx : newPptx;
      },
    });

    const first = fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    while (renderCalls === 0) await Promise.resolve();
    imageVersion = 2;
    const second = fixture.handler(request({ bundle_root: "decks/launch" }), ctx);
    releaseFirstRender();

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(new Uint8Array(await firstResponse.arrayBuffer())).toEqual(oldPptx);
    expect(new Uint8Array(await secondResponse.arrayBuffer())).toEqual(newPptx);
    expect(renderCalls).toBe(2);
  });
});
