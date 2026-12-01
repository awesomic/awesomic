import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_OPTIONS } from "../agent-models";
import { subscriptionProviderView } from "../subscription-provider-view";

const CODEX_IDS = AGENT_MODEL_OPTIONS.filter((option) => option.provider === "codex").map((option) => option.id);

describe("subscriptionProviderView", () => {
  it("offers a provider the team allows, with or without accounts", () => {
    expect(subscriptionProviderView({ allowlist: null, provider: "claude", accountStatuses: [] })).toBe("offered");
    expect(subscriptionProviderView({ allowlist: CODEX_IDS, provider: "codex", accountStatuses: ["ready"] })).toBe(
      "offered",
    );
  });

  it("keeps a team-blocked provider's existing accounts visible so the person can disconnect them", () => {
    for (const status of ["ready", "attention", "disabled"] as const) {
      expect(subscriptionProviderView({ allowlist: CODEX_IDS, provider: "claude", accountStatuses: [status] })).toBe(
        "disconnect_only",
      );
    }
  });

  it("hides a team-blocked provider with no stored credential", () => {
    expect(subscriptionProviderView({ allowlist: CODEX_IDS, provider: "claude", accountStatuses: [] })).toBe("hidden");
    expect(subscriptionProviderView({ allowlist: CODEX_IDS, provider: "claude", accountStatuses: ["revoked"] })).toBe(
      "hidden",
    );
  });
});
