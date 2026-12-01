import { describe, expect, test } from "bun:test";
import { handlePreflight } from "@/api/middleware/cors.ts";
import { QR_POLL_SECRET_HEADER } from "@/api/routes/qr-login.ts";
import { VIDEO_SOURCE_RECEIPT_HEADER } from "@/project-files/canonical-project-workspace-write.ts";
import { DEFAULT_CORS_ORIGINS } from "@/shared/config.ts";
import { BRIEF_PLAN_VERSION_HEADER } from "@/shared/types/brief-plan.ts";

/** An origin the instance allows by default (Production: its Studio origin; a self-host: a local dev origin). */
const STUDIO_ORIGIN = DEFAULT_CORS_ORIGINS[DEFAULT_CORS_ORIGINS.length - 1]!;

describe("video export CORS preflight", () => {
  test("permits the source receipt from an allowed Studio origin", () => {
    const response = handlePreflight(
      new Request("http://worker.test/projects/project/video/export", {
        method: "OPTIONS",
        headers: {
          Origin: STUDIO_ORIGIN,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": `Content-Type, Authorization, ${VIDEO_SOURCE_RECEIPT_HEADER}`,
        },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(STUDIO_ORIGIN);
    expect(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/)).toContain(
      VIDEO_SOURCE_RECEIPT_HEADER.toLowerCase(),
    );
  });

  test("does not grant an unknown origin export access", () => {
    const response = handlePreflight(
      new Request("http://worker.test/projects/project/video/export", {
        method: "OPTIONS",
        headers: { Origin: "https://untrusted.test" },
      }),
    );
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
  });
});

describe("QR sign-in CORS preflight", () => {
  test("permits the poll-secret header from an allowed Studio origin", () => {
    const response = handlePreflight(
      new Request("http://worker.test/auth/qr/requests/id", {
        method: "OPTIONS",
        headers: {
          Origin: STUDIO_ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": QR_POLL_SECRET_HEADER,
        },
      }),
    );
    expect(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/)).toContain(
      QR_POLL_SECRET_HEADER.toLowerCase(),
    );
  });
});

describe("brief planner CORS preflight", () => {
  test("permits the plan version header the Studio UI sends on every brief request", () => {
    const response = handlePreflight(
      new Request("http://worker.test/tasks/id/brief", {
        method: "OPTIONS",
        headers: {
          Origin: STUDIO_ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": BRIEF_PLAN_VERSION_HEADER,
        },
      }),
    );
    expect(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/)).toContain(
      BRIEF_PLAN_VERSION_HEADER.toLowerCase(),
    );
  });
});

describe("conditional save CORS preflight", () => {
  test("permits If-Match from an allowed Studio origin, so the desktop and iOS shells can save conditionally", () => {
    const response = handlePreflight(
      new Request("http://worker.test/agent/sessions/session/files/index.html", {
        method: "OPTIONS",
        headers: {
          Origin: STUDIO_ORIGIN,
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "Content-Type, Authorization, If-Match",
        },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/)).toContain("if-match");
  });
});
