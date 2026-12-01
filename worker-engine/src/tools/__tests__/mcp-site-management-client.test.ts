import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const SESSION_ID = "00000000-0000-4000-8000-000000000091";
const originalFetch = globalThis.fetch;

describe("site-management MCP client", () => {
  beforeEach(() => {
    process.env.SITE_MANAGEMENT_BROKER_URL = "https://studio.example.test/proxy/site-management";
    process.env.SITE_MANAGEMENT_BROKER_TOKEN = "sbx_site_management";
    process.env.SOMIC_SESSION_ID = SESSION_ID;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.SITE_MANAGEMENT_BROKER_URL;
    delete process.env.SITE_MANAGEMENT_BROKER_TOKEN;
    delete process.env.SOMIC_SESSION_ID;
  });

  test("forwards only action arguments and the independently carried session header", async () => {
    const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://studio.example.test/proxy/site-management");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sbx_site_management");
      expect(new Headers(init?.headers).get("x-somic-runtime-session-id")).toBe(SESSION_ID);
      expect(JSON.parse(String(init?.body))).toEqual({
        action: "add_or_update_page",
        file_path: "site/about.html",
        page_path: "/about",
      });
      return new Response(JSON.stringify({ page_path: "/about" }), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { callSiteManagementBroker } = await import(`../mcp-site-management-client.ts?test=${Date.now()}`);
    const result = await callSiteManagementBroker("add_or_update_page", {
      file_path: "site/about.html",
      page_path: "/about",
    });

    expect(result).toEqual({ content: [{ type: "text", text: '{"page_path":"/about"}' }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a gateway's HTML 502 page reaches the agent as a plain reason, not markup", async () => {
    // nginx's stock 502 page, byte for byte: what a gateway in front of Studio
    // answers when the host behind it is down or restarting.
    const page =
      "<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n";
    globalThis.fetch = mock(
      async () => new Response(page, { status: 502, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof fetch;

    const { callSiteManagementBroker } = await import(`../mcp-site-management-client.ts?test=${Date.now()}`);
    const result = await callSiteManagementBroker("publish_site", {});

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: "bad_broker_response",
      status: 502,
      content_type: "text/html",
      message: "The service answered HTTP 502 with an HTML page (text/html) instead of JSON.",
    });
  });

  test("exposes and forwards publish_root without inventing an omitted value", async () => {
    const requestBodies: unknown[] = [];
    const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ published: true }), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { createSiteManagementClientServer } = await import(
      `../mcp-site-management-client.ts?publish-root-test=${Date.now()}`
    );
    const server = createSiteManagementClientServer();
    const client = new Client({ name: "site-management-client-contract-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const listed = await client.listTools();
      const publish = listed.tools.find((tool) => tool.name === "publish_site");
      expect(JSON.stringify(publish?.inputSchema)).toContain('"publish_root"');
      expect(JSON.stringify(publish?.inputSchema)).toContain('"null"');

      await client.callTool({ name: "publish_site", arguments: { publish_root: "out" } });
      await client.callTool({ name: "publish_site", arguments: { publish_root: null } });
      await client.callTool({ name: "publish_site", arguments: {} });

      expect(requestBodies).toEqual([
        { action: "publish_site", publish_root: "out" },
        { action: "publish_site", publish_root: null },
        { action: "publish_site" },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("a timed-out publish tells the agent it may still be running and to check status first", async () => {
    // What `AbortSignal.timeout` rejects with when Studio does not answer in time.
    globalThis.fetch = mock(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    const { callSiteManagementBroker } = await import(`../mcp-site-management-client.ts?test=${Date.now()}`);
    const publish = await callSiteManagementBroker("publish_site", { publish_root: "site" });
    const rename = await callSiteManagementBroker("rename_site_link", { slug: "studio" });

    expect(publish.isError).toBe(true);
    expect(JSON.parse(publish.content[0].text)).toEqual({
      error: "site_management_broker_unavailable",
      message:
        "Studio did not answer within 60 s. The action may still be running. A publish can finish after this: call site_status before retrying.",
    });
    expect(JSON.parse(rename.content[0].text).message).toBe(
      "Studio did not answer within 60 s. The action may still be running. Call site_status to see whether it took effect before retrying.",
    );
  });

  test("a timed-out site_status says it can simply be retried", async () => {
    globalThis.fetch = mock(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    const { callSiteManagementBroker } = await import(`../mcp-site-management-client.ts?test=${Date.now()}`);
    const result = await callSiteManagementBroker("site_status", {});

    expect(JSON.parse(result.content[0].text)).toEqual({
      error: "site_management_broker_unavailable",
      message: "Studio did not answer within 60 s. This call changes nothing, so it can simply be retried.",
    });
  });

  test("a refused connection keeps its own reason", async () => {
    globalThis.fetch = mock(async () => {
      throw new TypeError("Unable to connect. Is the computer able to access the url?");
    }) as unknown as typeof fetch;

    const { callSiteManagementBroker } = await import(`../mcp-site-management-client.ts?test=${Date.now()}`);
    const result = await callSiteManagementBroker("site_status", {});

    expect(JSON.parse(result.content[0].text)).toEqual({
      error: "site_management_broker_unavailable",
      message: "Unable to connect. Is the computer able to access the url?",
    });
  });
});
