import type { AgentDefinition, Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";

type ClaudeAgents = NonNullable<ClaudeSdkOptions["agents"]>;

const DEPLOY_PREVIEW_TOOL = "mcp__deploy__deploy_preview";
const SANDBOX_WRITE_TOOL = "Write";
const SANDBOX_HTML_OUTPUT_PATH = "./index.html";
const SANDBOX_SLIDE_OUTPUT_PATH = "./slides/slide-NN/index.html";

/**
 * Convert host SDK agent definitions into the contract accepted by sandbox
 * Claude's `--agents` flag. Only MCP servers that survived the per-run sandbox
 * config may be referenced, otherwise strict MCP mode leaves subagents with
 * advertised tools that cannot run.
 */
export function sandboxAgentsForClaude(
  agents: ClaudeSdkOptions["agents"],
  sandboxMcpServers: Record<string, unknown>,
): ClaudeSdkOptions["agents"] {
  if (!agents) return undefined;
  const availableServers = new Set(Object.keys(sandboxMcpServers));
  const out: ClaudeAgents = {};

  for (const [name, definition] of Object.entries(agents)) {
    const usesDeployPreview = definition.tools?.includes(DEPLOY_PREVIEW_TOOL) ?? false;
    const sandboxDefinition: AgentDefinition = {
      ...definition,
      prompt: usesDeployPreview ? renderSandboxOutputPrompt(name, definition.prompt) : definition.prompt,
    };
    if (definition.tools) {
      sandboxDefinition.tools = definition.tools.filter((tool) => {
        const server = mcpServerForTool(tool);
        return !server || availableServers.has(server);
      });
      if (usesDeployPreview && !sandboxDefinition.tools.includes(SANDBOX_WRITE_TOOL)) {
        sandboxDefinition.tools.push(SANDBOX_WRITE_TOOL);
      }
    }
    if (definition.mcpServers) {
      sandboxDefinition.mcpServers = definition.mcpServers.filter(
        (server): server is string => typeof server === "string" && availableServers.has(server),
      );
    }
    out[name] = sandboxDefinition;
  }

  return out;
}

function mcpServerForTool(tool: string): string | null {
  const match = tool.match(/^mcp__(.+?)__/);
  return match?.[1] ?? null;
}

function renderSandboxOutputPrompt(name: string, prompt: string): string {
  const outputPath = name === "presenter" ? SANDBOX_SLIDE_OUTPUT_PATH : SANDBOX_HTML_OUTPUT_PATH;
  return [
    [
      "## Sandbox Output Contract",
      "",
      "Write complete artifact files directly inside the current workspace; the sandbox file bridge pulls them back after the turn.",
      "",
      `- Use Write or Edit to save the complete artifact at \`${outputPath}\`.`,
      "- For multi-page work, save the requested slug as a workspace-relative HTML file such as `./about.html`.",
      "- Do not rely on preview or deploy MCP tools in this sandbox agent.",
    ].join("\n"),
    rewriteDeployPreviewReferences(prompt),
  ].join("\n\n");
}

function rewriteDeployPreviewReferences(prompt: string): string {
  return prompt
    .replaceAll(
      `${DEPLOY_PREVIEW_TOOL}(html_code: "<!DOCTYPE html>...")`,
      'Write(file_path: "./index.html", content: "<!DOCTYPE html>...")',
    )
    .replaceAll(
      `${DEPLOY_PREVIEW_TOOL}(html_code: "...", page_slug: "slides/slide-NN")`,
      'Write(file_path: "./slides/slide-NN/index.html", content: "...")',
    )
    .replaceAll(
      `${DEPLOY_PREVIEW_TOOL}(html_code: "...", page_slug: "about")`,
      'Write(file_path: "./about.html", content: "...")',
    )
    .replaceAll(
      `${DEPLOY_PREVIEW_TOOL}(html_code: "<!DOCTYPE html>...", page_slug: "slides/slide-NN")`,
      'Write(file_path: "./slides/slide-NN/index.html", content: "<!DOCTYPE html>...")',
    )
    .replaceAll(DEPLOY_PREVIEW_TOOL, "Write")
    .replaceAll("deploy_preview", "workspace file write")
    .replaceAll(
      "Do NOT use `Write` for HTML output — `Write` is canonical.",
      "`Write` is canonical for HTML output in the sandbox.",
    );
}
