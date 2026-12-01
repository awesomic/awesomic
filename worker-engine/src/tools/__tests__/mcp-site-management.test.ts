import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function textContent(result: unknown): string {
  if (!result || typeof result !== "object") throw new Error("MCP result must be an object");
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) throw new Error("MCP result must include content");
  const text = content.find(
    (item: unknown): item is { type: "text"; text: string } =>
      Boolean(item) &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string",
  );
  if (!text) throw new Error("MCP result must include text content");
  return text.text;
}

test("host MCP registers exactly the approved workspace-relative-path site-management surface", async () => {
  const client = new Client({ name: "site-management-contract-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/tools/__tests__/fixtures/mcp-site-management-host-fixture.ts"],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools(undefined, { timeout: 10_000 });
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "add_or_update_page",
      "publish_site",
      "rename_site_link",
      "set_page_source",
      "set_site_access",
      "site_status",
    ]);
    const access = listed.tools.find((tool) => tool.name === "set_site_access");
    const rename = listed.tools.find((tool) => tool.name === "rename_site_link");
    expect(access?.inputSchema).toMatchObject({
      properties: { access: { type: "string", enum: ["project", "public"] } },
      required: ["access"],
    });
    expect(rename?.inputSchema).toMatchObject({ properties: { slug: { type: "string" } }, required: ["slug"] });
    const add = listed.tools.find((tool) => tool.name === "add_or_update_page");
    const set = listed.tools.find((tool) => tool.name === "set_page_source");
    const publish = listed.tools.find((tool) => tool.name === "publish_site");
    expect(add?.inputSchema).toMatchObject({ properties: { file_path: { type: "string" } } });
    expect(set?.inputSchema).toMatchObject({ properties: { file_path: { type: "string" } } });
    expect(JSON.stringify(publish?.inputSchema)).toContain('"publish_root"');
    expect(JSON.stringify(publish?.inputSchema)).toContain('"null"');
    expect(JSON.stringify(listed.tools)).not.toContain("project_id");
    expect(JSON.stringify(listed.tools)).not.toContain("file_id");
    const status = await client.callTool({ name: "site_status", arguments: { task_id: "caller-controlled" } });
    expect(status.isError).not.toBe(true);
    expect(JSON.parse(textContent(status))).toMatchObject({
      site: { project_id: "00000000-0000-4000-8000-000000000001", created_by: "trusted-user" },
    });
    const workerError = await client.callTool({
      name: "set_page_source",
      arguments: { page_path: "/", file_path: "not-html.txt", project_id: "caller-controlled" },
    });
    expect(workerError.isError).toBe(true);
    expect(JSON.parse(textContent(workerError))).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "only generated HTML artifacts can be published as sites",
    });
    const invalidRoot = await client.callTool({ name: "publish_site", arguments: { publish_root: "" } });
    expect(invalidRoot.isError).toBe(true);
    for (const filePath of ["throw-plain.html", "throw-worker-300.html", "throw-worker-500.html"]) {
      const internalError = await client.callTool({
        name: "set_page_source",
        arguments: { page_path: "/", file_path: filePath },
      });
      expect(internalError.isError).toBe(true);
      const content = textContent(internalError);
      expect(JSON.parse(content)).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_FAILED",
        message: "Site management request failed",
        statusCode: 500,
      });
      expect(content).not.toContain("secret-db-host");
      expect(content).not.toContain("hunter2");
      expect(content).not.toContain("s3cr3t");
      expect(content).not.toContain("/private/site");
      expect(content).not.toContain("INTERNAL_STORAGE_FAILURE");
      expect(content).not.toContain("redirect-secret");
      expect(content).not.toContain("INTERNAL_REDIRECT_FAILURE");
    }
  } finally {
    await client.close();
  }
});

test("host MCP preserves viewer status while refusing site mutations", async () => {
  const client = new Client({ name: "site-management-viewer-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/tools/__tests__/fixtures/mcp-site-management-host-fixture.ts"],
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      SITE_MANAGEMENT_TEST_PROJECT_ROLE: "viewer",
    },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const status = await client.callTool({ name: "site_status", arguments: {} });
    expect(status.isError).not.toBe(true);
    expect(JSON.parse(textContent(status))).toMatchObject({
      site: { current_user_can_publish: false },
    });

    const denied = await client.callTool({ name: "publish_site", arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(textContent(denied))).toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  } finally {
    await client.close();
  }
});

test("host MCP refuses a task creator whose team membership was revoked", async () => {
  const client = new Client({ name: "site-management-revoked-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/tools/__tests__/fixtures/mcp-site-management-host-fixture.ts"],
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      SITE_MANAGEMENT_TEST_PROJECT_ROLE: "revoked",
    },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const denied = await client.callTool({ name: "publish_site", arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(textContent(denied))).toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  } finally {
    await client.close();
  }
});
