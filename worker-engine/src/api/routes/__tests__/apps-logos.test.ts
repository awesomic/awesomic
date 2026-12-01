import { describe, expect, test } from "bun:test";
import { appLogoPath } from "@/apps/app-wire.ts";
import { APP_LOGO_MAX_BYTES, createAppsLogoHandler } from "../apps-logos.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';

function harness(upstream: () => Response, catalog: readonly string[] = ["acme_crm"]) {
  const fetched: string[] = [];
  const queries: unknown[][] = [];
  const handler = createAppsLogoHandler({
    pool: {
      query: (async (_sql: string, values: unknown[]) => {
        queries.push(values);
        return { rows: [], rowCount: catalog.includes(String(values[0])) ? 1 : 0 };
      }) as never,
    },
    fetchImpl: (async (url: string | URL | Request) => {
      fetched.push(String(url));
      return upstream();
    }) as typeof fetch,
  });
  const get = (toolkit: string) => handler(new Request(`http://studio.test/api${appLogoPath(toolkit)}`));
  return { get, handler, fetched, queries };
}

describe("app logos served by Studio", () => {
  test("the wire carries a Studio path, never the partner's host", () => {
    expect(appLogoPath("gmail")).toBe("/apps/logos/gmail");
  });

  test("a known app's image comes from the one fixed upstream, with safe headers, and is cached", async () => {
    const { get, fetched } = harness(() => new Response(SVG, { headers: { "Content-Type": "image/svg+xml" } }));
    const first = await get("gmail");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(SVG);
    expect(first.headers.get("content-type")).toBe("image/svg+xml");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(first.headers.get("content-security-policy")).toContain("sandbox");
    expect(first.headers.get("cache-control")).toContain("max-age=86400");
    expect((await get("gmail")).status).toBe(200);
    expect(fetched).toEqual(["https://logos.composio.dev/api/gmail"]);
  });

  test("bad slugs and toolkits Studio does not know never reach the upstream", async () => {
    const { get, fetched } = harness(() => new Response(SVG, { headers: { "Content-Type": "image/svg+xml" } }));
    for (const toolkit of ["Bad Slug", "../etc", "x".repeat(80), "unknown_app"]) {
      expect((await get(toolkit)).status).toBe(404);
    }
    expect(fetched).toEqual([]);
    expect((await get("acme_crm")).status).toBe(200);
  });

  test("an Awesomic app's slug never fetches the partner's logo, even when a partner row shares it", async () => {
    const { get, fetched } = harness(
      () => new Response(SVG, { headers: { "Content-Type": "image/svg+xml" } }),
      ["browser", "acme_crm"],
    );
    expect((await get("browser")).status).toBe(404);
    expect(fetched).toEqual([]);
  });

  test("a malformed percent-encoding is a 404, not a server error", async () => {
    const { handler, fetched } = harness(() => new Response(SVG, { headers: { "Content-Type": "image/svg+xml" } }));
    expect((await handler(new Request("http://studio.test/api/apps/logos/%"))).status).toBe(404);
    expect(fetched).toEqual([]);
  });

  test("non-image answers, oversize bodies and upstream errors are a 404", async () => {
    for (const upstream of [
      () => new Response("<html>hi</html>", { headers: { "Content-Type": "text/html" } }),
      () => new Response("x".repeat(APP_LOGO_MAX_BYTES + 1), { headers: { "Content-Type": "image/png" } }),
      () => new Response("missing", { status: 404, headers: { "Content-Type": "image/png" } }),
      () => {
        throw new Error("network");
      },
    ]) {
      expect((await harness(upstream).get("slack")).status).toBe(404);
    }
  });
});
