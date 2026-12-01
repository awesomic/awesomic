/**
 * Contract + parity tests for the single `video_graph_updated` builder.
 *
 * Parity has two halves, because the emitters live in separate processes:
 *   1. Behavioural — every emitter's own input shape is fed through the builder
 *      here and must yield the identical wire key set. This covers all FOUR
 *      emitter input shapes, including the two not yet wired (below).
 *   2. Source-level — each WIRED emitter file must import the builder and must
 *      not contain an inline `video_graph_updated` literal, so half (1) is the
 *      only shape it can publish (same cross-copy assertion style as the
 *      provider skill-tree parity gate, AGENTS.md § Conditional gotchas).
 *
 * Deliberately NOT yet wired, and therefore NOT in the source-level gate:
 * `tools/mcp-video-studio.ts` and `sandbox/proxy/video-studio.ts`. Both live
 * under the repo's agent-product path, so changing them obliges a real
 * agent-turn proof (Vercel sandbox + live provider) that this hotfix could not
 * produce. They still publish the pre-existing 3-key payload — valid for the
 * client, whose `originClientMutationId` is `optional(nullable(...))` and which
 * treats a missing origin id exactly as a remote edit. Converting them is a
 * follow-up PR that carries that proof.
 *
 * End-to-end behaviour per wired emitter is pinned in its own suite:
 * `api/routes/__tests__/video-studio.test.ts` (client save echoes its mutation
 * id) and `queue/__tests__/video-generation-worker.test.ts` (server-originated
 * stays null).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildVideoGraphUpdatedEvent,
  VIDEO_GRAPH_UPDATED_EVENT_TYPE,
  type VideoGraphUpdatedEventInput,
} from "../graph-updated-event.ts";

const SRC_DIR = join(import.meta.dir, "..", "..");

/** Emitters routed through the builder today; keep in sync with the registry entry. */
const WIRED_EMITTER_FILES = ["api/routes/video-studio.ts", "queue/video-generation-worker.ts"] as const;

/**
 * Emitters still publishing the pre-existing inline payload. Listed so the
 * follow-up PR has one place to move them from, and so this gap is visible
 * rather than silent.
 */
const PENDING_EMITTER_FILES = ["tools/mcp-video-studio.ts", "sandbox/proxy/video-studio.ts"] as const;

const EXPECTED_PAYLOAD_KEYS = ["current_revision", "focus_shot_id", "origin_client_mutation_id", "video_project_id"];

function payloadKeys(input: VideoGraphUpdatedEventInput): string[] {
  return Object.keys(buildVideoGraphUpdatedEvent(input).payload).sort();
}

describe("buildVideoGraphUpdatedEvent", () => {
  test("emits the exact wire type and payload key set", () => {
    const event = buildVideoGraphUpdatedEvent({
      videoProjectId: "proj-1",
      currentRevision: 7,
      focusShotId: "node-1",
      originClientMutationId: "mutation-1",
    });
    expect(event.type).toBe("video_graph_updated");
    expect(VIDEO_GRAPH_UPDATED_EVENT_TYPE).toBe("video_graph_updated");
    expect(event.payload).toEqual({
      video_project_id: "proj-1",
      current_revision: 7,
      focus_shot_id: "node-1",
      origin_client_mutation_id: "mutation-1",
    });
    expect(Object.keys(event.payload).sort()).toEqual(EXPECTED_PAYLOAD_KEYS);
  });

  test("origin_client_mutation_id defaults to null when the caller omits it", () => {
    // Old clients ignore the key and a remote-origin event must stay a conflict,
    // so the field is always present and explicitly null rather than missing.
    const omitted = buildVideoGraphUpdatedEvent({
      videoProjectId: "proj-1",
      currentRevision: 2,
      focusShotId: null,
    });
    expect(omitted.payload.origin_client_mutation_id).toBeNull();
    expect(Object.keys(omitted.payload).sort()).toEqual(EXPECTED_PAYLOAD_KEYS);

    const explicitNull = buildVideoGraphUpdatedEvent({
      videoProjectId: "proj-1",
      currentRevision: 2,
      focusShotId: null,
      originClientMutationId: null,
    });
    expect(explicitNull.payload).toEqual(omitted.payload);
  });
});

describe("video_graph_updated emitter parity", () => {
  test("all four emitter input shapes produce the identical payload key set (incl. the two pending)", () => {
    const clientSave = payloadKeys({
      videoProjectId: "proj-1",
      currentRevision: 3,
      focusShotId: null,
      originClientMutationId: "mutation-1",
    });
    const routeHealOrSwap = payloadKeys({
      videoProjectId: "proj-1",
      currentRevision: 3,
      focusShotId: null,
      originClientMutationId: null,
    });
    const generationWorker = payloadKeys({
      videoProjectId: "proj-1",
      currentRevision: 3,
      focusShotId: "node-1",
      originClientMutationId: null,
    });
    // Both agent emitters (MCP stdio server + sandbox broker proxy) spread a
    // VideoStudioGraphUpdatedNotification and pin the origin to null.
    const agentNotification = payloadKeys({
      ...{ videoProjectId: "proj-1", currentRevision: 3, focusShotId: "node-1" },
      originClientMutationId: null,
    });

    expect(clientSave).toEqual(EXPECTED_PAYLOAD_KEYS);
    expect(routeHealOrSwap).toEqual(EXPECTED_PAYLOAD_KEYS);
    expect(generationWorker).toEqual(EXPECTED_PAYLOAD_KEYS);
    expect(agentNotification).toEqual(EXPECTED_PAYLOAD_KEYS);
  });

  test("only the agent-originated emitters keep a null origin id", () => {
    expect(
      buildVideoGraphUpdatedEvent({
        videoProjectId: "proj-1",
        currentRevision: 3,
        focusShotId: "node-1",
        originClientMutationId: null,
      }).payload.origin_client_mutation_id,
    ).toBeNull();
    expect(
      buildVideoGraphUpdatedEvent({
        videoProjectId: "proj-1",
        currentRevision: 3,
        focusShotId: null,
        originClientMutationId: "mutation-1",
      }).payload.origin_client_mutation_id,
    ).toBe("mutation-1");
  });

  for (const relativePath of PENDING_EMITTER_FILES) {
    test(`${relativePath} is a known-pending emitter, not silently diverging`, () => {
      // Pins the gap deliberately: these two still inline the literal. When the
      // follow-up PR wires them (with its agent-turn proof), this test fails and
      // the file moves into WIRED_EMITTER_FILES above.
      const source = readFileSync(join(SRC_DIR, relativePath), "utf8");
      expect(source).toContain(`type: "${VIDEO_GRAPH_UPDATED_EVENT_TYPE}"`);
      expect(source).not.toContain("buildVideoGraphUpdatedEvent");
    });
  }

  for (const relativePath of WIRED_EMITTER_FILES) {
    test(`${relativePath} publishes through the shared builder only`, () => {
      const source = readFileSync(join(SRC_DIR, relativePath), "utf8");
      expect(source).toContain("buildVideoGraphUpdatedEvent");
      // A re-inlined literal would silently re-fork the payload for one emitter.
      expect(source).not.toContain(`type: "${VIDEO_GRAPH_UPDATED_EVENT_TYPE}"`);
    });
  }
});
