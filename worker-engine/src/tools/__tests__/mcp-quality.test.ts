import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const QUALITY_ENTRYPOINT = resolve(import.meta.dir, "../mcp-quality.ts");

function toolPayload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const text = Array.isArray(result.content)
    ? result.content.find((part): part is { type: "text"; text: string } =>
        Boolean(part && typeof part === "object" && part.type === "text" && typeof part.text === "string"),
      )
    : undefined;
  if (!text) throw new Error("expected a text MCP result");
  return JSON.parse(text.text) as Record<string, unknown>;
}

test("score_html reports a missing non-image local asset for same-turn Skill repair", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "mcp-quality-asset-audit-")));
  await writeFile(
    join(workspace, "index.html"),
    `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles/missing.css"></head><body><section><h1>Example</h1></section></body></html>`,
  );
  const client = new Client({ name: "mcp-quality-asset-audit-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [QUALITY_ENTRYPOINT],
    cwd: workspace,
    env: { ...process.env, SOMIC_TASK_CWD: workspace, ARTIFACTS_DIR: workspace },
    stderr: "pipe",
  });

  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "score_html", arguments: { file_path: "index.html" } }, undefined, {
      timeout: 15_000,
    });
    const payload = toolPayload(result);
    expect(result.isError).not.toBe(true);
    expect(payload.missing_local_assets).toEqual(["styles/missing.css (referenced by index.html)"]);
  } finally {
    await client.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("score_html reports a missing asset referenced by an existing stylesheet", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "mcp-quality-css-audit-")));
  await writeFile(
    join(workspace, "index.html"),
    '<link rel="stylesheet" href="styles/site.css"><main><h1>Example</h1></main>',
  );
  await mkdir(join(workspace, "styles"));
  await Bun.write(join(workspace, "styles/site.css"), '.hero { background: url("../images/missing.png") }');
  const client = new Client({ name: "mcp-quality-css-audit-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [QUALITY_ENTRYPOINT],
    cwd: workspace,
    env: { ...process.env, SOMIC_TASK_CWD: workspace, ARTIFACTS_DIR: workspace },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const payload = toolPayload(
      await client.callTool({ name: "score_html", arguments: { file_path: "index.html" } }, undefined, {
        timeout: 15_000,
      }),
    );
    expect(payload.missing_local_assets).toContain("images/missing.png (referenced by stylesheet)");
  } finally {
    await client.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});

test("score_html follows nested stylesheet imports", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "mcp-quality-css-import-")));
  await writeFile(join(workspace, "index.html"), '<link rel="stylesheet" href="styles/site.css">');
  await mkdir(join(workspace, "styles"));
  await Bun.write(join(workspace, "styles/site.css"), '@import "nested.css";');
  await Bun.write(join(workspace, "styles/nested.css"), '.hero { background: url("../images/missing.png") }');
  const client = new Client({ name: "mcp-quality-css-import-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [QUALITY_ENTRYPOINT],
    cwd: workspace,
    env: { ...process.env, SOMIC_TASK_CWD: workspace, ARTIFACTS_DIR: workspace },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const payload = toolPayload(
      await client.callTool({ name: "score_html", arguments: { file_path: "index.html" } }, undefined, {
        timeout: 15_000,
      }),
    );
    expect(payload.missing_local_assets).toContain("images/missing.png (referenced by stylesheet)");
  } finally {
    await client.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});
