import { describe, expect, test } from "bun:test";
import {
  getDefaultDevServerPreviewUrl,
  PREVIEW_IFRAME_SANDBOX,
  resolveDevServerPreviewUrl,
} from "../dev-server-preview-url";

describe("preview iframe sandbox", () => {
  test("omits allow-same-origin so gateway-proxied app code stays opaque-origin", () => {
    // #13 same-origin escape: the DO gateway serves the preview on Studio's own
    // origin. allow-same-origin would expose Studio's cookies/DOM to framed code.
    expect(PREVIEW_IFRAME_SANDBOX).not.toContain("allow-same-origin");
    // The app still needs to execute — allow-scripts must remain.
    expect(PREVIEW_IFRAME_SANDBOX).toContain("allow-scripts");
  });
});

describe("resolveDevServerPreviewUrl", () => {
  const baseUrl = "http://127.0.0.1:44852/studio-smoke.html";
  const gatewayUrl = "https://studio.example.test/runtime/preview/rt_good/";
  const publicUrl = "https://generated-site-1a48cbcf.studio.example.test/";

  test("uses the configured URL when the input is blank", () => {
    expect(resolveDevServerPreviewUrl(baseUrl, "").url).toBe(baseUrl);
    expect(resolveDevServerPreviewUrl(baseUrl, "   ").url).toBe(baseUrl);
  });

  test("uses the browser hostname for loopback app previews", () => {
    expect(getDefaultDevServerPreviewUrl(baseUrl, { browserHostname: "studio.localhost" })).toBe(
      "http://studio.localhost:44852/studio-smoke.html",
    );
    expect(resolveDevServerPreviewUrl(baseUrl, "", { browserHostname: "studio.localhost" }).url).toBe(
      "http://studio.localhost:44852/studio-smoke.html",
    );
    expect(getDefaultDevServerPreviewUrl(baseUrl, { browserHostname: "127.0.0.1" })).toBe(baseUrl);
  });

  test("uses the public app URL as the default editable preview URL", () => {
    expect(getDefaultDevServerPreviewUrl(gatewayUrl, { publicUrl })).toBe(publicUrl);
    expect(resolveDevServerPreviewUrl(gatewayUrl, "", { publicUrl }).url).toBe(gatewayUrl);
  });

  test("builds same-app URLs from paths and relative route names", () => {
    expect(resolveDevServerPreviewUrl(baseUrl, "/login").url).toBe("http://127.0.0.1:44852/login");
    expect(resolveDevServerPreviewUrl(baseUrl, "admin/task").url).toBe("http://127.0.0.1:44852/admin/task");
    expect(resolveDevServerPreviewUrl(baseUrl, "?debug=1").url).toBe(
      "http://127.0.0.1:44852/studio-smoke.html?debug=1",
    );
  });

  test("keeps app paths on the runtime preview gateway", () => {
    expect(resolveDevServerPreviewUrl(gatewayUrl, "/login").url).toBe(
      "https://studio.example.test/runtime/preview/rt_good/login",
    );
    expect(resolveDevServerPreviewUrl(gatewayUrl, "admin/task").url).toBe(
      "https://studio.example.test/runtime/preview/rt_good/admin/task",
    );
    expect(resolveDevServerPreviewUrl(`${gatewayUrl}dashboard`, "?debug=1").url).toBe(
      "https://studio.example.test/runtime/preview/rt_good/dashboard?debug=1",
    );
  });

  test("accepts full URLs only when they stay on the running app origin", () => {
    expect(resolveDevServerPreviewUrl(baseUrl, "http://127.0.0.1:44852/login").url).toBe(
      "http://127.0.0.1:44852/login",
    );
    expect(
      resolveDevServerPreviewUrl(baseUrl, "http://studio.localhost:44852/login", {
        browserHostname: "studio.localhost",
      }).url,
    ).toBe("http://studio.localhost:44852/login");

    const crossOrigin = resolveDevServerPreviewUrl(baseUrl, "https://example.com/login");
    expect(crossOrigin.url).toBe(baseUrl);
    expect(crossOrigin.error).toBe("Preview URL must stay on the running app host or Studio hostname.");

    const wrongPort = resolveDevServerPreviewUrl(baseUrl, "http://studio.localhost:44853/login", {
      browserHostname: "studio.localhost",
    });
    expect(wrongPort.url).toBe(baseUrl);
    expect(wrongPort.error).toBe("Preview URL must stay on the running app host or Studio hostname.");
  });

  test("accepts the app public URL and previews it through the runtime gateway", () => {
    expect(resolveDevServerPreviewUrl(gatewayUrl, publicUrl, { publicUrl }).url).toBe(gatewayUrl);
    expect(resolveDevServerPreviewUrl(gatewayUrl, `${publicUrl}dashboard?tab=book#new`, { publicUrl }).url).toBe(
      "https://studio.example.test/runtime/preview/rt_good/dashboard?tab=book#new",
    );

    const wrongPublicHost = resolveDevServerPreviewUrl(
      gatewayUrl,
      "https://other-generated-site.studio.example.test/dashboard",
      { publicUrl },
    );
    expect(wrongPublicHost.url).toBe(gatewayUrl);
    expect(wrongPublicHost.error).toBe("Preview URL must stay on the running app host or Studio hostname.");
  });

  test("rejects non-http protocols", () => {
    const result = resolveDevServerPreviewUrl(baseUrl, "javascript:alert(1)");
    expect(result.url).toBe(baseUrl);
    expect(result.error).toBe("Preview URL must use http or https.");
  });
});
