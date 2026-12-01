import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { apiNetworkBackoff } from "../../../lib/api-network-backoff";
import { NetworkReconnectBanner } from "../NetworkReconnectBanner";

afterEach(() => apiNetworkBackoff.reset());

test("renders one polite reconnecting status only while GET traffic is degraded", async () => {
  expect(renderToStaticMarkup(<NetworkReconnectBanner />)).toBe("");

  const first = await apiNetworkBackoff.acquire();
  const concurrent = await apiNetworkBackoff.acquire();
  apiNetworkBackoff.reportFailure(first);
  apiNetworkBackoff.reportFailure(concurrent);

  const degraded = renderToStaticMarkup(<NetworkReconnectBanner />);
  expect(degraded.match(/role="status"/g)).toHaveLength(1);
  expect(degraded).toContain('aria-live="polite"');
  expect(degraded).toContain("Reconnecting…");
  expect(degraded).toContain("pointer-events-none fixed right-3 top-3 z-40");
  expect(degraded).toContain("text-xs text-muted-foreground");
  expect(degraded).toContain("motion-safe:animate-spin");
  expect(degraded).not.toContain("w-full");
  expect(degraded).not.toContain("border-warning");
  expect(degraded).not.toContain("bg-warning");
  expect(degraded).not.toContain("min-h-10");

  apiNetworkBackoff.reportSuccess(first);
  expect(renderToStaticMarkup(<NetworkReconnectBanner />)).toBe("");
});
