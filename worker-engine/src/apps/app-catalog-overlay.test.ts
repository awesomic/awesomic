import { describe, expect, test } from "bun:test";
import {
  APP_CATEGORIES,
  APP_PRESETS,
  COMING_SOON_APPS,
  findVerifiedApp,
  VERIFIED_APPS,
} from "./app-catalog-overlay.ts";
import { CONNECT_KINDS } from "./app-wire.ts";

const PLAN_VERIFIED_SET = [
  "gmail",
  "googlecalendar",
  "googledrive",
  "googlesheets",
  "googledocs",
  "slack",
  "notion",
  "hubspot",
  "linkedin",
  "facebook",
  "instagram",
  "whatsapp",
  "youtube",
  "googleads",
  "discord",
  "reddit",
];

describe("Verified apps overlay", () => {
  test("is exactly the 16 apps the plan verifies, each once", () => {
    expect(VERIFIED_APPS.map((app) => app.toolkit)).toEqual(PLAN_VERIFIED_SET);
  });

  test("every entry is complete, logoed through Studio and in our categories", () => {
    for (const app of VERIFIED_APPS) {
      expect(app.trust).toBe("verified");
      expect(app.toolkit).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
      expect(app.name.length).toBeGreaterThan(0);
      expect(app.description.length).toBeGreaterThan(10);
      expect(app.logo_url).toBe(`/apps/logos/${app.toolkit}`);
      expect(CONNECT_KINDS).toContain(app.connect_kind);
      expect(app.categories.length).toBeGreaterThan(0);
      for (const category of app.categories) expect(APP_CATEGORIES).toContain(category as never);
      expect(app.capabilities.length).toBeGreaterThan(0);
    }
  });

  test("only Google Ads spends money", () => {
    expect(VERIFIED_APPS.filter((app) => app.spends_money).map((app) => app.toolkit)).toEqual(["googleads"]);
  });

  test("Google sign-in is labelled on Google apps", () => {
    for (const toolkit of ["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs", "youtube"]) {
      expect(findVerifiedApp(toolkit)?.sign_in_label).toBe("Sign in with Google");
    }
  });

  test("the Google Workspace preset only names Verified apps", () => {
    const preset = APP_PRESETS.find((p) => p.id === "google_workspace");
    expect(preset?.toolkits).toEqual(["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs"]);
    for (const toolkit of preset?.toolkits ?? []) expect(findVerifiedApp(toolkit)).not.toBeNull();
  });

  test("coming-soon apps carry a reason and are never connectable", () => {
    expect(COMING_SOON_APPS.map((app) => app.name)).toEqual([
      "X",
      "Threads",
      "TikTok",
      "Meta Ads",
      "LinkedIn company pages",
    ]);
    for (const app of COMING_SOON_APPS) {
      expect(app.reason.length).toBeGreaterThan(10);
      expect(findVerifiedApp(app.toolkit)).toBeNull();
    }
  });
});
