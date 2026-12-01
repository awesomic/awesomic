import { describe, expect, test } from "bun:test";
import { formatKeychainPrompt } from "@/queue/turn-keychain.ts";
import { buildWorkspacePrompt } from "../workspace-prompt.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const KEYCHAIN_PROMPT = formatKeychainPrompt(PROJECT, [
  { name: "STRIPE_KEY", scope: "project", delivery: "sealed", host: "api.stripe.com" },
  { name: "MY_TOKEN", scope: "user", delivery: "readable" },
]);

describe("buildWorkspacePrompt — keychain paragraph", () => {
  // Thin Claude and thin Codex write this same rendered prompt into their prompt
  // file, so one seam covers classic and thin engines alike.
  for (const provider of ["claude", "codex", "cursor", "opencode"] as const) {
    for (const resumedProviderSession of [false, true]) {
      test(`${provider}, ${resumedProviderSession ? "resumed" : "fresh"}: names and the deep link are in the prompt`, () => {
        const prompt = buildWorkspacePrompt(provider, "/tmp/kc-workspace", "export frames from Figma", [], [], {
          keychainPrompt: KEYCHAIN_PROMPT,
          resumedProviderSession,
        });
        expect(prompt).toContain("STRIPE_KEY (project, sealed for api.stripe.com");
        expect(prompt).toContain("MY_TOKEN (personal)");
        expect(prompt).toContain(`/projects/${PROJECT}/settings?tab=keychain&add=NAME`);
        expect(prompt).toContain("MUST include this exact link");
      });
    }
  }

  test("no keychain, no paragraph", () => {
    expect(buildWorkspacePrompt("claude", "/tmp/kc-workspace", "hi", [], [], {})).not.toContain(
      "Keychain for this turn",
    );
  });
});
