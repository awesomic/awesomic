import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browseViaBroker, resolveBrowseTransport } from "../browse-broker-client.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(response: {
  ok?: boolean;
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}): void {
  globalThis.fetch = (async () => ({
    ok: response.ok ?? true,
    status: response.status ?? 200,
    headers: new Headers(response.headers ?? {}),
    json: async () => response.json,
    text: async () => response.text ?? (response.json === undefined ? "" : JSON.stringify(response.json)),
  })) as unknown as typeof fetch;
}

describe("browseViaBroker", () => {
  test("prefers broker when configured and otherwise allows direct Playwright", () => {
    expect(resolveBrowseTransport({ brokerRequired: true })).toMatchObject({
      kind: "configuration_error",
      message: expect.stringContaining("BROWSER_BROKER_CONFIGURATION_MISSING"),
    });
    expect(resolveBrowseTransport({ brokerUrl: "https://host/proxy/browse", brokerToken: "scoped" })).toEqual({
      kind: "broker",
      brokerUrl: "https://host/proxy/browse",
      brokerToken: "scoped",
    });
    // Full public sandbox egress: missing broker is direct, not a hard error.
    expect(resolveBrowseTransport({})).toEqual({ kind: "direct" });
  });

  test("writes returned artifacts to save_dir and rewrites host temp paths to the local dir", async () => {
    const saveDir = await mkdtemp(join(tmpdir(), "browse-client-"));
    const hostTemp = "/tmp/somic-browse-HOST";
    try {
      mockFetch({
        json: {
          result: {
            content: [
              { type: "text", text: JSON.stringify({ saved_files: { html: `${hostTemp}/x.com-reference.html` } }) },
            ],
          },
          files: [{ name: "x.com-reference.html", base64: Buffer.from("<html>hi</html>").toString("base64") }],
          tempDir: hostTemp,
        },
      });
      const result = await browseViaBroker({ url: "https://x.com", saveDir }, "https://host/proxy/browse", "tok");

      const files = await readdir(saveDir);
      expect(files).toContain("x.com-reference.html");
      expect(await readFile(join(saveDir, "x.com-reference.html"), "utf8")).toBe("<html>hi</html>");

      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain(`${saveDir}/x.com-reference.html`);
      expect(text).not.toContain(hostTemp);
    } finally {
      await rm(saveDir, { recursive: true, force: true });
    }
  });

  test("carries the independently known runtime session identity to the broker", async () => {
    let headers = new Headers();
    globalThis.fetch = (async (_input, init) => {
      headers = new Headers(init?.headers);
      return new Response(
        JSON.stringify({ result: { content: [{ type: "text", text: "ok" }] }, files: [], tempDir: "" }),
        {
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof fetch;
    await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "rt_browser", {
      sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    expect(headers.get("x-somic-runtime-session-id")).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  });

  test("surfaces a non-2xx broker response as an isError result", async () => {
    mockFetch({ ok: false, status: 502, text: "bad gateway" });
    const result = await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "tok");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("502");
  });

  test("a gateway's HTML 502 page reads as a named reason, never as markup", async () => {
    mockFetch({
      ok: false,
      status: 502,
      headers: { "content-type": "text/html" },
      text: "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>",
    });
    const result = await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "tok");
    const text = (result.content[0] as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(text).toContain("HTTP 502 with an HTML page (text/html)");
    expect(text).not.toContain("<!DOCTYPE");
  });

  test("a 200 HTML page instead of JSON reads as a named reason, never as invalid json", async () => {
    mockFetch({
      status: 200,
      headers: { "content-type": "text/html" },
      text: "<!DOCTYPE html><html><head><title>Sign in</title></head><body>login</body></html>",
    });
    const result = await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "tok");
    const text = (result.content[0] as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(text).toContain("HTTP 200 with an HTML page (text/html)");
    expect(text).not.toContain("<!DOCTYPE");
  });

  test("a JSON null reply is a named failure, not a thrown error", async () => {
    mockFetch({ status: 200, headers: { "content-type": "application/json" }, text: "null" });
    const result = await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "tok");

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("browse broker: The service answered HTTP 200 with JSON null");
  });

  test("returns a clear timeout error before a public tunnel can surface a 524", async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "AbortError")));
      })) as typeof fetch;

    const result = await browseViaBroker({ url: "https://x.com" }, "https://host/proxy/browse", "tok", {
      timeoutMs: 1,
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("BROWSER_BROKER_TIMEOUT");
  });

  test("sanitizes a path-traversal file name so it cannot escape save_dir", async () => {
    const saveDir = await mkdtemp(join(tmpdir(), "browse-client-"));
    try {
      mockFetch({
        json: {
          result: { content: [{ type: "text", text: "{}" }] },
          files: [{ name: "../../etc/evil", base64: Buffer.from("x").toString("base64") }],
          tempDir: "",
        },
      });
      await browseViaBroker({ url: "https://x.com", saveDir }, "https://host/proxy/browse", "tok");
      const files = await readdir(saveDir);
      expect(files).toContain(".._.._etc_evil"); // each `/` replaced with `_`, stays flat in save_dir
      expect(files.some((f) => f.includes("/"))).toBe(false);
    } finally {
      await rm(saveDir, { recursive: true, force: true });
    }
  });
});
