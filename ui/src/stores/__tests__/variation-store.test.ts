import { beforeEach, describe, expect, it } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import type { CompletedVariation } from "../variation-store";

installStoragePolyfills();

const { useVariationStore, VARIANT_COUNT_OPTIONS } = await import("../variation-store");

function store() {
  return useVariationStore.getState();
}

function makeVariation(index: number, direction: string | null = null): CompletedVariation {
  return {
    phase: `ui_design_v${index}`,
    creativeDirection: direction,
    variationIndex: index,
  };
}

describe("variation-store", () => {
  beforeEach(() => {
    // Reset store to initial state between tests
    useVariationStore.setState({
      previewPhase: null,
      variantCount: 0,
      completedVariations: {},
      variationsRunByTask: {},
      variantHeads: {},
    });
  });

  describe("saveCompletedVariation", () => {
    it("saves a variation for a run", () => {
      store().saveCompletedVariation("run-1", makeVariation(0, "minimalist"));
      const vars = store().completedVariations["run-1"];
      expect(vars).toHaveLength(1);
      expect(vars?.[0].phase).toBe("ui_design_v0");
      expect(vars?.[0].creativeDirection).toBe("minimalist");
    });

    it("saves multiple variations sorted by index", () => {
      store().saveCompletedVariation("run-1", makeVariation(2, "balanced"));
      store().saveCompletedVariation("run-1", makeVariation(0, "minimalist"));
      store().saveCompletedVariation("run-1", makeVariation(1, "bold"));
      const vars = store().completedVariations["run-1"]!;
      expect(vars).toHaveLength(3);
      expect(vars.map((v) => v.variationIndex)).toEqual([0, 1, 2]);
    });

    it("deduplicates by phase", () => {
      store().saveCompletedVariation("run-1", makeVariation(0, "minimalist"));
      store().saveCompletedVariation("run-1", makeVariation(0, "minimalist"));
      store().saveCompletedVariation("run-1", makeVariation(0, "bold")); // same phase, different direction
      expect(store().completedVariations["run-1"]).toHaveLength(1);
    });

    it("keeps separate entries per run", () => {
      store().saveCompletedVariation("run-1", makeVariation(0));
      store().saveCompletedVariation("run-2", makeVariation(0));
      expect(Object.keys(store().completedVariations)).toHaveLength(2);
    });

    it("evicts oldest entries when exceeding MAX_PERSISTED_RUNS", () => {
      // MAX_PERSISTED_RUNS is 50, so add 52
      for (let i = 0; i < 52; i++) {
        store().saveCompletedVariation(`run-${i}`, makeVariation(0));
      }
      const keys = Object.keys(store().completedVariations);
      expect(keys.length).toBeLessThanOrEqual(50);
      // Oldest runs should be evicted
      expect(keys).not.toContain("run-0");
      expect(keys).not.toContain("run-1");
      // Most recent should remain
      expect(keys).toContain("run-51");
    });
  });

  describe("variationsRunByTask (taskId → runId mapping)", () => {
    it("records mapping when taskId is supplied", () => {
      store().saveCompletedVariation("run-1", makeVariation(0), "task-a");
      expect(store().variationsRunByTask["task-a"]).toBe("run-1");
    });

    it("does not touch variationsRunByTask when taskId is absent", () => {
      store().saveCompletedVariation("run-1", makeVariation(0));
      expect(store().variationsRunByTask).toEqual({});
    });

    it("updates mapping when the same task later produces a new run with variants", () => {
      store().saveCompletedVariation("run-old", makeVariation(0), "task-a");
      store().saveCompletedVariation("run-new", makeVariation(0), "task-a");
      expect(store().variationsRunByTask["task-a"]).toBe("run-new");
    });

    it("records mapping on dedup path even when the variation is already stored", () => {
      // First call without taskId saves the variation but leaves the map empty
      store().saveCompletedVariation("run-1", makeVariation(0));
      expect(store().variationsRunByTask).toEqual({});

      // Second call with the same (runId, phase) but now with a taskId: dedup
      // short-circuits the variation write, but the mapping must still update.
      store().saveCompletedVariation("run-1", makeVariation(0), "task-a");
      expect(store().variationsRunByTask["task-a"]).toBe("run-1");
      // Variation list is unchanged (no duplicate)
      expect(store().completedVariations["run-1"]).toHaveLength(1);
    });

    it("evicts stale taskId entries when their runId is evicted by MAX_PERSISTED_RUNS", () => {
      // Fill with 52 runs, each bound to its own task
      for (let i = 0; i < 52; i++) {
        store().saveCompletedVariation(`run-${i}`, makeVariation(0), `task-${i}`);
      }
      const byTask = store().variationsRunByTask;
      // run-0 and run-1 were evicted → their task mappings must be removed
      expect(byTask["task-0"]).toBeUndefined();
      expect(byTask["task-1"]).toBeUndefined();
      // Recent mapping remains
      expect(byTask["task-51"]).toBe("run-51");
    });

    it("keeps mapping stable when multiple variations are added for the same (task, run)", () => {
      store().saveCompletedVariation("run-1", makeVariation(0), "task-a");
      store().saveCompletedVariation("run-1", makeVariation(1), "task-a");
      store().saveCompletedVariation("run-1", makeVariation(2), "task-a");
      expect(store().variationsRunByTask["task-a"]).toBe("run-1");
      expect(store().completedVariations["run-1"]).toHaveLength(3);
    });

    it("allows multiple tasks to each track their own run", () => {
      store().saveCompletedVariation("run-1", makeVariation(0), "task-a");
      store().saveCompletedVariation("run-2", makeVariation(0), "task-b");
      expect(store().variationsRunByTask).toEqual({
        "task-a": "run-1",
        "task-b": "run-2",
      });
    });
  });

  describe("previewPhase", () => {
    it("defaults to null", () => {
      expect(store().previewPhase).toBeNull();
    });

    it("can be set and cleared", () => {
      store().setPreviewPhase("ui_design_v0");
      expect(store().previewPhase).toBe("ui_design_v0");
      store().setPreviewPhase(null);
      expect(store().previewPhase).toBeNull();
    });
  });

  describe("variantCount", () => {
    it("defaults to 0 (no variants)", () => {
      expect(store().variantCount).toBe(0);
    });

    it("can be set to any valid option", () => {
      for (const option of VARIANT_COUNT_OPTIONS) {
        store().setVariantCount(option);
        expect(store().variantCount).toBe(option);
      }
    });

    it("supports all expected values: 0, 2, 3, 4, 5", () => {
      expect(VARIANT_COUNT_OPTIONS).toEqual([0, 2, 3, 4, 5]);
    });

    it("setting to 0 means no variants", () => {
      store().setVariantCount(3);
      expect(store().variantCount).toBe(3);
      store().setVariantCount(0);
      expect(store().variantCount).toBe(0);
    });

    it("setting to 5 means max variants", () => {
      store().setVariantCount(5);
      expect(store().variantCount).toBe(5);
    });
  });

  describe("variantHeads", () => {
    it("defaults to empty", () => {
      expect(store().variantHeads).toEqual({});
    });

    it("records a head for a task+variant", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-1", phase: "revision_edit" });
      expect(store().variantHeads["task-a"]?.ui_design_v2).toEqual({
        runId: "rev-1",
        phase: "revision_edit",
      });
    });

    it("advances the head when a variant is revised again (chained revisions)", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-1", phase: "revision_edit" });
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-2", phase: "revision_edit" });
      expect(store().variantHeads["task-a"]?.ui_design_v2?.runId).toBe("rev-2");
    });

    it("keeps heads for different variants independent", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-v2", phase: "revision_edit" });
      store().setVariantHead("task-a", "ui_design_v3", { runId: "rev-v3", phase: "revision_edit" });
      expect(store().variantHeads["task-a"]?.ui_design_v2?.runId).toBe("rev-v2");
      expect(store().variantHeads["task-a"]?.ui_design_v3?.runId).toBe("rev-v3");
    });

    it("keeps heads for different tasks isolated", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-a", phase: "revision_edit" });
      store().setVariantHead("task-b", "ui_design_v2", { runId: "rev-b", phase: "revision_edit" });
      expect(store().variantHeads["task-a"]?.ui_design_v2?.runId).toBe("rev-a");
      expect(store().variantHeads["task-b"]?.ui_design_v2?.runId).toBe("rev-b");
    });
  });

  describe("findSourceVariant", () => {
    it("returns null when the task has no heads", () => {
      expect(store().findSourceVariant("task-a", "rev-1")).toBeNull();
    });

    it("returns null when no head matches the runId", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-v2", phase: "revision_edit" });
      expect(store().findSourceVariant("task-a", "some-other-run")).toBeNull();
    });

    it("returns the variant phase when a head points at the runId", () => {
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-v2", phase: "revision_edit" });
      expect(store().findSourceVariant("task-a", "rev-v2")).toBe("ui_design_v2");
    });

    it("supports chained revisions — the head is the latest runId only", () => {
      // Earlier revision run — once the head advances, lookups for the old
      // runId should return null (it's no longer the "current" head of v2).
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-1", phase: "revision_edit" });
      store().setVariantHead("task-a", "ui_design_v2", { runId: "rev-2", phase: "revision_edit" });
      expect(store().findSourceVariant("task-a", "rev-2")).toBe("ui_design_v2");
      expect(store().findSourceVariant("task-a", "rev-1")).toBeNull();
    });
  });

  describe("2–5 variant support", () => {
    it("saves and retrieves variations for counts 2 through 5", () => {
      for (const count of [2, 3, 4, 5]) {
        const runId = `run-count-${count}`;
        for (let i = 0; i < count; i++) {
          store().saveCompletedVariation(runId, makeVariation(i, `dir-${i}`));
        }
        const vars = store().completedVariations[runId]!;
        expect(vars).toHaveLength(count);
        expect(vars.map((v) => v.variationIndex)).toEqual(Array.from({ length: count }, (_, i) => i));
        // Verify phase names are ui_design_v0..v(count-1)
        expect(vars.map((v) => v.phase)).toEqual(Array.from({ length: count }, (_, i) => `ui_design_v${i}`));
      }
    });

    it("labels are correct for all variant indices 0–4", () => {
      for (let i = 0; i < 5; i++) {
        const v = makeVariation(i);
        const label = `Variant ${v.variationIndex + 1}`;
        expect(label).toBe(`Variant ${i + 1}`);
      }
    });

    it("previewPhase works for any variant index", () => {
      for (let i = 0; i < 5; i++) {
        const phase = `ui_design_v${i}`;
        store().setPreviewPhase(phase);
        expect(store().previewPhase).toBe(phase);
      }
    });
  });
});
