import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const IMAGEGEN_ENTRYPOINT = resolve(import.meta.dir, "../mcp-imagegen.ts");

test("Cursor imagegen stdio exposes image and video tools under the standard Studio media policy", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "cursor-imagegen-policy-"));
  const client = new Client({ name: "cursor-imagegen-policy-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [IMAGEGEN_ENTRYPOINT],
    cwd: workspace,
    env: {
      OPENROUTER_API_KEY: "sbx_scoped_image_token",
      OPENROUTER_BASE_URL: "http://127.0.0.1:9/proxy/openrouter/api/v1",
      SOMIC_TASK_CWD: workspace,
      IMAGE_GEN_MODEL: "google/gemini-3-pro-image",
      VIDEO_GEN_MODEL: "bytedance/seedance-2.0-fast",
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const tools = await client.listTools(undefined, { timeout: 10_000 });
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(["edit_image", "generate_image", "generate_video"]);
  } finally {
    await client.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});
