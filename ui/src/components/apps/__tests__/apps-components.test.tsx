import { describe, expect, test } from "bun:test";
import type { AppEntry } from "../../../api/apps";

// No `mock.module`: these render against the real `@/components/ui` (see
// agent-tool-components.test.tsx for why a process-global remap is avoided).
const { connectSheetCopy } = await import("../connect-sheet-copy");
const { connectResultCopy } = await import("../ConnectResultStrip");

const GMAIL: AppEntry = {
  toolkit: "gmail",
  name: "Gmail",
  description: "Read, search and send email.",
  logoUrl: "https://logos.composio.dev/api/gmail",
  categories: ["Communication"],
  trust: "verified",
  connectKind: "oauth",
  signInLabel: "Sign in with Google",
  capabilities: [{ label: "Read and search your email" }, { label: "Send email" }],
  spendsMoney: false,
};

const AIRTABLE: AppEntry = {
  ...GMAIL,
  toolkit: "airtable",
  name: "Airtable",
  trust: "beta",
  connectKind: "api_key",
  signInLabel: null,
  capabilities: [{ label: "Read bases, tables and records" }, { label: "Create and update records" }],
};

describe("connectSheetCopy", () => {
  test("a Google OAuth app names Google's consent screen and continues to sign-in", () => {
    const copy = connectSheetCopy(GMAIL, "browser", null, true);
    expect(copy.signIn.lead).toBe("You'll sign in on Google's own secure screen.");
    expect(copy.signIn.tail).toContain("connection partner");
    expect(copy.primaryAction).toBe("Continue to sign-in");
    expect(copy.betaWarning).toBeNull();
    expect(copy.capabilities).toEqual([{ label: "Read and search your email" }, { label: "Send email" }]);
    expect(copy.goodToKnow).toContainEqual({ label: "Cost", value: "About $0.001 per action" });
    expect(copy.risk).toContain("email or files");
    // Actions run as soon as the person asks: the sheet says so, and never promises an approval step.
    expect(copy.risk).toContain("without checking with you first");
    expect(JSON.stringify(copy)).not.toMatch(/asks? you first|you approve|credit/i);
  });

  test("an API-key Beta app says where the key lives and that it is untested", () => {
    const copy = connectSheetCopy(AIRTABLE, "browser", null, true);
    expect(copy.signIn.lead).toContain("paste your Airtable API key on a secure page");
    expect(copy.signIn.emphasis).toBe("Your key is stored securely by our connection partner, not in Awesomic.");
    expect(copy.primaryAction).toBe("Continue to add key");
    expect(copy.subtitle).toBe("Beta — not tested by us yet.");
    expect(copy.betaWarning).toBe("Beta: we haven't tested Airtable yet, so some actions may not work.");
  });

  test("the browser note appears only in the phone app", () => {
    expect(connectSheetCopy(GMAIL, "native", null, true).phoneNote).toBe(
      "Sign-in opens in your browser. When you see “Connected”, switch back to Awesomic.",
    );
    expect(connectSheetCopy(GMAIL, "desktop", null, true).phoneNote).toBeNull();
    expect(connectSheetCopy(GMAIL, "browser", null, true).phoneNote).toBeNull();
  });

  test("the phone app without a system-browser hand-off says coming soon and cannot continue", () => {
    const copy = connectSheetCopy(GMAIL, "native", null, false);
    expect(copy.canContinue).toBe(false);
    expect(copy.phoneNote).toContain("coming soon");
    expect(connectSheetCopy(GMAIL, "browser", null, false).canContinue).toBe(true);
    expect(connectSheetCopy(GMAIL, "desktop", null, false).canContinue).toBe(true);
  });

  test("non-Google OAuth names its own provider; Slack warns about admin approval", () => {
    const slack = connectSheetCopy(
      { ...GMAIL, toolkit: "slack", name: "Slack", signInLabel: null, capabilities: [] },
      "browser",
      null,
    );
    expect(slack.signIn.lead).toBe("You'll sign in on Slack's own secure screen.");
    expect(slack.signIn.emphasis).toBeNull();
    expect(slack.workspaceAdminNote).toContain("an admin may need to approve");
    expect(slack.capabilities).toEqual([]);
  });

  test("only an app with an account to choose shows the Connected as row", () => {
    const labels = (app: AppEntry) => connectSheetCopy(app, "browser", null, true).goodToKnow.map((row) => row.label);
    expect(labels(GMAIL)).toContain("Connected as");
    expect(labels(AIRTABLE)).toContain("Connected as");
    expect(labels({ ...AIRTABLE, toolkit: "hackernews", name: "Hacker News", connectKind: "none" })).not.toContain(
      "Connected as",
    );
  });

  test("a connection fee, when the server sends one, is a Good-to-know row", () => {
    const copy = connectSheetCopy(GMAIL, "browser", "Connecting costs $0.20.", true);
    expect(copy.goodToKnow).toContainEqual({ label: "Connecting", value: "Connecting costs $0.20." });
  });
});

describe("connectResultCopy", () => {
  const names: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", discord: "Discord" };
  const nameOf = (toolkit: string) => names[toolkit] ?? toolkit;

  test("connected and skipped apps, with a retry for the one that can be retried", () => {
    const copy = connectResultCopy({ done: ["gmail", "googlecalendar"], failed: ["discord"], reason: null }, nameOf, [
      "discord",
    ]);
    expect(copy).toEqual({
      headline: "2 connected",
      ready: "Gmail and Google Calendar are ready.",
      skipped: "1 skipped — Discord: not connected.",
      retryLabel: "Retry Discord",
    });
  });

  test("a mismatch is explained, and nothing connected says so", () => {
    const copy = connectResultCopy({ done: [], failed: ["gmail"], reason: "mismatch" }, nameOf, []);
    expect(copy.headline).toBe("Nothing connected");
    expect(copy.ready).toBeNull();
    expect(copy.skipped).toBe("1 skipped — Gmail: a different account came back.");
    expect(copy.retryLabel).toBeNull();
  });
});
