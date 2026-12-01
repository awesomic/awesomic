import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const IMAGEGEN_ENTRYPOINT = resolve(import.meta.dir, "../mcp-imagegen.ts");
/** Not the built-in defaults, so the assertions prove the turn's models reached the agent. */
const PICKED_IMAGE_MODEL = "google/gemini-3-pro-image";
const PICKED_VIDEO_MODEL = "kwaivgi/kling-v3.0-pro";

test("media tools tell the agent to keep the chat's model unless the person asks for another", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "imagegen-chat-image-model-"));
  const client = new Client({ name: "imagegen-chat-image-model-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [IMAGEGEN_ENTRYPOINT],
    cwd: workspace,
    env: {
      OPENROUTER_API_KEY: "sbx_scoped_image_token",
      OPENROUTER_BASE_URL: "http://127.0.0.1:9/proxy/openrouter/api/v1",
      SOMIC_TASK_CWD: workspace,
      IMAGE_GEN_MODEL: PICKED_IMAGE_MODEL,
      VIDEO_GEN_MODEL: PICKED_VIDEO_MODEL,
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const tools = await client.listTools(undefined, { timeout: 10_000 });
    for (const [name, kind, picked] of [
      ["generate_image", "image", PICKED_IMAGE_MODEL],
      ["edit_image", "image", PICKED_IMAGE_MODEL],
      ["generate_video", "video", PICKED_VIDEO_MODEL],
    ] as const) {
      const tool = tools.tools.find((candidate) => candidate.name === name);
      const description = tool?.description ?? "";
      expect(description).toContain(`This chat's ${kind} model is \`${picked}\`. Leave \`model\` unset to use it.`);
      expect(description).toContain("Set `model` only when the person's message asks for a different model");
      expect(description).not.toContain("server default");
      const modelParam = (tool?.inputSchema.properties?.model ?? {}) as { description?: string };
      expect(modelParam.description).toContain(`\`${picked}\``);
      expect(modelParam.description).not.toMatch(/_GEN_MODEL/);
    }
  } finally {
    await client.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});
