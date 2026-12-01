import { describe, expect, test } from "bun:test";
import { isRedirectResponse, pinnedHostname, pinnedRequest, resolvePinnedAddress } from "../pinned-request.ts";

const answers = (addresses: string[]) => (async () => addresses.map((address) => ({ address, family: 4 }))) as never;

describe("resolvePinnedAddress", () => {
  test("uses a literal address as is and resolves a name to its first answer", async () => {
    expect(await resolvePinnedAddress("93.184.216.34")).toEqual({
      kind: "pinned",
      pinned: { address: "93.184.216.34", family: 4 },
    });
    expect(await resolvePinnedAddress("one.example", { lookup: answers(["93.184.216.34", "93.184.216.35"]) })).toEqual({
      kind: "pinned",
      pinned: { address: "93.184.216.34", family: 4 },
    });
  });

  test("a name with no answer is unreachable, a name with any reserved answer is refused whole", async () => {
    expect(await resolvePinnedAddress("none.example", { lookup: answers([]) })).toEqual({ kind: "no_answer" });
    expect(await resolvePinnedAddress("mixed.example", { lookup: answers(["93.184.216.34", "127.0.0.1"]) })).toEqual({
      kind: "reserved",
    });
    expect(await resolvePinnedAddress("private.example", { lookup: answers(["10.0.0.8"]) })).toEqual({
      kind: "reserved",
    });
  });

  test("an aborted lookup rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const pending = resolvePinnedAddress("slow.example", {
      lookup: (() => new Promise(() => {})) as never,
      signal: controller.signal,
    });
    controller.abort(new Error("gave up"));
    await expect(pending).rejects.toThrow("gave up");
  });
});

describe("pinnedRequest", () => {
  test("sends to the pinned address while the original host stays the HTTP Host and TLS identity, with no redirects or credentials", () => {
    const { url, init } = pinnedRequest(
      new URL("https://one.example:8443/a?b=1"),
      { address: "93.184.216.34", family: 4 },
      { method: "POST", headers: { "content-type": "text/plain" }, credentials: "include", redirect: "follow" },
      undefined,
    );
    expect(url.toString()).toBe("https://93.184.216.34:8443/a?b=1");
    expect(new Headers(init.headers).get("host")).toBe("one.example:8443");
    expect(new Headers(init.headers).get("content-type")).toBe("text/plain");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.keepalive).toBe(false);
    const tls = (init as { tls: { serverName?: string; rejectUnauthorized: boolean } }).tls;
    expect(tls.rejectUnauthorized).toBe(true);
    expect(tls.serverName).toBe("one.example");
  });

  test("brackets an IPv6 address and names no TLS server for a literal host", () => {
    const six = pinnedRequest(
      new URL("https://one.example/"),
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      {},
      undefined,
    );
    expect(six.url.hostname).toBe("[2606:2800:220:1:248:1893:25c8:1946]");
    expect(pinnedHostname(six.url)).toBe("2606:2800:220:1:248:1893:25c8:1946");
    const literal = pinnedRequest(
      new URL("https://93.184.216.34/"),
      { address: "93.184.216.34", family: 4 },
      {},
      undefined,
    );
    expect((literal.init as { tls: { serverName?: string } }).tls.serverName).toBeUndefined();
  });

  test("a redirect that still comes back is recognised", () => {
    expect(isRedirectResponse(new Response(null, { status: 302 }))).toBe(true);
    expect(isRedirectResponse(new Response("ok"))).toBe(false);
  });
});
