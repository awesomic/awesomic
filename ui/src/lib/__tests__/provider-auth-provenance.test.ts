import { describe, expect, test } from "bun:test";
import { providerAuthProvenanceCopy } from "../provider-auth-provenance";

describe("provider auth provenance copy", () => {
  test("renders collaborator-safe personal-account copy without identity", () => {
    const claude = providerAuthProvenanceCopy("user_subscription", "claude");
    const codex = providerAuthProvenanceCopy("user_subscription", "codex");
    expect(claude?.label).toBe("Personal Claude subscription");
    expect(claude?.tooltip).toStartWith(
      "The official Claude Code application and its sub-agents ran on the account owner's plan",
    );
    expect(codex?.label).toBe("Personal Codex subscription");
    expect(codex?.tooltip).toStartWith(
      "The official Codex application and its sub-agents ran on the account owner's plan",
    );
  });

  test("renders custom proxy provenance without the proxy address", () => {
    const proxy = providerAuthProvenanceCopy("custom_proxy", "codex");
    expect(proxy?.label).toBe("Your custom proxy");
    expect(proxy?.tooltip).toStartWith("Codex requests");
    expect(proxy?.tooltip).not.toContain("://");
  });

  test("names the sender's own connection when the owner-only lookup returned its label", () => {
    expect(providerAuthProvenanceCopy("user_subscription", "claude", "Claude account 1")?.label).toBe(
      "Claude account 1",
    );
    expect(providerAuthProvenanceCopy("custom_proxy", "claude", "Enterprise proxy")?.label).toBe("Enterprise proxy");
    // The default payer keeps its own name whatever label a stale lookup carries.
    expect(providerAuthProvenanceCopy("studio", "claude", "Claude account 1")?.label).toBe(
      providerAuthProvenanceCopy("studio", "claude")?.label,
    );
    expect(providerAuthProvenanceCopy("user_subscription", "claude", null)?.label).toBe("Personal Claude subscription");
  });

  test("renders Studio-funded root provenance and rejects incomplete input", () => {
    const studio = providerAuthProvenanceCopy("studio", "codex");
    expect(studio?.label).toBeTruthy();
    expect(studio?.tooltip).toStartWith("Codex model tokens, tools, and subagents use ");
    expect(providerAuthProvenanceCopy("user_subscription", undefined)).toBeNull();
    expect(providerAuthProvenanceCopy(undefined, "claude")).toBeNull();
  });
});
