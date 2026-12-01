import { beforeEach, describe, expect, it } from "bun:test";
import type { useVariationStore as useVariationStoreType } from "../../stores/variation-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useVariationStore } = (await import("../../stores/variation-store")) as {
  useVariationStore: typeof useVariationStoreType;
};
const { isVariantPhase, recordVariantHead, resolveArtifactPin, resolveSourceVariant } = await import("../variant-head");

function resetStore() {
  useVariationStore.setState({
    previewPhase: null,
    variantCount: 0,
    completedVariations: {},
    variationsRunByTask: {},
    variantHeads: {},
    lastPreviewedVariant: {},
  });
}

describe("variant-head helpers", () => {
  beforeEach(resetStore);

  describe("isVariantPhase", () => {
    it("accepts ui_design_vN patterns", () => {
      expect(isVariantPhase("ui_design_v0")).toBe(true);
      expect(isVariantPhase("ui_design_v12")).toBe(true);
    });

    it("rejects non-variant phases", () => {
      expect(isVariantPhase("ui_design")).toBe(false);
      expect(isVariantPhase("revision_edit")).toBe(false);
      expect(isVariantPhase("polish")).toBe(false);
      expect(isVariantPhase(null)).toBe(false);
      expect(isVariantPhase(undefined)).toBe(false);
    });
  });

  describe("resolveSourceVariant", () => {
    it("returns the phase directly when user is viewing a raw variant", () => {
      expect(resolveSourceVariant("task-a", "ui_design_v2", "run-x")).toBe("ui_design_v2");
    });

    it("follows variantHeads when viewing a revision that came from a variant", () => {
      useVariationStore.getState().setVariantHead("task-a", "ui_design_v2", { runId: "rev-x", phase: "revision_edit" });
      expect(resolveSourceVariant("task-a", "revision_edit", "rev-x")).toBe("ui_design_v2");
    });

    it("returns null for non-variant flows", () => {
      expect(resolveSourceVariant("task-a", "ui_design", "run-x")).toBeNull();
      expect(resolveSourceVariant("task-a", "polish", "run-x")).toBeNull();
    });

    it("returns null when runId isn't any tracked head", () => {
      useVariationStore.getState().setVariantHead("task-a", "ui_design_v2", { runId: "rev-x", phase: "revision_edit" });
      expect(resolveSourceVariant("task-a", "revision_edit", "some-other-run")).toBeNull();
    });

    it("handles null artifactRunId gracefully", () => {
      expect(resolveSourceVariant("task-a", null, null)).toBeNull();
    });
  });

  describe("recordVariantHead", () => {
    it("writes the head when a source variant is provided", () => {
      recordVariantHead("task-a", "ui_design_v3", "rev-new");
      const head = useVariationStore.getState().variantHeads["task-a"]?.ui_design_v3;
      expect(head).toEqual({ runId: "rev-new", phase: "revision_edit" });
    });

    it("no-ops when source variant is null", () => {
      recordVariantHead("task-a", null, "rev-new");
      expect(useVariationStore.getState().variantHeads).toEqual({});
    });

    it("advances the head on chained revisions", () => {
      recordVariantHead("task-a", "ui_design_v1", "rev-1");
      recordVariantHead("task-a", "ui_design_v1", "rev-2");
      expect(useVariationStore.getState().variantHeads["task-a"]?.ui_design_v1?.runId).toBe("rev-2");
    });

    it("round-trips through resolveSourceVariant — revising from a prior revision", () => {
      // Scenario: user revises v2 → head points at rev-1. User views revision
      // (task.artifactPhase = "revision_edit", task.artifactRunId = "rev-1"),
      // edits again → we should still record v2 as the source and advance head.
      recordVariantHead("task-a", "ui_design_v2", "rev-1");
      const source = resolveSourceVariant("task-a", "revision_edit", "rev-1");
      expect(source).toBe("ui_design_v2");
      recordVariantHead("task-a", source, "rev-2");
      expect(useVariationStore.getState().variantHeads["task-a"]?.ui_design_v2?.runId).toBe("rev-2");
    });
  });

  describe("resolveArtifactPin — survives fetchTasks clobber", () => {
    it("REGRESSION: when lastPreviewedVariant is set, wins over the (possibly stale) task fields", () => {
      // Simulate the bug scenario: user clicked v2 in the variant picker, then a
      // fetchTasks poll clobbered task.artifactPhase back to "polish".
      useVariationStore.getState().setLastPreviewed("task-a", { runId: "variants-run", phase: "ui_design_v2" });
      const pin = resolveArtifactPin("task-a", "variants-run", "polish");
      expect(pin).toEqual({ runId: "variants-run", phase: "ui_design_v2" });
    });

    it("REGRESSION: sourceVariant resolves to the previewed variant, not the clobbered task phase", () => {
      // Reproducing the full submit-path: without lastPreviewed, resolveSourceVariant
      // would read "polish" (non-variant) from task, return null, and recordVariantHead
      // would silently no-op — killing the entire pin chain.
      useVariationStore.getState().setLastPreviewed("task-a", { runId: "variants-run", phase: "ui_design_v2" });
      const pin = resolveArtifactPin("task-a", "variants-run", "polish");
      const sourceVariant = resolveSourceVariant("task-a", pin.phase, pin.runId);
      expect(sourceVariant).toBe("ui_design_v2");
    });

    it("falls back to task values when no override is set", () => {
      const pin = resolveArtifactPin("task-a", "run-x", "ui_design");
      expect(pin).toEqual({ runId: "run-x", phase: "ui_design" });
    });

    it("returns nulls when neither override nor fallback is provided", () => {
      const pin = resolveArtifactPin("task-a", null, null);
      expect(pin).toEqual({ runId: null, phase: null });
    });

    it("clearLastPreviewed drops the override — subsequent pins use fallbacks", () => {
      const store = useVariationStore.getState();
      store.setLastPreviewed("task-a", { runId: "variants-run", phase: "ui_design_v2" });
      store.clearLastPreviewed("task-a");
      const pin = resolveArtifactPin("task-a", "run-x", "ui_design");
      expect(pin).toEqual({ runId: "run-x", phase: "ui_design" });
    });

    it("overrides are per-task — task-a's preview doesn't leak into task-b", () => {
      useVariationStore.getState().setLastPreviewed("task-a", { runId: "run-a-variants", phase: "ui_design_v1" });
      const pinA = resolveArtifactPin("task-a", null, null);
      const pinB = resolveArtifactPin("task-b", "run-b-latest", "polish");
      expect(pinA.phase).toBe("ui_design_v1");
      expect(pinB.phase).toBe("polish");
    });
  });
});
