import { describe, expect, test } from "bun:test";
import { AGENT_TURN_FAILURE_CAUSES, WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX } from "../../api/agent-session";
import {
  DISK_FULL_PUBLIC_MESSAGE,
  DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE,
  PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE,
  PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE,
  PROVIDER_CAPACITY_PUBLIC_MESSAGE,
  PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE,
  providerErrorPresentation,
  REPLY_INTERRUPTED_PUBLIC_MESSAGE,
  SESSION_LIMIT_PUBLIC_MESSAGE,
  STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
  studioErrorNotice,
} from "../provider-error-copy";

const providerCases = [
  ["codex", "OpenAI"],
  ["claude", "Anthropic"],
  ["cursor", "Cursor"],
  ["opencode", "OpenCode"],
] as const;

describe("providerErrorPresentation", () => {
  test.each(providerCases)("attributes the verbatim provider message to %s", (provider, label) => {
    const result = providerErrorPresentation({
      provider,
      message: "RATE_LIMITED: retry after 42 seconds",
    });
    expect(result).toEqual({
      providerLabel: label,
      message: "RATE_LIMITED: retry after 42 seconds",
    });
  });

  test("attributes a capacity message to the effective provider", () => {
    expect(
      providerErrorPresentation({
        provider: "codex",
        message: "The selected model is at capacity. Please try another model or try again later.",
      }),
    ).toMatchObject({ providerLabel: "OpenAI" });
  });

  test("does not restore a chat error for any classified Studio failure", () => {
    for (const causeCode of AGENT_TURN_FAILURE_CAUSES) {
      expect(
        providerErrorPresentation({
          provider: "codex",
          causeCode,
          message: "Studio internal failure",
        }),
      ).toBeNull();
    }
  });

  test("does not rewrite an unclassified provider reply", () => {
    const message = "request req_abc: upstream exploded\nretry later";
    expect(providerErrorPresentation({ provider: "codex", message })).toEqual({
      message,
      providerLabel: "OpenAI",
    });
  });

  test("trusts provider provenance when provider prose starts with a reserved Studio phrase", () => {
    const message = "This generation could not start because Anthropic declined the request.";
    expect(providerErrorPresentation({ provider: "claude", message })).toEqual({
      message,
      providerLabel: "Anthropic",
    });
  });

  test("does not restore a chat error for an unattributed legacy failure", () => {
    expect(providerErrorPresentation({ message: "private internal crash detail" })).toBeNull();
  });
});

describe("studioErrorNotice", () => {
  test("tells the person their proxy refused its token and where to reconnect it", () => {
    expect(studioErrorNotice({ causeCode: "custom_proxy_auth_rejected", message: "401" })).toEqual({
      title: "Your proxy rejected its token",
      body: "Studio sent this turn through your custom proxy and the proxy answered 401 Unauthorized. If it keeps happening, disconnect the proxy in Agent Settings and connect it again with its current token, or move another account above it.",
      settingsHref: "/settings/models#ai-accounts",
    });
  });

  test("shows the worker's reviewed restore copy, and only that copy", () => {
    const message = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: your project has more than 5,000 folders.`;
    expect(studioErrorNotice({ causeCode: "workspace_restore_failed", message })).toEqual({
      title: "Studio could not get this chat ready",
      body: message,
    });
    expect(
      studioErrorNotice({ causeCode: "workspace_restore_failed", message: "restore marker missing at /vercel/x" }),
    ).toBeNull();
  });

  test("adds no notice for any other cause, even with reviewed-looking copy", () => {
    const message = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: internal detail`;
    for (const causeCode of AGENT_TURN_FAILURE_CAUSES) {
      if (causeCode === "custom_proxy_auth_rejected" || causeCode === "workspace_restore_failed") continue;
      expect(studioErrorNotice({ causeCode, message })).toBeNull();
    }
    expect(studioErrorNotice({ causeCode: null, message })).toBeNull();
    expect(studioErrorNotice({ message })).toBeNull();
  });

  test.each([
    [DISK_FULL_PUBLIC_MESSAGE, "The project computer ran out of disk space"],
    [SESSION_LIMIT_PUBLIC_MESSAGE, "The project computer restarted"],
    [DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE, "Still moving files to the project computer"],
    [PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE, "The agent's connection kept dropping"],
    [PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE, "The project computer shut down"],
    [REPLY_INTERRUPTED_PUBLIC_MESSAGE, "The agent's reply was interrupted"],
    [PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE, "The project computer is not responding"],
    [PROVIDER_CAPACITY_PUBLIC_MESSAGE, "The model is at capacity"],
    [STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE, "The model is unavailable right now"],
  ])("shows the worker's fixed copy %s", (message, title) => {
    for (const causeCode of [
      undefined,
      null,
      "sandbox_stream_closed",
      "provider_capacity",
      "studio_provider_billing_exhausted",
      "unclassified",
    ] as const) {
      const notice = studioErrorNotice({ causeCode, message });
      expect(notice?.title).toBe(title);
      expect(notice?.body.startsWith(message)).toBe(true);
      expect(notice?.settingsHref).toBeUndefined();
    }
  });

  test("shows no notice for a provider exit or a dropped sandbox stream", () => {
    for (const message of [
      "The workspace runtime stopped unexpectedly. Please retry.",
      "The agent turn failed. Please retry.",
    ]) {
      for (const causeCode of ["provider_process_exit", "sandbox_stream_closed"] as const) {
        expect(studioErrorNotice({ causeCode, message })).toBeNull();
      }
    }
  });

  test("keeps any near-match or provider-attributed text hidden", () => {
    expect(studioErrorNotice({ message: `${DISK_FULL_PUBLIC_MESSAGE} at /vercel/sandbox` })).toBeNull();
    expect(studioErrorNotice({ message: "The agent turn failed. Please retry." })).toBeNull();
    expect(studioErrorNotice({ provider: "codex", message: SESSION_LIMIT_PUBLIC_MESSAGE })).toBeNull();
  });
});
