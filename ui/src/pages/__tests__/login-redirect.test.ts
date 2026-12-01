import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { buildPostLoginDestination } from "../../lib/new-task-draft";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  postLoginDestinationForAccount,
  postLoginDestinationForDraft,
  postVerifyDestinationForDraft,
} from "../login-redirect";

// Keep whatever storage globals the run had before this file, and put them back
// afterwards: a neighbour that branches on their presence must not see ours.
const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalSessionStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
let storages = installStoragePolyfills();

// `postLoginDestinationForDraft` (login-redirect.ts) delegates to this helper;
// it is the contract LoginPage + VerifyEmailPage rely on after auth.
describe("post-login destination", () => {
  beforeEach(() => {
    storages = installStoragePolyfills();
  });

  afterAll(() => {
    if (originalStorageDescriptor) Object.defineProperty(globalThis, "localStorage", originalStorageDescriptor);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (originalSessionStorageDescriptor)
      Object.defineProperty(globalThis, "sessionStorage", originalSessionStorageDescriptor);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
  });

  it("returns to the prompt composer when a landing draft is waiting", () => {
    expect(buildPostLoginDestination(" SaaS landing page ")).toBe("/explore?prompt=SaaS%20landing%20page");
  });

  it("falls back to the studio home (/), which resolves per account, when there is no waiting draft", () => {
    expect(buildPostLoginDestination("")).toBe("/");
    expect(buildPostLoginDestination("   ")).toBe("/");
    expect(buildPostLoginDestination(null)).toBe("/");
  });

  it("returns a bounded docs CTA to /new without carrying unrelated query fields", () => {
    expect(
      buildPostLoginDestination(
        null,
        new URLSearchParams("ref=docs&topic=first-generation&prompt=must-not-be-forwarded"),
      ),
    ).toBe("/explore?ref=docs&topic=first-generation");
  });

  it("keeps only an exact same-origin consent request", () => {
    expect(postLoginDestinationForDraft(null, new URLSearchParams("returnTo=/oauth/authorize?client_id=x"))).toBe(
      "/oauth/authorize?client_id=x",
    );
    for (const value of ["//evil", "/\\evil", "https://evil", "javascript:", "/oauth/authorize#x"]) {
      expect(postLoginDestinationForDraft(null, new URLSearchParams({ returnTo: value }))).toBe("/");
    }
  });

  it("preserves a platform-site handoff for full-page navigation", () => {
    const handoff = "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=%2Fdocs";
    expect(postLoginDestinationForDraft(null, new URLSearchParams({ returnTo: handoff }))).toBe(handoff);
  });

  // The drafts carry the id of the account they belong to. The destination is
  // read for the account signing in, so one account's draft never rides the
  // URL into another account's composer.
  it("carries the stored draft only to the account that owns it", () => {
    storages.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the client's prompt");
    storages.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    expect(postLoginDestinationForAccount(null, new URLSearchParams(), "admin-id")).toBe("/");
    expect(postLoginDestinationForAccount(null, new URLSearchParams(), "client-id")).toBe(
      "/explore?prompt=the%20client's%20prompt",
    );
  });

  // A prompt in the URL is the person's own request, and is carried as it is.
  it("carries a prompt from the URL as it is, whoever signs in", () => {
    storages.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the client's prompt");
    storages.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    expect(postLoginDestinationForAccount("my own prompt", new URLSearchParams(), "admin-id")).toBe(
      "/explore?prompt=my%20own%20prompt",
    );
  });
});

describe("the path a guarded route handed to the sign-in page", () => {
  it("lands the signed-in user on the page they asked for", () => {
    expect(postLoginDestinationForDraft(null, new URLSearchParams({ returnTo: "/settings/billing" }))).toBe(
      "/settings/billing",
    );
  });

  it("never follows a path that leaves this origin", () => {
    for (const value of ["//evil.example", "/\\evil.example", "https://evil.example"]) {
      expect(postLoginDestinationForDraft(null, new URLSearchParams({ returnTo: value }))).toBe("/");
    }
  });

  it("survives sign-up and the email verification that follows it", () => {
    expect(postVerifyDestinationForDraft(null, "/settings/billing", null)).toBe("/settings/billing");
    // A connect handoff still wins: it is a full-page navigation, not a Studio page.
    expect(postVerifyDestinationForDraft("/oauth/authorize?client_id=x", "/settings/billing", null)).toBe(
      "/oauth/authorize?client_id=x",
    );
    // With neither, the ordinary post-login fallback stands.
    expect(postVerifyDestinationForDraft(null, null, null)).toBe("/");
  });

  // The draft written before the verification hop belongs to the account that
  // wrote it: the verified account may take it, another account may not.
  it("carries the stored draft only to the account that owns it", () => {
    storages = installStoragePolyfills();
    storages.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the client's prompt");
    storages.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    expect(postVerifyDestinationForDraft(null, null, "admin-id")).toBe("/");
    expect(postVerifyDestinationForDraft(null, null, "client-id")).toBe("/explore?prompt=the%20client's%20prompt");
  });
});
