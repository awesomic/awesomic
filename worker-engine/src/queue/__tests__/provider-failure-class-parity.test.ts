/**
 * Every provider's pre-provider failure classes, derived rather than listed.
 *
 * `classifyProviderFailure` decides whether a turn that died before its
 * provider ran may be redelivered. Two of its classes — `cli_missing` and
 * `spawn_failure` — only fire when the error text names the provider's CLI
 * binary, so they are per-provider behavior wearing the shape of shared code.
 *
 * The existing suite tests them as a table of hand-picked pairs: `cli_missing`
 * on opencode and cursor, `spawn_failure` on claude alone. A table cannot see
 * the provider it omits. If cursor's or opencode's binary dropped out of the
 * pattern, its launch failures would stop being redeliverable and settle as
 * terminal — a real user-visible regression — with every existing test green.
 *
 * This sweeps `PROVIDER_CLI_BINARY`, which the classifier's own regexes are
 * built from, so a provider added without its binary fails here instead.
 */
import { describe, expect, test } from "bun:test";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { AgentPromptResolutionError, classifyProviderFailure, PROVIDER_CLI_BINARY } from "../turn-failure.ts";

const PROVIDERS = Object.keys(PROVIDER_CLI_BINARY) as AgentProviderId[];

describe("pre-provider failure classes across every provider", () => {
  test("pins each provider's real binary name, which the sweeps cannot verify themselves", () => {
    // Every sweep below derives its inputs from this map, which makes them
    // tautological about the NAMES: renaming `cursor-agent` to `cursor` keeps
    // them green while the classifier stops recognizing the binary the CLI
    // actually is. So the names are pinned against the outside world here —
    // `cursor-agent` is what `cursor.com/install` drops, and `opencode` is the
    // `opencode-ai` package's binary.
    expect(PROVIDER_CLI_BINARY).toEqual({
      claude: "claude",
      codex: "codex",
      opencode: "opencode",
      cursor: "cursor-agent",
    });
    // A new provider must arrive with a distinct binary, not reuse another's.
    expect(new Set(Object.values(PROVIDER_CLI_BINARY)).size).toBe(PROVIDERS.length);
  });

  test("classifies a missing CLI as cli_missing for every provider", () => {
    const missed: string[] = [];
    for (const provider of PROVIDERS) {
      const binary = PROVIDER_CLI_BINARY[provider];
      for (const message of [`${binary}: command not found`, `Executable not found in $PATH: ${binary}`]) {
        if (classifyProviderFailure(new Error(message), provider, false) !== "cli_missing") {
          missed.push(`${provider}: ${message}`);
        }
      }
    }

    expect(missed).toEqual([]);
  });

  test("classifies a failed spawn as spawn_failure for every provider", () => {
    // The existing table proves this for claude only, through the
    // provider-neutral "provider process" wording. The per-binary wording is
    // the half that can regress per provider.
    const missed: string[] = [];
    for (const provider of PROVIDERS) {
      const binary = PROVIDER_CLI_BINARY[provider];
      for (const message of [`Failed to spawn ${binary}: EACCES`, "Failed to spawn provider process: EACCES"]) {
        if (classifyProviderFailure(new Error(message), provider, false) !== "spawn_failure") {
          missed.push(`${provider}: ${message}`);
        }
      }
    }

    expect(missed).toEqual([]);
  });

  test("classifies an empty prompt resolution for every provider, before the run gate", () => {
    for (const provider of PROVIDERS) {
      expect(classifyProviderFailure(new AgentPromptResolutionError("message-1"), provider, false)).toBe(
        "prompt_resolution_empty",
      );
      // This one class survives `providerRunStarted`, because an empty prompt is
      // proven regardless of how far the run got.
      expect(classifyProviderFailure(new AgentPromptResolutionError("message-1"), provider, true)).toBe(
        "prompt_resolution_empty",
      );
    }
  });

  test("refuses to classify anything once the provider run started, for every provider", () => {
    // The gate that keeps a launched run from being redelivered blindly: it may
    // have written files or spent tokens. A provider exempted from it would be
    // charged twice for one turn.
    const leaked: string[] = [];
    for (const provider of PROVIDERS) {
      const binary = PROVIDER_CLI_BINARY[provider];
      for (const message of [`${binary}: command not found`, `Failed to spawn ${binary}: EACCES`]) {
        if (classifyProviderFailure(new Error(message), provider, true) !== null)
          leaked.push(`${provider}: ${message}`);
      }
    }

    expect(leaked).toEqual([]);
  });

  test("does not classify an unrelated error for any provider", () => {
    const overreach: string[] = [];
    for (const provider of PROVIDERS) {
      for (const message of ["upstream returned 500", "context deadline exceeded", "disk quota exceeded"]) {
        if (classifyProviderFailure(new Error(message), provider, false) !== null) {
          overreach.push(`${provider}: ${message}`);
        }
      }
    }

    expect(overreach).toEqual([]);
  });
});
