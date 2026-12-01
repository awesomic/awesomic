import { describe, expect, test } from "bun:test";
import {
  PREVIEW_SHIM_FLAG,
  PREVIEW_SHIM_MARKER,
  PREVIEW_URL_ATTRIBUTES,
  previewClientShim,
  reanchorRootAbsolute,
  rewritePreviewHtml,
} from "../runtime-preview-html.ts";

const ANCHOR = "/runtime/preview/tok";

/** Extract the runnable JS body out of a `previewClientShim(...)` <script> wrapper. */
function shimBody(script: string): string {
  return script.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("rewritePreviewHtml — named attribute contract", () => {
  test("pins the URL-bearing attribute set", () => {
    // §5 #12: this list is the producer/consumer contract for what gets re-anchored.
    expect([...PREVIEW_URL_ATTRIBUTES]).toEqual(["href", "src", "action", "formaction", "poster"]);
  });
});

describe("rewritePreviewHtml — parent-climbing (the confirmed failing case)", () => {
  test('<form action="../../products"> at /products/new resolves to <anchor>/products', () => {
    const out = rewritePreviewHtml('<form action="../../products">', "/products/new", ANCHOR);
    expect(out).toBe('<form action="/runtime/preview/tok/products">');
  });

  test("deep ../../../x clamps at root", () => {
    const out = rewritePreviewHtml('<a href="../../../x">', "/products/new", ANCHOR);
    expect(out).toBe('<a href="/runtime/preview/tok/x">');
  });
});

describe("rewritePreviewHtml — resolution forms", () => {
  test("root-absolute /x", () => {
    expect(rewritePreviewHtml('<a href="/x">', "/products/new", ANCHOR)).toBe('<a href="/runtime/preview/tok/x">');
  });

  test("simple-relative x resolves against the app document path", () => {
    expect(rewritePreviewHtml('<a href="x">', "/products/new", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok/products/x">',
    );
  });

  test("./x resolves against the app document path", () => {
    expect(rewritePreviewHtml('<a href="./x">', "/products/new", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok/products/x">',
    );
  });

  test("preserves query and hash", () => {
    expect(rewritePreviewHtml('<a href="/x?a=1#h">', "/products/new", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok/x?a=1#h">',
    );
  });

  test("query-only relative keeps the current app path", () => {
    expect(rewritePreviewHtml('<a href="?sort=asc">', "/products/new", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok/products/new?sort=asc">',
    );
  });

  test("rewrites src, action, formaction, poster and single-quoted values", () => {
    expect(rewritePreviewHtml('<img src="/a.png">', "/p/x", ANCHOR)).toBe('<img src="/runtime/preview/tok/a.png">');
    expect(rewritePreviewHtml("<form action='/submit'>", "/p/x", ANCHOR)).toBe(
      "<form action='/runtime/preview/tok/submit'>",
    );
    expect(rewritePreviewHtml('<button formaction="/save">', "/p/x", ANCHOR)).toBe(
      '<button formaction="/runtime/preview/tok/save">',
    );
    expect(rewritePreviewHtml('<video poster="/thumb.jpg">', "/p/x", ANCHOR)).toBe(
      '<video poster="/runtime/preview/tok/thumb.jpg">',
    );
  });
});

describe("rewritePreviewHtml — srcset", () => {
  test("rewrites every URL in a srcset with descriptors", () => {
    expect(rewritePreviewHtml('<img srcset="/a.png 1x, /b.png 2x">', "/p/x", ANCHOR)).toBe(
      '<img srcset="/runtime/preview/tok/a.png 1x, /runtime/preview/tok/b.png 2x">',
    );
  });

  test("rewrites a width-descriptor srcset entry without a descriptor too", () => {
    expect(rewritePreviewHtml('<img srcset="/a.png 640w, /b.png">', "/p/x", ANCHOR)).toBe(
      '<img srcset="/runtime/preview/tok/a.png 640w, /runtime/preview/tok/b.png">',
    );
  });
});

describe("rewritePreviewHtml — meta refresh", () => {
  test("rewrites the url= target of a meta refresh", () => {
    expect(rewritePreviewHtml('<meta http-equiv="refresh" content="0; url=/dashboard">', "/login", ANCHOR)).toBe(
      '<meta http-equiv="refresh" content="0; url=/runtime/preview/tok/dashboard">',
    );
  });

  test("leaves a non-refresh meta content untouched", () => {
    const html = '<meta name="description" content="0; url=/x">';
    expect(rewritePreviewHtml(html, "/login", ANCHOR)).toBe(html);
  });

  test("leaves a bare-delay refresh (no url=) untouched", () => {
    const html = '<meta http-equiv="refresh" content="5">';
    expect(rewritePreviewHtml(html, "/login", ANCHOR)).toBe(html);
  });
});

describe("rewritePreviewHtml — skipped values (left untouched)", () => {
  test("fragment-only", () => {
    expect(rewritePreviewHtml('<a href="#frag">', "/p/x", ANCHOR)).toBe('<a href="#frag">');
  });

  test("absolute external URL", () => {
    expect(rewritePreviewHtml('<a href="https://ext/x">', "/p/x", ANCHOR)).toBe('<a href="https://ext/x">');
  });

  test("mailto:", () => {
    expect(rewritePreviewHtml('<a href="mailto:a@b">', "/p/x", ANCHOR)).toBe('<a href="mailto:a@b">');
  });

  test("tel:", () => {
    expect(rewritePreviewHtml('<a href="tel:+15551234">', "/p/x", ANCHOR)).toBe('<a href="tel:+15551234">');
  });

  test("data: and javascript: schemes", () => {
    expect(rewritePreviewHtml('<img src="data:image/png;base64,AAAA">', "/p/x", ANCHOR)).toBe(
      '<img src="data:image/png;base64,AAAA">',
    );
    expect(rewritePreviewHtml('<a href="javascript:void(0)">', "/p/x", ANCHOR)).toBe('<a href="javascript:void(0)">');
  });

  test("protocol-relative //host", () => {
    expect(rewritePreviewHtml('<img src="//cdn/x">', "/p/x", ANCHOR)).toBe('<img src="//cdn/x">');
  });

  test("empty value (submits to current already-prefixed document)", () => {
    expect(rewritePreviewHtml('<form action="">', "/p/x", ANCHOR)).toBe('<form action="">');
  });
});

describe("rewritePreviewHtml — idempotency", () => {
  test("already-anchored path is left alone", () => {
    expect(rewritePreviewHtml('<a href="/runtime/preview/tok/products">', "/p/x", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok/products">',
    );
  });

  test("exact anchor is left alone", () => {
    expect(rewritePreviewHtml('<a href="/runtime/preview/tok">', "/p/x", ANCHOR)).toBe(
      '<a href="/runtime/preview/tok">',
    );
  });

  test("double application is a no-op after the first pass", () => {
    const once = rewritePreviewHtml('<form action="../../products">', "/products/new", ANCHOR);
    expect(rewritePreviewHtml(once, "/products/new", ANCHOR)).toBe(once);
  });
});

describe("rewritePreviewHtml — does not touch non-URL lookalikes", () => {
  test("data-href compound attribute is not rewritten", () => {
    expect(rewritePreviewHtml('<div data-href="/x">', "/p/x", ANCHOR)).toBe('<div data-href="/x">');
  });

  test("script CONTENT is left untouched, but a <script src> attribute is rewritten", () => {
    const html = '<script src="/app.js">const href = "/api";</script>';
    expect(rewritePreviewHtml(html, "/p/x", ANCHOR)).toBe(
      '<script src="/runtime/preview/tok/app.js">const href = "/api";</script>',
    );
  });

  test("style CONTENT is left untouched", () => {
    const html = '<style>a[href="/x"]{color:red}</style>';
    expect(rewritePreviewHtml(html, "/p/x", ANCHOR)).toBe(html);
  });
});

describe("reanchorRootAbsolute — the shared predicate (server + client shim)", () => {
  test("re-anchors a root-absolute path", () => {
    expect(reanchorRootAbsolute("/api/x", ANCHOR)).toBe("/runtime/preview/tok/api/x");
  });

  test("normalizes dot segments in a root-absolute path", () => {
    expect(reanchorRootAbsolute("/a/../b", ANCHOR)).toBe("/runtime/preview/tok/b");
  });

  test("preserves query and hash", () => {
    expect(reanchorRootAbsolute("/api/x?a=1#h", ANCHOR)).toBe("/runtime/preview/tok/api/x?a=1#h");
  });

  test("leaves a protocol-relative //host untouched", () => {
    expect(reanchorRootAbsolute("//cdn/x", ANCHOR)).toBe("//cdn/x");
  });

  test("leaves an absolute (scheme) URL untouched", () => {
    expect(reanchorRootAbsolute("https://ext/x", ANCHOR)).toBe("https://ext/x");
  });

  test("is idempotent on an already-anchored path", () => {
    expect(reanchorRootAbsolute("/runtime/preview/tok/api/x", ANCHOR)).toBe("/runtime/preview/tok/api/x");
  });

  test("leaves the exact anchor untouched", () => {
    expect(reanchorRootAbsolute(ANCHOR, ANCHOR)).toBe(ANCHOR);
  });

  test("leaves a fragment-only value untouched", () => {
    expect(reanchorRootAbsolute("#frag", ANCHOR)).toBe("#frag");
  });

  test("leaves a relative (no leading slash) value untouched", () => {
    expect(reanchorRootAbsolute("relative/x", ANCHOR)).toBe("relative/x");
  });

  test("leaves an empty value untouched", () => {
    expect(reanchorRootAbsolute("", ANCHOR)).toBe("");
  });
});

describe("previewClientShim — output shape", () => {
  const shim = previewClientShim(ANCHOR);

  test("is a single inline <script> carrying the idempotency marker attribute", () => {
    // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- 'shim' is server-generated constant output (previewClientShim), never user input; this only asserts its structure.
    expect(shim.startsWith(`<script ${PREVIEW_SHIM_MARKER}>`)).toBe(true);
    expect(shim.endsWith("</script>")).toBe(true);
    // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- same: constant shim output, structural assertion only.
    expect(countOccurrences(shim, "<script")).toBe(1);
  });

  test("never contains a nested </script> terminator", () => {
    expect(shimBody(shim)).not.toContain("</script");
  });

  test("guards against double-injection with the window flag", () => {
    expect(shim).toContain(PREVIEW_SHIM_FLAG);
    expect(shim).toContain(`window.${PREVIEW_SHIM_FLAG}=true`);
  });

  test("embeds the anchor as a JS string", () => {
    expect(shim).toContain(JSON.stringify(ANCHOR));
  });

  test("embeds the SHARED reanchor predicate source (no drift with the server)", () => {
    // §5 #12: the shim carries reanchorRootAbsolute's own source, so the
    // in-browser predicate cannot diverge from the server-side one.
    expect(shim).toContain(reanchorRootAbsolute.toString());
  });

  test("patches every URL-building browser API", () => {
    expect(shim).toContain("window.fetch=");
    expect(shim).toContain("XMLHttpRequest.prototype.open=");
    expect(shim).toContain("pushState");
    expect(shim).toContain("replaceState");
    expect(shim).toContain("sendBeacon");
    expect(shim).toContain("window.WebSocket=");
    expect(shim).toContain("window.EventSource=");
    expect(shim).toContain("'assign','replace'");
  });
});

describe("previewClientShim — runtime behavior in a simulated document", () => {
  // Run the shim body against controlled globals and observe the patched APIs.
  function runShim() {
    const fetchCalls: string[] = [];
    const fetchInits: Array<Record<string, unknown> | undefined> = [];
    const xhrCalls: string[] = [];
    const pushCalls: unknown[] = [];
    const replaceCalls: unknown[] = [];
    const beaconCalls: string[] = [];
    const assignCalls: string[] = [];
    const locReplaceCalls: string[] = [];

    class FakeXHR {
      withCredentials = false;
      open(_method: string, _url: string) {
        xhrCalls.push(String(_url));
      }
    }
    const win: Record<string, unknown> = {
      fetch: (input: unknown, init?: Record<string, unknown>) => {
        fetchCalls.push(String(input));
        fetchInits.push(init);
        return Promise.resolve("ok");
      },
      WebSocket: function FakeWS() {},
      EventSource: function FakeES() {},
    };
    const location: Record<string, unknown> = {
      origin: "https://studio.test",
      assign: (url: unknown) => assignCalls.push(String(url)),
      replace: (url: unknown) => locReplaceCalls.push(String(url)),
    };
    const navigator = {
      sendBeacon: (url: unknown) => {
        beaconCalls.push(String(url));
        return true;
      },
    };
    const history = {
      pushState: (_s: unknown, _t: unknown, url: unknown) => pushCalls.push(url),
      replaceState: (_s: unknown, _t: unknown, url: unknown) => replaceCalls.push(url),
    };

    const body = shimBody(previewClientShim(ANCHOR));
    // The shim's free identifiers, injected as controlled globals.
    const run = new Function("window", "location", "navigator", "history", "XMLHttpRequest", "URL", "Request", body);
    run(win, location, navigator, history, FakeXHR, URL, Request);

    return {
      win,
      location,
      navigator,
      history,
      FakeXHR,
      fetchCalls,
      fetchInits,
      xhrCalls,
      pushCalls,
      replaceCalls,
      beaconCalls,
      assignCalls,
      locReplaceCalls,
    };
  }

  test("re-anchors a string fetch to a root-absolute path", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: string) => unknown)("/api/auth/register");
    expect(ctx.fetchCalls.at(-1)).toBe("/runtime/preview/tok/api/auth/register");
  });

  test("leaves an absolute cross-origin fetch untouched", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: string) => unknown)("https://api.stripe.com/v1/charges");
    expect(ctx.fetchCalls.at(-1)).toBe("https://api.stripe.com/v1/charges");
  });

  test("re-anchors a same-origin URL-object fetch", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: URL) => unknown)(new URL("/api/data", "https://studio.test"));
    expect(ctx.fetchCalls.at(-1)).toBe("https://studio.test/runtime/preview/tok/api/data");
  });

  test("forces credentials:'include' when it re-anchors a string fetch", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: string) => unknown)("/api/auth/register");
    expect(ctx.fetchInits.at(-1)).toEqual({ credentials: "include" });
  });

  test("respects an explicit credentials value on a re-anchored fetch", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: string, init: Record<string, unknown>) => unknown)("/api/x", { credentials: "omit" });
    expect((ctx.fetchInits.at(-1) as Record<string, unknown>).credentials).toBe("omit");
  });

  test("does not add credentials to an untouched cross-origin fetch", () => {
    const ctx = runShim();
    (ctx.win.fetch as (i: string) => unknown)("https://api.stripe.com/v1/charges");
    expect(ctx.fetchInits.at(-1)).toBeUndefined();
  });

  test("re-anchors XMLHttpRequest.open", () => {
    const ctx = runShim();
    const XHR = ctx.FakeXHR as unknown as { new (): { open(m: string, u: string): void } };
    new XHR().open("GET", "/api/list");
    expect(ctx.xhrCalls.at(-1)).toBe("/runtime/preview/tok/api/list");
  });

  test("sets withCredentials on a re-anchored XHR, but not on an untouched one", () => {
    const ctx = runShim();
    const XHR = ctx.FakeXHR as unknown as { new (): { open(m: string, u: string): void; withCredentials: boolean } };
    const reanchored = new XHR();
    reanchored.open("GET", "/api/list");
    expect(reanchored.withCredentials).toBe(true);
    const external = new XHR();
    external.open("GET", "https://api.stripe.com/charges");
    expect(external.withCredentials).toBe(false);
  });

  test("re-anchors location.assign and location.replace string urls", () => {
    const ctx = runShim();
    (ctx.location.assign as (u: string) => void)("/dashboard");
    (ctx.location.replace as (u: string) => void)("/login");
    expect(ctx.assignCalls.at(-1)).toBe("/runtime/preview/tok/dashboard");
    expect(ctx.locReplaceCalls.at(-1)).toBe("/runtime/preview/tok/login");
  });

  test("leaves a cross-origin location.assign untouched", () => {
    const ctx = runShim();
    (ctx.location.assign as (u: string) => void)("https://accounts.google.com/o/oauth2/auth");
    expect(ctx.assignCalls.at(-1)).toBe("https://accounts.google.com/o/oauth2/auth");
  });

  test("re-anchors history.pushState / replaceState string urls", () => {
    const ctx = runShim();
    (ctx.history.pushState as (s: unknown, t: unknown, u: string) => void)({}, "", "/dashboard");
    (ctx.history.replaceState as (s: unknown, t: unknown, u: string) => void)({}, "", "/settings");
    expect(ctx.pushCalls.at(-1)).toBe("/runtime/preview/tok/dashboard");
    expect(ctx.replaceCalls.at(-1)).toBe("/runtime/preview/tok/settings");
  });

  test("leaves a relative pushState url untouched (already resolves under the prefix)", () => {
    const ctx = runShim();
    (ctx.history.pushState as (s: unknown, t: unknown, u: string) => void)({}, "", "next");
    expect(ctx.pushCalls.at(-1)).toBe("next");
  });

  test("re-anchors navigator.sendBeacon", () => {
    const ctx = runShim();
    (ctx.navigator.sendBeacon as (u: string) => boolean)("/analytics");
    expect(ctx.beaconCalls.at(-1)).toBe("/runtime/preview/tok/analytics");
  });

  test("is idempotent: a second run does not re-wrap the patched APIs", () => {
    const fetchCalls: string[] = [];
    const win: Record<string, unknown> = {
      fetch: (input: unknown) => {
        fetchCalls.push(String(input));
        return Promise.resolve("ok");
      },
      WebSocket: function FakeWS() {},
      EventSource: function FakeES() {},
    };
    const location = { origin: "https://studio.test" };
    const navigator = { sendBeacon: () => true };
    const history = { pushState: () => {}, replaceState: () => {} };
    class FakeXHR {
      open() {}
    }
    const body = shimBody(previewClientShim(ANCHOR));
    const run = new Function("window", "location", "navigator", "history", "XMLHttpRequest", "URL", "Request", body);
    run(win, location, navigator, history, FakeXHR, URL, Request);
    const wrappedFetch = win.fetch;
    run(win, location, navigator, history, FakeXHR, URL, Request); // second injection = no-op
    expect(win.fetch).toBe(wrappedFetch);
    expect(win[PREVIEW_SHIM_FLAG]).toBe(true);
  });
});

