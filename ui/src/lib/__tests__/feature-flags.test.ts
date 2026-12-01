import { describe, expect, it } from "bun:test";
import { isFeatureEnabled } from "../feature-flags";

describe("isFeatureEnabled", () => {
  it("true when flag=true (boolean)", () => {
    expect(isFeatureEnabled({ feature_flags: { projects: true } }, "projects")).toBe(true);
  });
  it("true when flag='true' (JSONB loose type)", () => {
    expect(isFeatureEnabled({ feature_flags: { projects: "true" } }, "projects")).toBe(true);
  });
  it("false when flag=false / missing / 1 / 'yes'", () => {
    expect(isFeatureEnabled({ feature_flags: { projects: false } }, "projects")).toBe(false);
    expect(isFeatureEnabled({ feature_flags: {} }, "projects")).toBe(false);
    expect(isFeatureEnabled({ feature_flags: { projects: 1 } }, "projects")).toBe(false);
    expect(isFeatureEnabled({ feature_flags: { projects: "yes" } }, "projects")).toBe(false);
  });
  it("handles JSONB-as-string (legacy wire path)", () => {
    expect(isFeatureEnabled({ feature_flags: '{"projects":true}' }, "projects")).toBe(true);
  });
  it("handles camelCase featureFlags (post-case conversion)", () => {
    expect(isFeatureEnabled({ featureFlags: { projects: true } }, "projects")).toBe(true);
  });
  it("null / undefined team → false", () => {
    expect(isFeatureEnabled(null, "projects")).toBe(false);
    expect(isFeatureEnabled(undefined, "projects")).toBe(false);
  });
  it("malformed JSON string → false (no throw)", () => {
    expect(isFeatureEnabled({ feature_flags: "{not json" }, "projects")).toBe(false);
  });
});
