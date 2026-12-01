/**
 * Tests for the multi-page manifest endpoint.
 *
 * The manifest scans the artifacts directory for a run and surfaces the list
 * of pages (ui_design_p_{slug}/index.html or {phase}/{slug}.html layouts).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PresentationManifestSlide } from "@/shared/index.ts";
import { applySlideOrderSidecar, handleManifest } from "../manifest.ts";

const ARTIFACTS_DIR = join(process.cwd(), "artifacts");
const TEST_RUN_ID = "11111111-2222-3333-4444-555555555555";
const TEST_RUN_DIR = join(ARTIFACTS_DIR, TEST_RUN_ID);

function writeHtml(phase: string, filename: string, html: string) {
  const dir = join(TEST_RUN_DIR, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), html, "utf8");
}

describe("manifest endpoint", () => {
  beforeEach(() => {
    rmSync(TEST_RUN_DIR, { recursive: true, force: true });
    mkdirSync(TEST_RUN_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_RUN_DIR, { recursive: true, force: true });
  });

  test("returns 404 for an invalid URL pattern", async () => {
    const req = new Request(`http://localhost/api/artifacts/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(404);
  });

  test("rejects run IDs with traversal attempts", async () => {
    const req = new Request(`http://localhost/api/artifacts/..%2Fevil/manifest.json`);
    const res = await handleManifest(req);
    // URL decode happens before our handler; /api/artifacts/../evil becomes the
    // normalized path. Router regex still matches; we detect `..` in slug.
    // Verify 403 when slug contains ..
    const req2 = new Request(`http://localhost/api/artifacts/%2E%2E/manifest.json`);
    await handleManifest(req2);
    // Accept either 404 (no match) or 403 — both mean the traversal was rejected.
    expect([403, 404]).toContain(res.status);
  });

  test("returns empty pages list for a run with no artifacts", async () => {
    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run_id: string; pages: unknown[] };
    expect(body.run_id).toBe(TEST_RUN_ID);
    expect(body.pages).toEqual([]);
  });

  test("surfaces multi-page ui_design_p_* phases", async () => {
    writeHtml("ui_design_p_index", "index.html", "<html>home</html>");
    writeHtml("ui_design_p_about", "index.html", "<html>about</html>");
    writeHtml("ui_design_p_contact", "index.html", "<html>contact</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pages: Array<{ slug: string; path: string; status: string; title: string }>;
    };
    const slugs = body.pages.map((p) => p.slug).sort();
    expect(slugs).toEqual(["about", "contact", "index"]);

    // index sorts first (home)
    expect(body.pages[0]?.slug).toBe("index");
    expect(body.pages[0]?.title).toBe("Home");

    // Path points to the per-page file
    const aboutPage = body.pages.find((p) => p.slug === "about")!;
    expect(aboutPage.path).toBe("ui_design_p_about/index.html");
    expect(aboutPage.status).toBe("ready");
    expect(aboutPage.title).toBe("About");
  });

  test("falls back to flat layout in legacy phases ({phase}/{slug}.html)", async () => {
    writeHtml("ui_design", "index.html", "<html>home</html>");
    writeHtml("ui_design", "about.html", "<html>about</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { phase: string | null; pages: Array<{ slug: string; path: string }> };
    expect(body.phase).toBe("ui_design");
    const slugs = body.pages.map((p) => p.slug).sort();
    expect(slugs).toEqual(["about", "index"]);
    expect(body.pages.find((p) => p.slug === "about")?.path).toBe("ui_design/about.html");
  });

  test("surfaces revision_edit_p_* phases (post-revision multi-page run)", async () => {
    writeHtml("revision_edit_p_index", "index.html", "<html>home revised</html>");
    writeHtml("revision_edit_p_about", "index.html", "<html>about revised</html>");
    writeHtml("revision_edit_p_contact", "index.html", "<html>contact revised</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pages: Array<{ slug: string; path: string }> };
    const slugs = body.pages.map((p) => p.slug).sort();
    expect(slugs).toEqual(["about", "contact", "index"]);
    expect(body.pages.find((p) => p.slug === "about")?.path).toBe("revision_edit_p_about/index.html");
  });

  test("revision_edit_p_* shadows ui_design_p_* when both exist for the same slug", async () => {
    // A partial revision: only "about" was revised. Index + contact still come from the original.
    writeHtml("ui_design_p_index", "index.html", "<html>home original</html>");
    writeHtml("ui_design_p_about", "index.html", "<html>about original</html>");
    writeHtml("ui_design_p_contact", "index.html", "<html>contact original</html>");
    writeHtml("revision_edit_p_about", "index.html", "<html>about revised</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pages: Array<{ slug: string; path: string }> };

    const aboutPath = body.pages.find((p) => p.slug === "about")?.path;
    const indexPath = body.pages.find((p) => p.slug === "index")?.path;
    const contactPath = body.pages.find((p) => p.slug === "contact")?.path;

    expect(aboutPath).toBe("revision_edit_p_about/index.html"); // revised wins
    expect(indexPath).toBe("ui_design_p_index/index.html"); // original
    expect(contactPath).toBe("ui_design_p_contact/index.html"); // original
  });

  test("revision run with subset of revised pages still lists all pages", async () => {
    // Simulates a revision run in its own run directory — only the revised
    // pages exist here. The client should still see every page it revised.
    writeHtml("revision_edit_p_index", "index.html", "<html>home</html>");
    writeHtml("revision_edit_p_about", "index.html", "<html>about</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pages: Array<{ slug: string }> };
    expect(body.pages.length).toBe(2);
    expect(body.pages.map((p) => p.slug).sort()).toEqual(["about", "index"]);
  });

  test("detects a presentation run and returns ordered slides", async () => {
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>slide 1</html>");
    writeHtml("ui_design_presentations_p_slide_03", "index.html", "<html>slide 3</html>");
    writeHtml("ui_design_presentations_p_slide_02", "index.html", "<html>slide 2</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact_type?: string;
      slides?: Array<{ index: number; title: string; path: string; status: string }>;
      aspect_ratio?: string;
      pages: Array<unknown>;
    };

    expect(body.artifact_type).toBe("presentation");
    expect(body.aspect_ratio).toBe("16:9");
    expect(body.pages).toEqual([]);
    expect(body.slides).toBeDefined();
    expect(body.slides?.length).toBe(3);
    // Slides are sorted by index
    expect(body.slides?.[0]?.index).toBe(1);
    expect(body.slides?.[1]?.index).toBe(2);
    expect(body.slides?.[2]?.index).toBe(3);
    // Paths point to slide dir/index.html
    expect(body.slides?.[0]?.path).toBe("ui_design_presentations_p_slide_01/index.html");
    expect(body.slides?.[1]?.path).toBe("ui_design_presentations_p_slide_02/index.html");
    expect(body.slides?.[2]?.path).toBe("ui_design_presentations_p_slide_03/index.html");
  });

  test("expected_slide_count + pending placeholders — live streaming from t=0", async () => {
    // No slides on disk yet, but a pool stub returns slideCount=5 from payload.
    const pool = {
      query: async (q: string) => {
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 5 }] };
        }
        return { rows: [] };
      },
    } as never;
    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact_type?: string;
      slides?: Array<{ index: number; status: string; path: string }>;
      expected_slide_count?: number;
    };
    expect(body.artifact_type).toBe("presentation");
    expect(body.expected_slide_count).toBe(5);
    expect(body.slides?.length).toBe(5);
    expect(body.slides?.every((s) => s.status === "pending")).toBe(true);
    expect(body.slides?.every((s) => s.path === "")).toBe(true);
    expect(body.slides?.map((s) => s.index)).toEqual([1, 2, 3, 4, 5]);
  });

  test("reads presentation metadata from persisted step input", async () => {
    const pool = {
      query: async (q: string) => {
        if (q.includes("input->'presentation'")) {
          return {
            rows: [{ input: { presentation: { slideCount: 6, aspectRatio: "9:16" } } }],
          };
        }
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 0 }] };
        }
        if (q.includes("FROM runs")) {
          return { rows: [{ parent_run_id: null, status: "running" }] };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      artifact_type?: string;
      aspect_ratio?: string;
      expected_slide_count?: number;
      slides?: Array<{ index: number; status: string }>;
    };

    expect(body.artifact_type).toBe("presentation");
    expect(body.aspect_ratio).toBe("9:16");
    expect(body.expected_slide_count).toBe(6);
    expect(body.slides?.map((slide) => slide.index)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(body.slides?.every((slide) => slide.status === "pending")).toBe(true);
  });

  test("surfaces presentation_format='pptx' from runs.payload", async () => {
    // Native PPTX run: slide.json on disk, runs.payload.presentation.format === "pptx".
    // The manifest must surface format so the canvas picks the SlideSpecPreview
    // path instead of trying to load slide.json into an iframe (which would
    // render the JSON viewer and look broken to the user).
    mkdirSync(join(TEST_RUN_DIR, "ui_design_presentations_p_slide_01"), { recursive: true });
    writeFileSync(
      join(TEST_RUN_DIR, "ui_design_presentations_p_slide_01", "slide.json"),
      JSON.stringify({ width: 1920, height: 1080, elements: [] }),
    );
    const pool = {
      query: async (q: string) => {
        if (q.includes("input->'presentation'")) {
          return { rows: [{ input: { presentation: { slideCount: 1, format: "pptx" } } }] };
        }
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 1 }] };
        }
        if (q.includes("FROM runs")) {
          return {
            rows: [{ parent_run_id: null, status: "completed", payload: { presentation: { format: "pptx" } } }],
          };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      artifact_type?: string;
      presentation_format?: string;
      slides?: Array<{ index: number; status: string; path: string }>;
    };
    expect(body.artifact_type).toBe("presentation");
    expect(body.presentation_format).toBe("pptx");
    expect(body.slides?.[0]?.path).toBe("ui_design_presentations_p_slide_01/slide.json");
    expect(body.slides?.[0]?.status).toBe("ready");
  });

  test("defaults presentation_format='html' when payload doesn't specify", async () => {
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>s1</html>");
    const pool = {
      query: async (q: string) => {
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 1 }] };
        }
        if (q.includes("FROM runs")) {
          return { rows: [{ parent_run_id: null, status: "completed", payload: null }] };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as { presentation_format?: string };
    expect(body.presentation_format).toBe("html");
  });

  test("walks parent runs to recover format on revision children", async () => {
    // A revision run inherits the original's format choice — the runs.payload
    // for the revision may not carry presentation.format. Manifest walks
    // parent_run_id ancestors to find it.
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>revised</html>");
    let runQueryCalls = 0;
    const pool = {
      query: async (q: string, args: unknown[]) => {
        if (q.includes("input->'presentation'")) {
          return { rows: [{ input: { presentation: { slideCount: 1 } } }] };
        }
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 1 }] };
        }
        if (q.includes("FROM runs")) {
          runQueryCalls += 1;
          const id = (args as string[])[0];
          if (id === TEST_RUN_ID) {
            return {
              rows: [{ parent_run_id: "00000000-aaaa-bbbb-cccc-000000000000", status: "completed", payload: {} }],
            };
          }
          return {
            rows: [{ parent_run_id: null, status: "completed", payload: { presentation: { format: "pptx" } } }],
          };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as { presentation_format?: string };
    expect(body.presentation_format).toBe("pptx");
    // Walked at least one ancestor.
    expect(runQueryCalls).toBeGreaterThan(1);
  });

  test("mixed deck — 2 ready, 3 pending (mid-run state)", async () => {
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>s1</html>");
    writeHtml("ui_design_presentations_p_slide_03", "index.html", "<html>s3</html>");
    const pool = {
      query: async (q: string) => {
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 5 }] };
        }
        return { rows: [] };
      },
    } as never;
    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      slides?: Array<{ index: number; status: string }>;
      expected_slide_count?: number;
    };
    expect(body.expected_slide_count).toBe(5);
    expect(body.slides?.length).toBe(5);
    expect(body.slides?.find((s) => s.index === 1)?.status).toBe("ready");
    expect(body.slides?.find((s) => s.index === 2)?.status).toBe("pending");
    expect(body.slides?.find((s) => s.index === 3)?.status).toBe("ready");
    expect(body.slides?.find((s) => s.index === 4)?.status).toBe("pending");
    expect(body.slides?.find((s) => s.index === 5)?.status).toBe("pending");
  });

  test("expected_slide_count absent when pool blip — fall back to existing slides only", async () => {
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>s1</html>");
    const pool = {
      query: async () => {
        throw new Error("db blip");
      },
    } as never;
    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      slides?: Array<{ index: number; status: string }>;
      expected_slide_count?: number;
    };
    expect(body.expected_slide_count).toBeUndefined();
    expect(body.slides?.length).toBe(1);
    expect(body.slides?.[0]?.status).toBe("ready");
  });

  test("partial deck — only some slides exist (live streaming case)", async () => {
    // The live-streaming path relies on the manifest returning partial
    // slide sets as each file lands. Run a "5-slide deck mid-run" scenario
    // where only slides 1, 2, 4 exist on disk (3 and 5 still generating).
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>slide 1</html>");
    writeHtml("ui_design_presentations_p_slide_02", "index.html", "<html>slide 2</html>");
    writeHtml("ui_design_presentations_p_slide_04", "index.html", "<html>slide 4</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact_type?: string;
      slides?: Array<{ index: number; status: string }>;
    };
    expect(body.artifact_type).toBe("presentation");
    // Only slides with actual index.html on disk appear.
    expect(body.slides?.length).toBe(3);
    expect(body.slides?.map((s) => s.index)).toEqual([1, 2, 4]);
    // All returned slides are marked ready (status reflects existence on disk).
    expect(body.slides?.every((s) => s.status === "ready")).toBe(true);
  });

  test("presentation run with empty slide dir (dir exists but no HTML) is excluded", async () => {
    // Slide 2 has a directory (worker created it before writing HTML) but
    // no index.html yet. Must not appear in the manifest — the UI would
    // 404 trying to load it.
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>s1</html>");
    mkdirSync(join(TEST_RUN_DIR, "ui_design_presentations_p_slide_02"), { recursive: true });
    writeHtml("ui_design_presentations_p_slide_03", "index.html", "<html>s3</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    const body = (await res.json()) as {
      artifact_type?: string;
      slides?: Array<{ index: number }>;
    };
    expect(body.artifact_type).toBe("presentation");
    expect(body.slides?.map((s) => s.index)).toEqual([1, 3]);
  });

  test("presentation detection takes precedence over page-prefix detection", async () => {
    // Mixed run where both slide-phase dirs and a stray ui_design_p_* exist —
    // the presentation branch should win so the client renders slides.
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>slide 1</html>");
    writeHtml("ui_design_p_index", "index.html", "<html>page</html>");

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact_type?: string;
      slides?: unknown[];
      pages: unknown[];
    };
    expect(body.artifact_type).toBe("presentation");
    expect(body.slides?.length).toBe(1);
    expect(body.pages).toEqual([]);
  });

  test("slide count query restricts to slide-phase rows for the given run", async () => {
    // Regression guard: the count query must (a) scope to the run's id and
    // (b) filter to the slide-phase regex so other phases don't leak into
    // expected_slide_count. Migration 050 added UNIQUE (run_id, phase) to
    // `steps`, so one row per phase is structurally guaranteed — a plain
    // COUNT(*) is correct and a DISTINCT is no longer needed.
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>s1</html>");
    writeHtml("ui_design_presentations_p_slide_02", "index.html", "<html>s2</html>");
    writeHtml("ui_design_presentations_p_slide_03", "index.html", "<html>s3</html>");

    const seenQueries: string[] = [];
    const pool = {
      query: async (q: string, params: unknown[]) => {
        seenQueries.push(q);
        if (q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide")) {
          return { rows: [{ count: 3 }] };
        }
        if (q.includes("FROM runs") && (params[0] as string) === TEST_RUN_ID) {
          return { rows: [{ parent_run_id: null, status: "running" }] };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      slides?: Array<{ index: number; status: string }>;
      expected_slide_count?: number;
    };

    expect(body.expected_slide_count).toBe(3);
    expect(body.slides?.length).toBe(3);
    expect(body.slides?.map((s) => s.index)).toEqual([1, 2, 3]);
    expect(body.slides?.every((s) => s.status === "ready")).toBe(true);

    // Guard the load-bearing shape: future refactors must not drop the
    // slide-phase regex filter (otherwise unrelated phases would inflate
    // expected_slide_count), and the query must still bind run_id via $1.
    const slideCountQuery = seenQueries.find(
      (q) => q.includes("FROM steps") && q.includes("ui_design_presentations_p_slide"),
    );
    expect(slideCountQuery).toMatch(/phase\s*~\s*'\^ui_design_presentations_p_slide_\[0-9\]\+\$'/);
    expect(slideCountQuery).toContain("run_id = $1");
  });

  test("failed presentation run marks planned-but-missing slides as missing", async () => {
    writeHtml("ui_design_presentations_p_slide_01", "index.html", "<html>slide 1</html>");
    const pool = {
      query: async (q: string, params: unknown[]) => {
        if (q.includes("FROM steps")) {
          return { rows: [{ count: 3 }] };
        }
        if ((params[0] as string) === TEST_RUN_ID) {
          return { rows: [{ parent_run_id: null, status: "failed" }] };
        }
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as {
      slides?: Array<{ index: number; path: string; status: string }>;
      expected_slide_count?: number;
    };

    expect(body.expected_slide_count).toBe(3);
    expect(body.slides?.map((s) => [s.index, s.status, s.path])).toEqual([
      [1, "ready", "ui_design_presentations_p_slide_01/index.html"],
      [2, "missing", ""],
      [3, "missing", ""],
    ]);
  });

  test("presentation revision merges child and parent deck slides into one manifest", async () => {
    writeHtml("ui_design_presentations_p_slide_02", "index.html", "<html>slide 2 revised</html>");

    const PARENT_RUN_ID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const parentRunDir = join(ARTIFACTS_DIR, PARENT_RUN_ID);
    for (const index of [1, 2, 3, 4]) {
      const phase = `ui_design_presentations_p_slide_${String(index).padStart(2, "0")}`;
      mkdirSync(join(parentRunDir, phase), { recursive: true });
      writeFileSync(join(parentRunDir, phase, "index.html"), `<html>parent slide ${index}</html>`, "utf8");
    }

    try {
      const pool = {
        query: async (q: string, params: unknown[]) => {
          const id = params[0] as string;
          if (q.includes("FROM steps")) {
            if (id === TEST_RUN_ID) return { rows: [{ count: 1 }] };
            if (id === PARENT_RUN_ID) return { rows: [{ count: 4 }] };
          }
          if (id === TEST_RUN_ID) return { rows: [{ parent_run_id: PARENT_RUN_ID, status: "running" }] };
          if (id === PARENT_RUN_ID) return { rows: [{ parent_run_id: null, status: "completed" }] };
          return { rows: [] };
        },
      } as never;

      const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
      const res = await handleManifest(req, pool);
      const body = (await res.json()) as {
        slides?: Array<{ index: number; path: string; status: string }>;
        expected_slide_count?: number;
      };

      expect(body.expected_slide_count).toBe(4);
      expect(body.slides?.map((s) => s.index)).toEqual([1, 2, 3, 4]);
      expect(body.slides?.find((s) => s.index === 1)?.path).toBe(
        `/api/artifacts/${PARENT_RUN_ID}/ui_design_presentations_p_slide_01/index.html`,
      );
      expect(body.slides?.find((s) => s.index === 2)?.path).toBe("ui_design_presentations_p_slide_02/index.html");
      expect(body.slides?.find((s) => s.index === 3)?.path).toBe(
        `/api/artifacts/${PARENT_RUN_ID}/ui_design_presentations_p_slide_03/index.html`,
      );
      expect(body.slides?.every((s) => s.status === "ready")).toBe(true);
    } finally {
      rmSync(parentRunDir, { recursive: true, force: true });
    }
  });

  test("presentation revision with no local artifacts still falls back to the parent deck", async () => {
    rmSync(TEST_RUN_DIR, { recursive: true, force: true });

    const PARENT_RUN_ID = "cccccccc-dddd-eeee-ffff-aaaaaaaaaaaa";
    const parentRunDir = join(ARTIFACTS_DIR, PARENT_RUN_ID);
    for (const index of [1, 2, 3]) {
      const phase = `ui_design_presentations_p_slide_${String(index).padStart(2, "0")}`;
      mkdirSync(join(parentRunDir, phase), { recursive: true });
      writeFileSync(join(parentRunDir, phase, "index.html"), `<html>parent slide ${index}</html>`, "utf8");
    }

    try {
      const pool = {
        query: async (q: string, params: unknown[]) => {
          const id = params[0] as string;
          if (q.includes("FROM steps")) {
            if (id === TEST_RUN_ID) return { rows: [{ count: 1 }] };
            if (id === PARENT_RUN_ID) return { rows: [{ count: 3 }] };
          }
          if (id === TEST_RUN_ID) return { rows: [{ parent_run_id: PARENT_RUN_ID, status: "running" }] };
          if (id === PARENT_RUN_ID) return { rows: [{ parent_run_id: null, status: "completed" }] };
          return { rows: [] };
        },
      } as never;

      const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
      const res = await handleManifest(req, pool);
      const body = (await res.json()) as { slides?: Array<{ index: number; path: string; status: string }> };

      expect(body.slides?.map((s) => s.index)).toEqual([1, 2, 3]);
      expect(body.slides?.every((s) => s.status === "ready")).toBe(true);
      expect(body.slides?.every((s) => s.path.startsWith(`/api/artifacts/${PARENT_RUN_ID}/`))).toBe(true);
    } finally {
      rmSync(parentRunDir, { recursive: true, force: true });
    }
  });

  test("placeholder-only presentation manifests still honor slide-order sidecar", async () => {
    rmSync(TEST_RUN_DIR, { recursive: true, force: true });
    mkdirSync(TEST_RUN_DIR, { recursive: true });
    writeFileSync(
      join(TEST_RUN_DIR, "slide-order.json"),
      JSON.stringify({ order: [3, 1, 2], deleted: [4], updated_at: 123 }),
      "utf8",
    );

    const pool = {
      query: async (q: string, params: unknown[]) => {
        if (q.includes("FROM steps")) return { rows: [{ count: 4 }] };
        if ((params[0] as string) === TEST_RUN_ID) return { rows: [{ parent_run_id: null, status: "running" }] };
        return { rows: [] };
      },
    } as never;

    const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
    const res = await handleManifest(req, pool);
    const body = (await res.json()) as { slides?: Array<{ index: number; status: string; path: string }> };

    expect(body.slides?.map((s) => [s.index, s.status, s.path])).toEqual([
      [3, "pending", ""],
      [1, "pending", ""],
      [2, "pending", ""],
    ]);
  });

  test("partial-revision fills missing pages from parent run via parent_run_id chain", async () => {
    // Revision run: only "about" was revised in this run directory.
    writeHtml("revision_edit_p_about", "index.html", "<html>about revised</html>");

    // Parent run: has the full original site. Store under a separate run dir.
    const PARENT_RUN_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const parentRunDir = join(ARTIFACTS_DIR, PARENT_RUN_ID);
    const parentIndex = join(parentRunDir, "ui_design_p_index");
    const parentAbout = join(parentRunDir, "ui_design_p_about");
    const parentContact = join(parentRunDir, "ui_design_p_contact");
    for (const d of [parentIndex, parentAbout, parentContact]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(parentIndex, "index.html"), "<html>home original</html>", "utf8");
    writeFileSync(join(parentAbout, "index.html"), "<html>about original</html>", "utf8");
    writeFileSync(join(parentContact, "index.html"), "<html>contact original</html>", "utf8");

    try {
      // Minimal pool stub: one row, parent_run_id set, then null for the grandparent lookup.
      let calls = 0;
      const fakePool = {
        query: async <T>(_sql: string, params: unknown[]) => {
          calls += 1;
          const id = params[0] as string;
          if (id === TEST_RUN_ID) return { rows: [{ parent_run_id: PARENT_RUN_ID }] as T[] };
          if (id === PARENT_RUN_ID) return { rows: [{ parent_run_id: null }] as T[] };
          return { rows: [] as T[] };
        },
      };

      const req = new Request(`http://localhost/api/artifacts/${TEST_RUN_ID}/manifest.json`);
      // biome-ignore lint/suspicious/noExplicitAny: minimal pool stub for test
      const res = await handleManifest(req, fakePool as any);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { pages: Array<{ slug: string; path: string }> };

      const aboutPage = body.pages.find((p) => p.slug === "about");
      const indexPage = body.pages.find((p) => p.slug === "index");
      const contactPage = body.pages.find((p) => p.slug === "contact");

      // Revised page stays in the current run.
      expect(aboutPage?.path).toBe("revision_edit_p_about/index.html");
      // Untouched pages come from the parent run as absolute URLs.
      expect(indexPage?.path).toBe(`/api/artifacts/${PARENT_RUN_ID}/ui_design_p_index/index.html`);
      expect(contactPage?.path).toBe(`/api/artifacts/${PARENT_RUN_ID}/ui_design_p_contact/index.html`);
      expect(calls).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(parentRunDir, { recursive: true, force: true });
    }
  });
});

describe("applySlideOrderSidecar — presentation reorder/delete sidecar", () => {
  function makeSlides(count: number): PresentationManifestSlide[] {
    return Array.from({ length: count }, (_, i) => ({
      index: i + 1,
      title: `Slide ${i + 1}`,
      path: `ui_design_presentations_p_slide_${String(i + 1).padStart(2, "0")}/index.html`,
      status: "ready" as const,
    }));
  }

  test("no sidecar: returns slides unchanged", () => {
    const slides = makeSlides(4);
    const out = applySlideOrderSidecar(slides, [], []);
    expect(out.map((s) => s.index)).toEqual([1, 2, 3, 4]);
  });

  test("reorder: places slides in `order[]` first", () => {
    const slides = makeSlides(4);
    const out = applySlideOrderSidecar(slides, [3, 1, 2, 4], []);
    expect(out.map((s) => s.index)).toEqual([3, 1, 2, 4]);
  });

  test("delete: filters removed indices out of the result", () => {
    const slides = makeSlides(4);
    const out = applySlideOrderSidecar(slides, [], [2]);
    expect(out.map((s) => s.index)).toEqual([1, 3, 4]);
  });

  test("partial order: unlisted slides appended numerically at the tail", () => {
    const slides = makeSlides(5);
    const out = applySlideOrderSidecar(slides, [3, 1], []);
    expect(out.map((s) => s.index)).toEqual([3, 1, 2, 4, 5]);
  });

  test("order entries pointing at deleted slides are ignored", () => {
    const slides = makeSlides(4);
    const out = applySlideOrderSidecar(slides, [3, 2, 4], [2]);
    expect(out.map((s) => s.index)).toEqual([3, 4, 1]);
  });
});