describe("rewritePreviewHtml — client shim injection", () => {
  test("injects exactly one shim immediately after <head> in a full document", () => {
    const out = rewritePreviewHtml("<!doctype html><html><head></head><body></body></html>", "/", ANCHOR);
    expect(countOccurrences(out, PREVIEW_SHIM_MARKER)).toBe(1);
    expect(out).toContain(`<head><script ${PREVIEW_SHIM_MARKER}>`);
  });

  test("falls back to after <html> when there is no <head>", () => {
    const out = rewritePreviewHtml("<html><body></body></html>", "/", ANCHOR);
    expect(countOccurrences(out, PREVIEW_SHIM_MARKER)).toBe(1);
    expect(out).toContain(`<html><script ${PREVIEW_SHIM_MARKER}>`);
  });

  test("still re-anchors document attributes while injecting the shim", () => {
    const out = rewritePreviewHtml("<html><head></head><body><a href='/x'></a></body></html>", "/p/y", ANCHOR);
    expect(out).toContain("href='/runtime/preview/tok/x'");
    expect(countOccurrences(out, PREVIEW_SHIM_MARKER)).toBe(1);
  });

  test("does not inject into a bare (non-document) HTML fragment", () => {
    const out = rewritePreviewHtml('<a href="/x">', "/p/y", ANCHOR);
    expect(out).toBe('<a href="/runtime/preview/tok/x">');
    expect(out).not.toContain(PREVIEW_SHIM_MARKER);
  });

  test("injection is idempotent under double application", () => {
    const once = rewritePreviewHtml("<html><head></head><body><a href='/x'></a></body></html>", "/p/y", ANCHOR);
    const twice = rewritePreviewHtml(once, "/p/y", ANCHOR);
    expect(twice).toBe(once);
    expect(countOccurrences(twice, PREVIEW_SHIM_MARKER)).toBe(1);
  });
});
