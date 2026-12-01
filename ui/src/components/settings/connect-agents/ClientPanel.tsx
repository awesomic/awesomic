import { KeyRound, Sparkles } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui";
import { openAppDeeplink } from "@/lib/app-deeplink";
import {
  buildConnectCommands,
  buildCursorDeeplink,
  buildVsCodeDeeplink,
  type ConnectClient,
  installPrompt,
} from "../connect-agent-guides";
import { CopyBlock, CopyButton } from "./CopyBlock";
import { ClientLogo } from "./client-logo";

function TryAsking() {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">Try asking</p>
      <ul className="space-y-2">
        {[
          "List my Awesomic Studio projects.",
          "In my first project, start a chat that drafts a 2-slide launch deck.",
          "Show the latest chat in my first project.",
        ].map((prompt) => (
          <li key={prompt} className="flex items-start justify-between gap-2 rounded-md bg-muted/30 p-2 text-sm">
            <span>{prompt}</span>
            <CopyButton value={prompt} label={`Copy prompt: ${prompt}`} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Troubleshooting({ client, curl, native }: { client: ConnectClient; curl: string; native: boolean }) {
  return (
    <Collapsible className="rounded-md border p-3">
      <CollapsibleTrigger className="text-sm font-medium">Not working?</CollapsibleTrigger>
      <CollapsibleContent className="mt-3 space-y-3 text-sm text-muted-foreground">
        {client === "Claude Code" ? (
          <p>
            Run <code>claude mcp list</code>, then <code>/mcp</code>. Remove an old header with{" "}
            <code>claude mcp remove awesomic</code> and add it again to use browser sign-in.
          </p>
        ) : null}
        {client === "Codex" ? (
          <p>
            Run <code>codex mcp list</code>. If sign-in expired, run <code>codex mcp login awesomic</code>.
          </p>
        ) : null}
        {client === "Cursor" ? <p>“Needs login” is expected. Open it and approve in Studio.</p> : null}
        {client === "Claude" ? (
          <p>Remove and re-add the connector; its authentication settings cannot be edited.</p>
        ) : null}
        {client === "ChatGPT" ? (
          <p>Use ChatGPT on the web with Developer mode enabled. Business admins may need to allow it.</p>
        ) : null}
        {!native && (client === "Any MCP client" || client === "Claude Code" || client === "Codex") ? (
          <>
            <p>
              Prove a key without exposing it. A 401 means it is wrong or revoked; no create_chat in the list means
              read-only.
            </p>
            <CopyBlock value={curl} label="Copy key check command" />
          </>
        ) : null}
        <p>For a stale connection, disconnect it here and reconnect.</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ClientPanel({
  client,
  mcpUrl,
  native,
  onCreateKey,
}: {
  client: ConnectClient;
  mcpUrl: string;
  native: boolean;
  onCreateKey: (client: ConnectClient) => void;
}) {
  const commands = buildConnectCommands(mcpUrl);
  const prompt = installPrompt(client, mcpUrl);
  const isCli = client === "Claude Code" || client === "Codex";
  const canCreateKey = !native && (isCli || client === "Any MCP client");
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant="secondary">
          {client === "Claude" || client === "ChatGPT" || client === "Cursor"
            ? "Approve in your browser"
            : "Access key (for developers)"}
        </Badge>
        {canCreateKey ? (
          <Button type="button" size="sm" onClick={() => onCreateKey(client)}>
            <KeyRound aria-hidden className="size-4" />
            Create key
          </Button>
        ) : null}
      </div>
      <div>
        <p className="mb-1 text-xs font-medium text-muted-foreground">Streamable HTTP URL</p>
        <CopyBlock value={mcpUrl} label="Copy MCP URL" />
      </div>
      {!native && prompt ? (
        <div className="space-y-2">
          <CopyButton value={prompt} label={`Copy install prompt for ${client}`} variant="default" size="default">
            <Sparkles aria-hidden className="size-4" />
            Copy as prompt
          </CopyButton>
          <p className="text-sm text-muted-foreground">Paste into {client} and it sets itself up.</p>
        </div>
      ) : null}
      {client === "Claude" ? (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>Open Claude Customize → Connectors.</li>
            <li>Choose Add custom connector and paste the URL above.</li>
            <li>Choose Connect, then approve access in Studio.</li>
          </ol>
          <p className="text-sm text-muted-foreground">
            Menus in Claude change often. Search “custom connector” in Claude help if needed. A Team or Enterprise owner
            may need to enable connectors.
          </p>
        </>
      ) : null}
      {client === "ChatGPT" ? (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>Open ChatGPT Settings → Apps → Advanced settings.</li>
            <li>Turn on Developer mode, then choose Create app.</li>
            <li>Paste the URL, choose OAuth, and approve access in Studio.</li>
          </ol>
          <Alert>
            <AlertDescription>
              Developer mode lets ChatGPT use outside tools. Starting chats needs Developer mode and works on the web,
              not the phone app. An admin may need to enable it.
            </AlertDescription>
          </Alert>
        </>
      ) : null}
      {client === "Claude Code" && native ? (
        <p className="text-sm text-muted-foreground">Open this page on your computer to copy Claude Code commands.</p>
      ) : null}
      {client === "Claude Code" && !native ? (
        <>
          <p className="text-sm font-medium">Approve in your browser (recommended)</p>
          <CopyBlock value={commands.claudeCodeBrowser} label="Copy Claude Code command" />
          <p className="text-sm">
            Then run <code>/mcp</code> in Claude Code.
          </p>
          <p className="text-sm font-medium">Use an access key</p>
          <CopyBlock value={commands.claudeCodeKey} label="Copy Claude Code key command" />
          <p className="text-sm text-muted-foreground">Set AWESOMIC_API_KEY to your key in your shell.</p>
          <CopyBlock value={commands.claudeProject} label="Copy Claude Code project configuration" />
          <p className="text-sm text-muted-foreground">
            On a remote machine, in CI, or a container with no browser? Use a personal key.
          </p>
        </>
      ) : null}
      {client === "Cursor" && native ? (
        <p className="text-sm text-muted-foreground">Open this page on your computer to add Studio to Cursor.</p>
      ) : null}
      {client === "Cursor" && !native ? (
        <>
          <Button type="button" onClick={() => openAppDeeplink(buildCursorDeeplink(mcpUrl))}>
            <ClientLogo client="Cursor" className="size-4" />
            Add to Cursor
          </Button>
          <p className="text-sm text-muted-foreground">Cursor may show “Needs login”. Open it and approve in Studio.</p>
          <p className="text-sm font-medium">
            Or add it by hand in <code>.cursor/mcp.json</code>
          </p>
          <CopyBlock value={commands.cursorProject} label="Copy Cursor project configuration" />
        </>
      ) : null}
      {client === "Codex" && native ? (
        <p className="text-sm text-muted-foreground">Open this page on your computer to copy Codex commands.</p>
      ) : null}
      {client === "Codex" && !native ? (
        <>
          <p className="text-sm font-medium">Approve in your browser (recommended)</p>
          <CopyBlock value={commands.codexBrowser} label="Copy Codex command" />
          <p className="text-sm font-medium">Use an access key</p>
          <CopyBlock value={commands.codexKey} label="Copy Codex key command" />
          <p className="text-sm text-muted-foreground">Set AWESOMIC_API_KEY to your key in your shell.</p>
          <p className="text-sm font-medium">TOML fallback</p>
          <CopyBlock value={commands.codexToml} label="Copy Codex configuration" />
          <p className="text-sm text-muted-foreground">
            On a remote machine, in CI, or a container with no browser? Use a personal key.
          </p>
        </>
      ) : null}
      {client === "Any MCP client" ? (
        <div className="space-y-3 text-sm">
          <dl className="grid gap-2 sm:grid-cols-[auto_1fr]">
            <dt className="font-medium">Transport</dt>
            <dd>Streamable HTTP only (no SSE, no stdio)</dd>
            <dt className="font-medium">Header</dt>
            <dd>
              <code>Authorization: Bearer &lt;key&gt;</code>
            </dd>
            <dt className="font-medium">OAuth discovery</dt>
            <dd className="break-all">
              <code>{commands.discoveryUrl}</code>
            </dd>
            <dt className="font-medium">Scopes</dt>
            <dd>
              <code>read</code>, <code>chat</code>
            </dd>
            <dt className="font-medium">Dynamic registration</dt>
            <dd className="break-all">
              <code>{commands.registrationUrl}</code>
            </dd>
          </dl>
          {!native ? (
            <>
              <Button type="button" variant="outline" onClick={() => openAppDeeplink(buildVsCodeDeeplink(mcpUrl))}>
                <ClientLogo client="Any MCP client" className="size-4" />
                Install in VS Code
              </Button>
              <CopyBlock value={commands.vscodeProject} label="Copy VS Code MCP configuration" />
            </>
          ) : null}
          <p className="text-muted-foreground">
            Claude Desktop does not accept remote servers; use Claude Connectors. Stdio-only clients need a bridge.
          </p>
          <p className="text-muted-foreground">
            Remote, CI or no browser? Use a personal key. New keys default to Read only here.
          </p>
        </div>
      ) : null}
      <TryAsking />
      <Troubleshooting client={client} curl={commands.curl} native={native} />
    </div>
  );
}
