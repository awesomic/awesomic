/**
 * Tests for `detectBotBlock` — Fix-D follow-up (2026-05-01).
 *
 * A dogfood run showed a Cloudflare WAF challenge being
 * silently saved to `<run>/reference/{domain}-*` as if it were the user's
 * intended content. design-tokens.json carried Cloudflare's link blue,
 * "Sorry, you have been blocked" typography samples, and `cf-*` class
 * names — ui_designer read those as a legitimate reference and produced
 * a design with no relation to the user's URL.
 *
 * The detector pins the title patterns + HTML markers + status-code
 * heuristic so a regression here can't silently re-introduce that
 * failure mode. Each `blocked: true` case also asserts the reason string
 * so a downstream consumer (the agent's tool result) gets a useful
 * pivot signal.
 */

import { describe, expect, test } from "bun:test";
import {
  BROWSE_HTML_INLINE_MAX_BYTES,
  BROWSE_HTML_INLINE_PERSISTED_BYTES,
  buildBrowseHtmlSnippet,
  detectBotBlock,
} from "../browser-utils.ts";

describe("detectBotBlock — title patterns", () => {
  test("Cloudflare 'Attention Required' page is blocked", () => {
    const r = detectBotBlock({
      title: "Attention Required! | Cloudflare",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("Cloudflare");
  });

  test("Cloudflare 'Just a moment...' challenge is blocked", () => {
    const r = detectBotBlock({
      title: "Just a moment...",
      html: "<html></html>",
      statusCode: 200,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("Cloudflare");
  });

  test("Cloudflare 'You have been blocked' is blocked", () => {
    const r = detectBotBlock({
      title: "Sorry, you have been blocked",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
  });

  test("Cloudflare error code 1020 in title is blocked", () => {
    const r = detectBotBlock({
      title: "Error 1020 — Access denied | Cloudflare",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("1020");
  });

  test("Imperva 'Pardon Our Interruption' is blocked", () => {
    const r = detectBotBlock({
      title: "Pardon Our Interruption",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toMatch(/imperva|distil/i);
  });

  test("AWS WAF 'Request Unsuccessful' is blocked", () => {
    const r = detectBotBlock({
      title: "Request unsuccessful. Incapsula incident ID: 1234-5678",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
  });

  test("Sucuri firewall page is blocked", () => {
    const r = detectBotBlock({
      title: "Sucuri WebSite Firewall - Access Denied",
      html: "<html></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
  });

  test("Cloudflare Turnstile / 'verifying you are human' is blocked", () => {
    const r = detectBotBlock({
      title: "Verifying you are human",
      html: "<html></html>",
      statusCode: 200,
    });
    expect(r.blocked).toBe(true);
  });
});

describe("detectBotBlock — HTML markers", () => {
  test("Cloudflare Ray ID in HTML is blocked", () => {
    const r = detectBotBlock({
      title: "Some innocent-looking title",
      html: "<div>Cloudflare Ray ID: 9f51488d193c1855 — Your IP</div>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("Cloudflare");
  });

  test("cf-error-overview class is blocked", () => {
    const r = detectBotBlock({
      title: "ok",
      html: '<div class="cf-wrapper cf-header cf-error-overview"><h1>Sorry</h1></div>',
      statusCode: 200,
    });
    expect(r.blocked).toBe(true);
  });

  test("Imperva incapsula_resource is blocked", () => {
    const r = detectBotBlock({
      title: "Loading...",
      html: '<script src="/_Incapsula_Resource?SWJIYLWA=..."></script>',
      statusCode: 200,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toMatch(/imperva|incapsula/i);
  });

  test("Akamai akamai-grn marker is blocked", () => {
    const r = detectBotBlock({
      title: "Access Denied",
      html: "<p>You don't have permission. <span data-akamai-grn>Reference #18.abc</span></p>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
  });

  test("HTML scan is bounded — marker at byte 50_000 is NOT detected", () => {
    // Detector scans only the first 32KB of HTML to bound work on real
    // pages. A WAF marker placed beyond that should NOT trigger.
    const padding = "x".repeat(50_000);
    const r = detectBotBlock({
      title: "Real Page",
      html: `${padding}cf-error-overview`,
      statusCode: 200,
    });
    expect(r.blocked).toBe(false);
  });
});

describe("detectBotBlock — status-code heuristic", () => {
  test("403 with a small body is blocked (generic catch-all)", () => {
    const r = detectBotBlock({
      title: "Forbidden",
      html: "<html><body>403</body></html>",
      statusCode: 403,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("403");
  });

  test("429 (rate-limited) with a small body is blocked", () => {
    const r = detectBotBlock({
      title: "Too Many Requests",
      html: "<p>rate limited</p>",
      statusCode: 429,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("429");
  });

  test("503 with a small body is blocked", () => {
    const r = detectBotBlock({
      title: "Service Unavailable",
      html: "<p>maintenance</p>",
      statusCode: 503,
    });
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("503");
  });

  test("403 with a LARGE body does NOT trip the status heuristic alone", () => {
    // A real 403 page (custom application error with full layout shell)
    // shouldn't be flagged by status alone — title + HTML markers must
    // also miss for this to reach the "not blocked" branch.
    const bigBody = `<html>${"<div>real</div>".repeat(2_000)}</html>`;
    const r = detectBotBlock({
      title: "Forbidden — Acme.com",
      html: bigBody,
      statusCode: 403,
    });
    expect(r.blocked).toBe(false);
  });
});

describe("detectBotBlock — clean pages", () => {
  test("typical landing page is NOT blocked", () => {
    const r = detectBotBlock({
      title: "Stripe — Payment Processing for the Internet",
      html: `<html><body>${"<section>real content</section>".repeat(200)}</body></html>`,
      statusCode: 200,
    });
    expect(r.blocked).toBe(false);
    expect(r.reason).toBe("");
  });

  test("page with 'access' or 'cloudflare' word in marketing copy but no WAF signals is NOT blocked", () => {
    // Defensive — make sure we don't false-positive on phrases like
    // "Get instant access to Cloudflare's API". Marketing copy uses
    // these words legitimately.
    const r = detectBotBlock({
      title: "Acme — Modern infrastructure",
      html: "<p>We use Cloudflare for our CDN. Get instant access to all features.</p>",
      statusCode: 200,
    });
    expect(r.blocked).toBe(false);
  });

  test("null statusCode (rare playwright path) does not crash and falls through to 'not blocked' when no other signals", () => {
    const r = detectBotBlock({
      title: "Real page",
      html: "<html><body>real</body></html>",
      statusCode: null,
    });
    expect(r.blocked).toBe(false);
  });
});

describe("buildBrowseHtmlSnippet — inline HTML budget", () => {
  // browse_url returns a sanitized HTML block to the model. When save_dir
  // persists the full source to disk, the inline copy is redundant and a
  // ~25K-token dump re-read on every later inference of a long agent session
  // is a dominant, unbounded cost driver. The persisted excerpt budget caps it.
  test("budgets are the wire-visible constants (characterization)", () => {
    expect(BROWSE_HTML_INLINE_MAX_BYTES).toBe(100 * 1024);
    expect(BROWSE_HTML_INLINE_PERSISTED_BYTES).toBe(8 * 1024);
  });

  test("short HTML is returned whole regardless of persistence", () => {
    const html = "<html><body>short</body></html>";
    expect(buildBrowseHtmlSnippet(html, false)).toEqual({ html_snippet: html, html_truncated: false });
    expect(buildBrowseHtmlSnippet(html, true)).toEqual({ html_snippet: html, html_truncated: false });
  });

  test("HTML between the persisted and full caps is shrunk ONLY when persisted to disk", () => {
    const html = "x".repeat(20 * 1024); // 20KB: > 8KB persisted cap, < 100KB full cap
    const persisted = buildBrowseHtmlSnippet(html, true);
    expect(persisted.html_truncated).toBe(true);
    expect(persisted.html_snippet.length).toBe(BROWSE_HTML_INLINE_PERSISTED_BYTES);

    const notPersisted = buildBrowseHtmlSnippet(html, false);
    expect(notPersisted.html_truncated).toBe(false);
    expect(notPersisted.html_snippet).toBe(html);
  });

  test("HTML over the full cap is truncated even without a disk copy (no re-read fallback)", () => {
    const html = "y".repeat(150 * 1024);
    const notPersisted = buildBrowseHtmlSnippet(html, false);
    expect(notPersisted.html_truncated).toBe(true);
    expect(notPersisted.html_snippet.length).toBe(BROWSE_HTML_INLINE_MAX_BYTES);

    const persisted = buildBrowseHtmlSnippet(html, true);
    expect(persisted.html_truncated).toBe(true);
    expect(persisted.html_snippet.length).toBe(BROWSE_HTML_INLINE_PERSISTED_BYTES);
  });
});
