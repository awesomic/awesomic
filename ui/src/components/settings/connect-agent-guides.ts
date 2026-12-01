export const CONNECT_CLIENTS = ["Claude", "ChatGPT", "Claude Code", "Cursor", "Codex", "Any MCP client"] as const;

export type ConnectClient = (typeof CONNECT_CLIENTS)[number];

export const IOS_CONNECT_CLIENTS: readonly ConnectClient[] = [
  "Claude",
  "ChatGPT",
  "Any MCP client",
  "Claude Code",
  "Cursor",
  "Codex",
];

export function buildConnectCommands(mcpUrl: string) {
  const origin = new URL(mcpUrl).origin;
  return {
    claudeCodeBrowser: `claude mcp add --transport http --scope user awesomic ${mcpUrl}`,
    claudeCodeKey: `claude mcp add --transport http --scope user awesomic ${mcpUrl} --header "Authorization: Bearer $AWESOMIC_API_KEY"`,
    claudeProject: JSON.stringify(
      {
        mcpServers: {
          awesomic: {
            type: "http",
            url: mcpUrl,
            headers: { Authorization: `Bearer $${"{AWESOMIC_API_KEY}"}` },
          },
        },
      },
      null,
      2,
    ),
    cursorProject: JSON.stringify({ mcpServers: { awesomic: { url: mcpUrl } } }, null, 2),
    codexBrowser: `codex mcp add awesomic --url ${mcpUrl}\ncodex mcp login awesomic`,
    codexKey: `codex mcp add awesomic --url ${mcpUrl} --bearer-token-env-var AWESOMIC_API_KEY`,
    codexToml: `[mcp_servers.awesomic]\nurl = "${mcpUrl}"\nbearer_token_env_var = "AWESOMIC_API_KEY"`,
    vscodeProject: JSON.stringify({ servers: { awesomic: { type: "http", url: mcpUrl } } }, null, 2),
    curl: `curl -s -H "Authorization: Bearer $AWESOMIC_API_KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' ${mcpUrl}`,
    discoveryUrl: `${origin}/.well-known/oauth-protected-resource`,
    registrationUrl: `${origin}/api/connect/oauth/register`,
  };
}

export function installPrompt(client: ConnectClient, mcpUrl: string): string | null {
  if (client === "Claude" || client === "ChatGPT") return null;

  const commands = buildConnectCommands(mcpUrl);
  const intent = "Connect yourself to my Awesomic Studio account through its MCP server.";
  const browserSignIn = "Sign-in happens in my browser — never ask me to paste a key or token into this chat.";
  const confirmation = "When connected, list my Awesomic Studio projects to confirm it works.";

  if (client === "Claude Code") {
    return [
      intent,
      `Run: ${commands.claudeCodeBrowser}`,
      "Then run /mcp, choose awesomic, and sign in.",
      browserSignIn,
      confirmation,
    ].join("\n");
  }

  if (client === "Codex") {
    return [intent, `Run:\n${commands.codexBrowser}`, browserSignIn, confirmation].join("\n");
  }

  if (client === "Cursor") {
    return [
      intent,
      "In ~/.cursor/mcp.json, add this entry under mcpServers:",
      `"awesomic": { "url": "${mcpUrl}" }`,
      "Then open Cursor Settings → MCP and log in to awesomic.",
      browserSignIn,
      confirmation,
    ].join("\n");
  }

  return [
    intent,
    "Add a remote MCP server named awesomic.",
    "Transport: Streamable HTTP",
    `URL: ${mcpUrl}`,
    "Authenticate with OAuth 2.1 sign-in in the browser.",
    browserSignIn,
    confirmation,
  ].join("\n");
}

export function buildCursorDeeplink(mcpUrl: string): string {
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=awesomic&config=${btoa(JSON.stringify({ url: mcpUrl }))}`;
}

export function buildVsCodeDeeplink(mcpUrl: string): string {
  const config = encodeURIComponent(JSON.stringify({ name: "awesomic", type: "http", url: mcpUrl }));
  return `vscode:mcp/install?${config}`;
}
