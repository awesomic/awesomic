/**
 * Tests for the AI Video Studio API client.
 *
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import * as v from "valibot";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

import { ApiError } from "../client";
import {
  applyVideoStoryboard,
  assertSameOriginPutUrl,
  draftVideoStoryboard,
  extractQualityReport,
  getOrCreateVideoAgentTask,
  imageStreamUpload,
  isExportAlreadyInFlightError,
  isJobAlreadyInFlightError,
  isVideoGraphConflictError,
  previewVideoStoryboard,
  saveVideoProjectGraph,
  swapClip,
  updateVideoProject,
  VideoAssetSchema,
  VideoGenerationJobSchema,
  VideoGraphEdgeSchema,
  VideoProjectSchema,
  VideoQualityReportSchema,
  videoAssetUrl,
  videoEventsUrl,
} from "../video-studio";

describe("Video Studio agent chat API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("gets or creates the task bound to one video project", async () => {
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      expect(url).toBe("/api/video-projects/video-1/agent-task");
      expect(init?.method).toBe("POST");
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ task_id: "task-1", created: false }),
      } as Response);
    }) as typeof fetch;

    await expect(getOrCreateVideoAgentTask("video-1")).resolves.toEqual({ taskId: "task-1", created: false });
  });
});

describe("Video Studio project model policy API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends camelCase exclusions through the API boundary and parses the persisted response", async () => {
    let body: Record<string, unknown> | null = null;
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            video_project: {
              id: "00000000-0000-0000-0000-000000000001",
              team_id: "00000000-0000-0000-0000-000000000010",
              created_by: null,
              title: "No Seedance",
              platform: "tiktok",
              aspect_ratio: "9:16",
              duration_target_seconds: 15,
              objective: null,
              brand_notes: null,
              excluded_video_models: ["bytedance/seedance-2.0"],
              final_export_asset_id: null,
              export_stale: false,
              graph_revision: 0,
              status: "draft",
              schema_version: 1,
              created_at: "2026-05-19T12:00:00Z",
              updated_at: "2026-05-19T12:00:00Z",
            },
          }),
      } as Response);
    }) as typeof fetch;

    const project = await updateVideoProject("video-1", {
      excludedVideoModels: ["bytedance/seedance-2.0"],
    });

    expect(body).toEqual({ excluded_video_models: ["bytedance/seedance-2.0"] });
    expect(project.excludedVideoModels).toEqual(["bytedance/seedance-2.0"]);
  });
});

describe("VideoQualityReportSchema + extractQualityReport", () => {
  const ok = { status: "OK", rationale: "fine" };
  const report = {
    hook: ok,
    messageClarity: ok,
    visualConsistency: ok,
    cta: ok,
    platformCompliance: ok,
    safeZones: ok,
    overallVerdict: "PASS",
    summary: "looks good",
  };

  it("accepts a well-formed report (camelCase, post-conversion)", () => {
    expect(v.safeParse(VideoQualityReportSchema, report).success).toBe(true);
  });

  it("rejects an unknown verdict (enum drift would mask a backend bug)", () => {
    expect(v.safeParse(VideoQualityReportSchema, { ...report, overallVerdict: "GREAT" }).success).toBe(false);
  });

  it("extractQualityReport pulls a validated report off asset metadata", () => {
    expect(extractQualityReport({ qualityReport: report })?.overallVerdict).toBe("PASS");
  });

  it("accepts a complete frame-backed PASS with explicit semantic findings and confidence", () => {
    const pass = { status: "PASS", rationale: "Verified in rendered frames." };
    const visualReport = {
      ...report,
      hook: pass,
      messageClarity: pass,
      visualConsistency: pass,
      cta: pass,
      platformCompliance: pass,
      safeZones: pass,
      requiredContent: { status: "PASS", rationale: "Exact text STUDIO ROCKS is visible." },
      requestedMotion: { status: "PASS", rationale: "The text visibly changes position." },
      continuity: { status: "PASS", rationale: "The subject remains stable across the cut." },
      confidence: 0.92,
      reviewMode: "visual",
      evidenceFrames: [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({ atSeconds })),
    };

    const parsed = v.safeParse(VideoQualityReportSchema, visualReport);

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.overallVerdict).toBe("PASS");
      expect(parsed.output.requiredContent.status).toBe("PASS");
    }
  });

  it("keeps a legacy visual report readable but revokes its unproven PASS", () => {
    const parsed = v.safeParse(VideoQualityReportSchema, {
      ...report,
      reviewMode: "visual",
      evidenceFrames: [0, 5, 9.96].map((atSeconds) => ({ atSeconds })),
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.overallVerdict).toBe("FAILED");
      expect(parsed.output.requiredContent.status).toBe("UNVERIFIED");
      expect(parsed.output.confidence).toBe(0);
    }
  });

  it("never trusts a visual PASS when a semantic claim is unverified", () => {
    const parsed = v.safeParse(VideoQualityReportSchema, {
      ...report,
      requiredContent: { status: "OK", rationale: "Exact text is visible." },
      requestedMotion: { status: "UNVERIFIED", rationale: "Motion is not established." },
      continuity: { status: "OK", rationale: "Subject remains stable." },
      confidence: 0.9,
      reviewMode: "visual",
      evidenceFrames: [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({ atSeconds })),
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.output.overallVerdict).toBe("FAILED");
  });

  it("extractQualityReport returns null for absent or malformed reports", () => {
    expect(extractQualityReport({})).toBeNull();
    expect(extractQualityReport({ qualityReport: { hook: ok } })).toBeNull();
  });
});

describe("videoAssetUrl", () => {
  it("builds the /api-prefixed asset path", () => {
    expect(videoAssetUrl("proj-1", "asset-9")).toBe("/api/video-projects/proj-1/assets/asset-9");
  });
});

describe("videoEventsUrl", () => {
  it("builds the /api-prefixed SSE events path", () => {
    expect(videoEventsUrl("proj-1")).toBe("/api/video-projects/proj-1/events");
  });
});

describe("storyboard API client", () => {
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
    });
  });

  function installLocalStorage(): void {
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem: () => null },
      configurable: true,
    });
  }

  it("previews storyboard compositions with the backend wire shape and no confirmation flag", async () => {
    installLocalStorage();
    const captures: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            composition: { nodes: [], edges: [] },
            summary: {
              shot_count: 2,
              node_count: 7,
              edge_count: 6,
              keyframe_count: 4,
              reference_count: 2,
              compatibility_notes: ["Seedance supports keyframes."],
            },
            generation_node_ids: ["video-a", "video-b"],
            note: "Preview only.",
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const result = await previewVideoStoryboard("project-1", {
      title: "Launch",
      objective: "Show the build",
      platform: "tiktok",
      durationSeconds: 15,
      shotCount: 2,
      defaultModel: "bytedance/seedance-2.0-fast",
      frameMode: "keyframes_and_reference",
      shots: [
        {
          id: "shot-1",
          title: "Open",
          prompt: "Open on the empty lot.",
          firstKeyframePrompt: "Empty lot first frame.",
          lastKeyframePrompt: "Foundation last frame.",
          referencePrompt: "Modern construction reference.",
          model: "bytedance/seedance-2.0-fast",
        },
      ],
    });

    expect(captures[0]?.url).toBe("/api/video-projects/project-1/storyboard/preview");
    expect(captures[0]?.body).not.toHaveProperty("confirm_replace_graph");
    expect(captures[0]?.body).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      shots: [
        {
          first_keyframe_prompt: "Empty lot first frame.",
          last_keyframe_prompt: "Foundation last frame.",
          reference_prompt: "Modern construction reference.",
        },
      ],
    });
    expect(result.summary).toMatchObject({ nodeCount: 7, keyframeCount: 4, referenceCount: 2 });
    expect(result.summary.compatibilityNotes).toEqual(["Seedance supports keyframes."]);
  });

  it("drafts storyboard prompts through the AI draft endpoint", async () => {
    installLocalStorage();
    const captures: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            model: "openai/gpt-4o-mini",
            shots: [
              {
                title: "AI Hook",
                prompt: "Empty lot becomes a modern home.",
                first_keyframe_prompt: "Empty muddy lot.",
                last_keyframe_prompt: "Finished modern home.",
                reference_prompt: "Realistic construction TikTok.",
                model: "bytedance/seedance-2.0-fast",
                seconds: 3,
              },
            ],
            note: "AI draft only.",
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const result = await draftVideoStoryboard("project-1", {
      title: "Launch",
      objective: "Show the build",
      platform: "tiktok",
      durationSeconds: 15,
      shotCount: 5,
      defaultModel: "bytedance/seedance-2.0-fast",
      frameMode: "keyframes_and_reference",
      shots: [],
    });

    expect(captures[0]?.url).toBe("/api/video-projects/project-1/storyboard/draft");
    expect(captures[0]?.body).toMatchObject({
      title: "Launch",
      objective: "Show the build",
      duration_seconds: 15,
      shot_count: 5,
      default_model: "bytedance/seedance-2.0-fast",
      frame_mode: "keyframes_and_reference",
    });
    expect(result.shots[0]).toMatchObject({
      title: "AI Hook",
      prompt: "Empty lot becomes a modern home.",
      firstKeyframePrompt: "Empty muddy lot.",
      lastKeyframePrompt: "Finished modern home.",
      referencePrompt: "Realistic construction TikTok.",
      seconds: 3,
    });
  });

  it("applies storyboard compositions with explicit graph replacement confirmation", async () => {
    installLocalStorage();
    const captures: Array<{ body: Record<string, unknown> }> = [];
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      captures.push({ body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            video_project_id: "project-1",
            current_revision: 4,
            summary: {
              shot_count: 1,
              node_count: 4,
              edge_count: 3,
              keyframe_count: 2,
              reference_count: 1,
              compatibility_notes: [],
            },
            node_count: 4,
            edge_count: 3,
            generation_node_ids: ["video-a"],
            sequence_node_id: "sequence-a",
            note: "Graph saved only.",
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const result = await applyVideoStoryboard(
      "project-1",
      {
        title: "Launch",
        objective: "Show the build",
        platform: "tiktok",
        durationSeconds: 15,
        shotCount: 1,
        defaultModel: "bytedance/seedance-2.0-fast",
        frameMode: "keyframes",
        shots: [
          {
            id: "shot-1",
            title: "Open",
            prompt: "Open on the empty lot.",
            firstKeyframePrompt: "Empty lot first frame.",
            lastKeyframePrompt: "Foundation last frame.",
            referencePrompt: "Modern construction reference.",
            model: "",
          },
        ],
      },
      { baseRevision: 3, clientMutationId: "00000000-0000-4000-8000-000000000009" },
    );

    expect(captures[0]?.body).toMatchObject({
      confirm_replace_graph: true,
      base_revision: 3,
      client_mutation_id: "00000000-0000-4000-8000-000000000009",
      shots: [{ first_keyframe_prompt: "Empty lot first frame.", last_keyframe_prompt: "Foundation last frame." }],
    });
    expect(captures[0]?.body.shots).not.toEqual([expect.objectContaining({ reference_prompt: expect.any(String) })]);
    expect(result.sequenceNodeId).toBe("sequence-a");
    expect(result.currentRevision).toBe(4);
    expect(result.note).toContain("Graph saved");
  });
});

describe("VideoProjectSchema", () => {
  const base = {
    id: "00000000-0000-0000-0000-000000000001",
    teamId: "00000000-0000-0000-0000-000000000010",
    createdBy: null,
    title: "Launch teaser",
    platform: "tiktok",
    aspectRatio: "9:16",
    durationTargetSeconds: 15,
    objective: null,
    brandNotes: null,
    excludedVideoModels: [],
    finalExportAssetId: null,
    exportStale: false,
    graphRevision: 0,
    status: "draft",
    schemaVersion: 1,
    createdAt: "2026-05-19T12:00:00Z",
    updatedAt: "2026-05-19T12:00:00Z",
  };

  it("accepts a minimal draft project (camelCase, post-conversion)", () => {
    expect(v.safeParse(VideoProjectSchema, base).success).toBe(true);
  });

  it("rejects a project missing export_stale (boundary drift would hide the flag)", () => {
    const { exportStale: _omit, ...noStale } = base;
    expect(v.safeParse(VideoProjectSchema, noStale).success).toBe(false);
  });

  it("rejects an unknown platform (silent enum drift would mask a backend bug)", () => {
    expect(v.safeParse(VideoProjectSchema, { ...base, platform: "myspace" }).success).toBe(false);
  });

  it("rejects an unknown aspect ratio", () => {
    expect(v.safeParse(VideoProjectSchema, { ...base, aspectRatio: "21:9" }).success).toBe(false);
  });
});

describe("VideoGraphEdgeSchema", () => {
  it("accepts a well-formed edge", () => {
    const result = v.safeParse(VideoGraphEdgeSchema, {
      id: "e1",
      sourceNodeId: "n1",
      sourceHandle: "out",
      targetNodeId: "n2",
      targetHandle: "in",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an edge missing a handle", () => {
    const result = v.safeParse(VideoGraphEdgeSchema, {
      id: "e1",
      sourceNodeId: "n1",
      sourceHandle: "out",
      targetNodeId: "n2",
    });
    expect(result.success).toBe(false);
  });
});

describe("VideoAssetSchema", () => {
  const base = {
    id: "a1",
    nodeId: null,
    kind: "generated_clip",
    variantGroupId: null,
    storagePath: "team/proj/a1.mp4",
    mimeType: "video/mp4",
    sizeBytes: 1024,
    width: 1080,
    height: 1920,
    durationSeconds: 4,
    metadata: {},
    createdAt: "2026-05-19T12:00:00Z",
  };

  it("accepts a generated clip asset", () => {
    expect(v.safeParse(VideoAssetSchema, base).success).toBe(true);
  });

  it("accepts sizeBytes as a string (BIGINT precision-safe wire form)", () => {
    expect(v.safeParse(VideoAssetSchema, { ...base, sizeBytes: "1099511627776" }).success).toBe(true);
  });

  it("accepts durationSeconds as a string (NUMERIC comes back from pg as a string)", () => {
    expect(v.safeParse(VideoAssetSchema, { ...base, durationSeconds: "8" }).success).toBe(true);
  });

  it("rejects an unknown asset kind", () => {
    expect(v.safeParse(VideoAssetSchema, { ...base, kind: "thumbnail" }).success).toBe(false);
  });
});

describe("VideoGenerationJobSchema", () => {
  it("accepts a polling video job with a provider id and cost", () => {
    const result = v.safeParse(VideoGenerationJobSchema, {
      id: "j1",
      nodeId: "n1",
      jobType: "video",
      status: "polling",
      providerJobId: "or-123",
      model: "veo-3.1-lite",
      costUsd: "0.42",
      input: { imageUrl: "x" },
      resultAssetId: null,
      error: null,
      attempts: 1,
      createdAt: "2026-05-19T12:00:00Z",
      updatedAt: "2026-05-19T12:01:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("accepts an expired provider job as a terminal status", () => {
    const result = v.safeParse(VideoGenerationJobSchema, {
      id: "j1",
      nodeId: "n1",
      jobType: "video",
      status: "expired",
      providerJobId: "or-123",
      model: "veo-3.1-lite",
      costUsd: null,
      input: { prompt: "water background" },
      resultAssetId: null,
      error: "provider TTL elapsed",
      attempts: 1,
      createdAt: "2026-05-19T12:00:00Z",
      updatedAt: "2026-05-19T12:01:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an unknown job status", () => {
    const result = v.safeParse(VideoGenerationJobSchema, {
      id: "j1",
      nodeId: null,
      jobType: "export",
      status: "stalled",
      providerJobId: null,
      model: null,
      costUsd: null,
      input: {},
      resultAssetId: null,
      error: null,
      attempts: 0,
      createdAt: "2026-05-19T12:00:00Z",
      updatedAt: "2026-05-19T12:00:00Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("assertSameOriginPutUrl", () => {
  it("accepts a root-relative path", () => {
    expect(() => assertSameOriginPutUrl("/api/video-projects/p/images/u/stream-upload")).not.toThrow();
  });

  it("rejects an absolute URL", () => {
    expect(() => assertSameOriginPutUrl("https://attacker.example/x")).toThrow(/upload_url_untrusted/);
  });

  it("rejects a protocol-relative URL", () => {
    expect(() => assertSameOriginPutUrl("//attacker.example/x")).toThrow(/protocol-relative/);
  });

  it("rejects a non-rooted path and CR/LF injection", () => {
    expect(() => assertSameOriginPutUrl("images/u")).toThrow(/root-relative/);
    expect(() => assertSameOriginPutUrl("/api/x\r\nHost: evil")).toThrow(/CR\/LF/);
  });

  it("rejects an empty value", () => {
    expect(() => assertSameOriginPutUrl("")).toThrow(/missing putUrl/);
  });
});

describe("imageStreamUpload", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(response: { ok: boolean; status?: number; json: unknown }): {
    captures: Array<{ url: string; method: string; headers: Record<string, string> }>;
    fetchMock: typeof fetch;
  } {
    const captures: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fn = mock((url: string, init?: RequestInit) => {
      captures.push({
        url,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return Promise.resolve({
        ok: response.ok,
        status: response.status ?? (response.ok ? 200 : 500),
        json: () => Promise.resolve(response.json),
      } as unknown as Response);
    }) as unknown as typeof fetch;
    return { captures, fetchMock: fn };
  }

  it("PUTs the blob to the server-issued putUrl and returns the ack", async () => {
    const h = mockFetch({ ok: true, json: { upload_id: "u-1", etag: "abc" } });
    globalThis.fetch = h.fetchMock;

    const result = await imageStreamUpload("/api/video-projects/p/images/u-1/stream-upload", new Blob(["x"]));

    expect(h.captures).toHaveLength(1);
    expect(h.captures[0].url).toBe("/api/video-projects/p/images/u-1/stream-upload");
    expect(h.captures[0].method).toBe("PUT");
    expect(result).toEqual({ uploadId: "u-1", etag: "abc" });
  });

  it("rejects an untrusted putUrl before reaching fetch", async () => {
    const h = mockFetch({ ok: true, json: {} });
    globalThis.fetch = h.fetchMock;

    await expect(imageStreamUpload("https://attacker.example/x", new Blob(["x"]))).rejects.toThrow(
      /upload_url_untrusted/,
    );
    expect(h.captures).toHaveLength(0);
  });

  it("throws ApiError with the structured body on a 413 cap", async () => {
    const h = mockFetch({ ok: false, status: 413, json: { error: "payload_too_large", max_bytes: 10_485_760 } });
    globalThis.fetch = h.fetchMock;

    let caught: unknown = null;
    try {
      await imageStreamUpload("/api/video-projects/p/images/u-1/stream-upload", new Blob(["x"]));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as InstanceType<typeof ApiError>).status).toBe(413);
    expect((caught as InstanceType<typeof ApiError>).body).toMatchObject({ error: "payload_too_large" });
  });

  it("forwards an AbortSignal so the caller can cancel mid-upload", async () => {
    let receivedSignal: AbortSignal | undefined;
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as unknown as Response);
    }) as unknown as typeof fetch;

    const ac = new AbortController();
    await imageStreamUpload("/api/video-projects/p/images/u-1/stream-upload", new Blob(["x"]), {
      signal: ac.signal,
    });
    expect(receivedSignal).toBe(ac.signal);
  });
});

describe("saveVideoProjectGraph — wire format", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function captureBody(): { bodyOf: () => Record<string, unknown> } {
    let raw = "";
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      raw = typeof init?.body === "string" ? init.body : "";
      return Promise.resolve({
        ok: true,
        status: 200,
        // Server responds snake_case on the wire — the client must return camelCase.
        json: () => Promise.resolve({ video_project_id: "p", node_count: 1, edge_count: 1, current_revision: 8 }),
      } as unknown as Response);
    }) as unknown as typeof fetch;
    return { bodyOf: () => JSON.parse(raw) as Record<string, unknown> };
  }

  it("preserves node config verbatim (camelCase) while snake-casing the envelope", async () => {
    // The blocker: camel→snake conversion mangled node config, so an image_input's
    // {assetId} became {asset_id}; the worker reads cfg.assetId → image silently dropped.
    const h = captureBody();
    const result = await saveVideoProjectGraph("p", {
      baseRevision: 7,
      clientMutationId: "99999999-9999-4999-8999-999999999999",
      nodes: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          nodeType: "image_input",
          position: { x: 0, y: 0 },
          config: { assetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", assetLabel: "hero.png" },
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          nodeType: "clip_sequence",
          position: { x: 320, y: 0 },
          config: { clipAssetIds: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"] },
        },
      ],
      edges: [
        {
          sourceNodeId: "11111111-1111-4111-8111-111111111111",
          sourceHandle: "out",
          targetNodeId: "22222222-2222-4222-8222-222222222222",
          targetHandle: "clip",
        },
      ],
    });

    const body = h.bodyOf();
    const nodes = body.nodes as Array<Record<string, unknown>>;
    const edges = body.edges as Array<Record<string, unknown>>;

    // Envelope is snake_case on the wire.
    expect(nodes[0].node_type).toBe("image_input");
    expect(edges[0].source_node_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(edges[0].target_handle).toBe("clip");
    expect(body.base_revision).toBe(7);
    expect(body.client_mutation_id).toBe("99999999-9999-4999-8999-999999999999");

    // Config keys are preserved verbatim — the worker reads them as camelCase.
    const imgConfig = nodes[0].config as Record<string, unknown>;
    expect(imgConfig.assetId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(imgConfig.assetLabel).toBe("hero.png");
    expect("asset_id" in imgConfig).toBe(false);

    const seqConfig = nodes[1].config as Record<string, unknown>;
    expect(seqConfig.clipAssetIds).toEqual(["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);
    expect("clip_asset_ids" in seqConfig).toBe(false);

    // Response snake→camel mapping still returns the camelCase result type.
    expect(result).toEqual({ videoProjectId: "p", nodeCount: 1, edgeCount: 1, currentRevision: 8 });
  });
});

describe("swapClip", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses the authoritative graph revision returned by the swap transaction", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            clip_asset_ids: ["clip-new"],
            export_stale: true,
            current_revision: 9,
          }),
      } as unknown as Response),
    ) as unknown as typeof fetch;

    await expect(
      swapClip("project-1", "sequence-1", { oldAssetId: "clip-old", newAssetId: "clip-new" }),
    ).resolves.toEqual({ clipAssetIds: ["clip-new"], exportStale: true, currentRevision: 9 });
  });
});

describe("error type guards", () => {
  it("isVideoGraphConflictError exposes the authoritative revision", () => {
    const err = new ApiError({
      status: 409,
      body: { code: "VIDEO_GRAPH_CONFLICT", current_revision: 12 },
    });
    expect(isVideoGraphConflictError(err)).toBe(true);
  });

  it("isJobAlreadyInFlightError matches a 409 with code JOB_ALREADY_IN_FLIGHT", () => {
    const err = new ApiError({ status: 409, body: { code: "JOB_ALREADY_IN_FLIGHT" } });
    expect(isJobAlreadyInFlightError(err)).toBe(true);
  });

  it("isJobAlreadyInFlightError rejects a 409 with a different code", () => {
    expect(isJobAlreadyInFlightError(new ApiError({ status: 409, body: { code: "EXPORT_ALREADY_IN_FLIGHT" } }))).toBe(
      false,
    );
  });

  it("isJobAlreadyInFlightError rejects non-ApiError values", () => {
    expect(isJobAlreadyInFlightError(new Error("boom"))).toBe(false);
    expect(isJobAlreadyInFlightError(null)).toBe(false);
  });

  it("isExportAlreadyInFlightError matches a 409 with code EXPORT_ALREADY_IN_FLIGHT", () => {
    expect(
      isExportAlreadyInFlightError(new ApiError({ status: 409, body: { code: "EXPORT_ALREADY_IN_FLIGHT" } })),
    ).toBe(true);
  });

  it("isExportAlreadyInFlightError rejects a 409 with the job-level code and a 500", () => {
    expect(isExportAlreadyInFlightError(new ApiError({ status: 409, body: { code: "JOB_ALREADY_IN_FLIGHT" } }))).toBe(
      false,
    );
    expect(
      isExportAlreadyInFlightError(new ApiError({ status: 500, body: { code: "EXPORT_ALREADY_IN_FLIGHT" } })),
    ).toBe(false);
  });
});
