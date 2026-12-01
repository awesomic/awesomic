import { ChevronDown, ChevronUp } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { CreateMcpServerInput, McpCustomScope, McpServer, UpdateMcpServerInput } from "@/api/mcp";
import { createMcpServer, updateMcpServer } from "@/api/mcp";
import { ConnectStatusAlert, useCustomMcpSignIn } from "@/components/connect/use-app-connect";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  Input,
  RadioGroup,
  RadioGroupItem,
} from "@/components/ui";
import { APPS_RETURN_PATH } from "@/lib/apps-connect";
import type { CustomAppLink } from "@/lib/custom-app-link";
import {
  type CustomAppUser,
  customAppAddedToast,
  customAppNeedsSignIn,
  customAppToolCountLabel,
} from "@/lib/explore-team-apps";
import { exploreAppDetailHref } from "@/lib/explore-url-state";

interface AddCustomAppSheetProps {
  trigger: ReactNode;
  tool?: McpServer;
  /** Present when the sheet is opened from a project-scoped Apps route; enables the project option. */
  projectId?: string | null;
  /** Team owners/admins and platform admins may publish an app to the whole team. */
  canUseTeamScope?: boolean;
  onSaved: (tool: McpServer) => void;
  /**
   * A `/apps?add_url=…` link's fields: the sheet opens itself in create mode with them seeded and
   * editable, names the host in a notice, and never submits on its own. Ignored while editing.
   */
  prefill?: CustomAppLink | null;
  /**
   * The link has done its job — its app was added or the sheet was closed — so the caller drops the
   * link's params from the URL and Back never reopens a sheet for an app that already exists.
   */
  onPrefillConsumed?: () => void;
}

/** Who the key acts for follows the selected scope, so the warning names that audience. */
const API_KEY_SCOPE_HELP: Record<McpCustomScope, string> = {
  user: "Only your chats use this key. Use a limited key.",
  project: "Everyone in this project can use this app, and could see this key. Use a limited key.",
  team: "Everyone on your team can use this app, and could see this key. Use a limited key.",
};

/** Any signed-in member may add a custom app; the scope picker decides who else sees it. */
export function canAddCustomApps(user: CustomAppUser): boolean {
  return Boolean(user);
}

/** Team owners/admins and platform admins may publish a custom app to the whole team. */
export function canUseTeamCustomAppScope(user: CustomAppUser): boolean {
  return user?.teamRole === "owner" || user?.teamRole === "admin" || user?.role === "admin";
}

/**
 * Edit/refresh/remove affordances. The server is the authority (creator, project editor for a
 * project-scoped app, or team admin); the UI shows what it can prove, and project-editor rights
 * are not part of the authenticated user payload, so those users reach the app from the server.
 */
export function canManageCustomApp(
  tool: { sourceKind: string; createdBy: string | null },
  user: CustomAppUser,
): boolean {
  if (tool.sourceKind !== "team_private") return false;
  return (Boolean(user?.id) && tool.createdBy === user?.id) || canUseTeamCustomAppScope(user);
}

function parseAddress(value: string): { host: string; href: string } | null {
  try {
    const url = new URL(value);
    return url.hostname ? { host: url.hostname, href: url.href } : null;
  } catch {
    return null;
  }
}

function isValidServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

export function AddCustomAppSheet({
  trigger,
  tool,
  projectId,
  canUseTeamScope = false,
  onSaved,
  prefill = null,
  onPrefillConsumed,
}: AddCustomAppSheetProps) {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const editing = tool?.sourceKind === "team_private";
  const link = editing ? null : prefill;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(tool?.displayName ?? link?.name ?? "");
  const [serverUrl, setServerUrl] = useState(tool?.endpointUrl ?? link?.serverUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [authHeaderName, setAuthHeaderName] = useState("Authorization");
  const [scopeType, setScopeType] = useState<McpCustomScope>("user");
  const [advanced, setAdvanced] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedTool, setConnectedTool] = useState<McpServer | null>(null);
  const [listedToolCount, setListedToolCount] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** Where a linked add's sign-in returns; held past the link itself, which is consumed on Connect. */
  const linkReturnToRef = useRef<string | null>(null);
  const signIn = useCustomMcpSignIn();
  const needsSignIn = connectedTool ? customAppNeedsSignIn(connectedTool) : false;

  /** The person's own sign-in to the app they just added; the chain returns to Apps, or to the chat a link came from. */
  const startSignIn = async () => {
    if (!connectedTool) return;
    setError(null);
    try {
      await signIn.signIn(connectedTool, linkReturnToRef.current ?? APPS_RETURN_PATH);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not start signing in to ${connectedTool.displayName}`);
    }
  };

  // Seeded when the sheet opens only: `onSaved` swaps the `tool` prop mid-edit,
  // and re-running this would clear the "we found N tools" result screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally open-triggered
  useEffect(() => {
    if (!open) return;
    linkReturnToRef.current = link?.returnTo ?? null;
    setName(tool?.displayName ?? link?.name ?? "");
    setServerUrl(tool?.endpointUrl ?? link?.serverUrl ?? "");
    setApiKey("");
    setAuthHeaderName("Authorization");
    setScopeType("user");
    setAdvanced(false);
    setConnecting(false);
    setError(null);
    setConnectedTool(null);
    setListedToolCount(null);
  }, [open]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // A link opens the sheet by itself; the person still has to click Connect.
  useEffect(() => {
    if (link) setOpen(true);
  }, [link]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      abortRef.current?.abort();
      abortRef.current = null;
      // Connect already saved the app, so any way of closing the found-tools step confirms it.
      if (connectedTool && !editing) toast.success(customAppAddedToast(connectedTool));
      if (link) onPrefillConsumed?.();
    }
    setOpen(nextOpen);
  };

  const canConnect = name.trim().length > 0 && isValidServerUrl(serverUrl.trim()) && !connecting;
  /**
   * The notice names the address Connect would add now, so an edit away from the link's host shows.
   * The full line is the parser's own spelling, which percent-encodes bidi and invisible characters
   * a crafted link could use to make the address read as another one.
   */
  const noticeAddress = link ? (parseAddress(serverUrl.trim()) ?? { host: link.host, href: serverUrl.trim() }) : null;

  const scopeOptions: Array<{ value: McpCustomScope; label: string; hint: string; disabled: boolean }> = [
    { value: "user", label: "Just me", hint: "Only your chats can use it.", disabled: false },
    ...(projectId
      ? [
          {
            value: "project" as const,
            label: "This project",
            hint: "Every chat in this project, yours and your teammates'.",
            disabled: false,
          },
        ]
      : []),
    {
      value: "team",
      label: "Team",
      hint: canUseTeamScope ? "Every project and chat on your team." : "Team admins only",
      disabled: !canUseTeamScope,
    },
  ];

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!canConnect) return;

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setConnecting(true);
    setError(null);

    const input: UpdateMcpServerInput = {
      displayName: name.trim(),
      endpointUrl: serverUrl.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(authHeaderName.trim() && authHeaderName.trim() !== "Authorization"
        ? { authHeaderName: authHeaderName.trim() }
        : {}),
    };

    const createInput: CreateMcpServerInput = {
      ...input,
      displayName: name.trim(),
      endpointUrl: serverUrl.trim(),
      scopeType,
      ...(scopeType === "project" && projectId ? { scopeId: projectId } : {}),
    };

    try {
      const result = editing
        ? await updateMcpServer(tool.id, input, controller.signal)
        : await createMcpServer(createInput, controller.signal);
      if (controller.signal.aborted) return;
      setConnectedTool(result.server);
      setListedToolCount(result.listedToolCount);
      onSaved(result.server);
      if (link) onPrefillConsumed?.();
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Could not connect this server");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) setConnecting(false);
    }
  };

  return (
    <>
      <Drawer direction="right" open={open} onOpenChange={handleOpenChange}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent className="data-[vaul-drawer-direction=right]:sm:max-w-xl">
          <DrawerHeader>
            <DrawerTitle className="text-base! font-semibold! leading-7!">
              {editing ? `Edit ${tool.displayName}` : "Add your own app"}
            </DrawerTitle>
            <DrawerDescription className="text-xs!">
              Connect an MCP server so the agent can use its tools in your chats.
            </DrawerDescription>
          </DrawerHeader>

          <form className="flex min-h-0 flex-1 flex-col" onSubmit={connect}>
            <div className="flex-1 space-y-5 overflow-y-auto px-4 pt-6 pb-4">
              {connectedTool && needsSignIn && connectedTool.userOauth ? (
                <div className="space-y-5">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">
                      <strong>{connectedTool.displayName}</strong> needs you to sign in.
                    </h3>
                    {/* Both hosts, always: the person sees where the account lives before they go there. */}
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      Sign in to <strong className="text-foreground">{connectedTool.userOauth.resourceHost}</strong>{" "}
                      with your account at{" "}
                      <strong className="text-foreground">{connectedTool.userOauth.issuerHost}</strong>.
                    </p>
                  </div>
                  <p className="rounded-md bg-muted px-3 py-2.5 text-xs leading-5 text-muted-foreground">
                    The app's tools show up once you have signed in. Only sign in to servers you trust.
                  </p>
                  {error && (
                    <p
                      role="alert"
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                    >
                      {error}
                    </p>
                  )}
                  {editing ? null : (
                    <Button asChild variant="link" className="h-auto px-0 text-xs">
                      <Link
                        to={exploreAppDetailHref(connectedTool.slug, searchParams)}
                        state={{ backgroundLocation: location }}
                        onClick={() => handleOpenChange(false)}
                      >
                        See it in Apps
                      </Link>
                    </Button>
                  )}
                </div>
              ) : connectedTool ? (
                <div className="space-y-5">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{connectedTool.displayName} is connected</h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {customAppToolCountLabel(connectedTool.toolManifest.length, listedToolCount)}
                    </p>
                    <ul className="mt-3 divide-y divide-border overflow-hidden rounded-md border border-border">
                      {connectedTool.toolManifest.map((item) => (
                        <li key={item.name} className="px-3 py-2 text-sm text-foreground">
                          {item.label}
                          {item.description && (
                            <span className="block line-clamp-1 text-xs text-muted-foreground">{item.description}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <p className="rounded-md bg-muted px-3 py-2.5 text-xs leading-5 text-muted-foreground">
                    The agent can call these tools on its own. Only add servers you trust.
                  </p>
                  {editing ? null : (
                    // Editing happens from the app's own detail, so only a newly added app needs the pointer.
                    <Button asChild variant="link" className="h-auto px-0 text-xs">
                      <Link
                        to={exploreAppDetailHref(connectedTool.slug, searchParams)}
                        state={{ backgroundLocation: location }}
                        onClick={() => handleOpenChange(false)}
                      >
                        See it in Apps
                      </Link>
                    </Button>
                  )}
                </div>
              ) : (
                <>
                  {link ? (
                    // Neutral on purpose: any page can craft this link, so Studio names the host
                    // and shows the whole address instead of vouching for either.
                    <Alert>
                      <AlertTitle>
                        This form was filled in from a link — check the address:{" "}
                        <strong className="font-semibold">{noticeAddress?.host}</strong>
                      </AlertTitle>
                      <AlertDescription className="break-all">{noticeAddress?.href}</AlertDescription>
                    </Alert>
                  ) : null}
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">Name</span>
                    <Input
                      value={name}
                      onInput={(event) => setName(event.currentTarget.value)}
                      disabled={connecting}
                      autoComplete="off"
                      placeholder="Team Notes"
                    />
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">Server URL</span>
                    <Input
                      type="url"
                      value={serverUrl}
                      onInput={(event) => setServerUrl(event.currentTarget.value)}
                      disabled={connecting}
                      autoComplete="url"
                      placeholder="https://example.com/mcp"
                    />
                    <span className="block text-xs text-muted-foreground">
                      Use the server's Streamable HTTP address (HTTPS).
                    </span>
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">API key (optional)</span>
                    <Input
                      type="password"
                      value={apiKey}
                      onInput={(event) => setApiKey(event.currentTarget.value)}
                      disabled={connecting}
                      autoComplete="new-password"
                      placeholder={editing ? "••••" : "Paste key"}
                    />
                    <span className="block text-xs leading-5 text-muted-foreground">
                      {API_KEY_SCOPE_HELP[scopeType]}
                    </span>
                    {editing && (
                      <span className="block text-xs text-muted-foreground">Leave blank to keep the current key.</span>
                    )}
                  </label>

                  {!editing && (
                    <fieldset className="block space-y-1.5">
                      <legend className="text-xs font-medium text-foreground">Who can use this app</legend>
                      <RadioGroup
                        value={scopeType}
                        onValueChange={(next) => setScopeType(next as McpCustomScope)}
                        className="mt-1.5 gap-2"
                        aria-label="Who can use this app"
                      >
                        {scopeOptions.map((option) => (
                          <label
                            key={option.value}
                            htmlFor={`custom-app-scope-${option.value}`}
                            className="flex items-start gap-2.5 rounded-md border border-border px-3 py-2"
                          >
                            <RadioGroupItem
                              id={`custom-app-scope-${option.value}`}
                              value={option.value}
                              disabled={connecting || option.disabled}
                              className="mt-0.5"
                            />
                            <span className="min-w-0">
                              <span className="block text-xs font-medium text-foreground">{option.label}</span>
                              <span className="block text-xs text-muted-foreground">{option.hint}</span>
                            </span>
                          </label>
                        ))}
                      </RadioGroup>
                    </fieldset>
                  )}

                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="-ml-2 text-muted-foreground"
                    onClick={() => setAdvanced((current) => !current)}
                    disabled={connecting}
                    aria-expanded={advanced}
                  >
                    Advanced
                    {advanced ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                  </Button>
                  {advanced && (
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground">Authentication header</span>
                      <Input
                        value={authHeaderName}
                        onInput={(event) => setAuthHeaderName(event.currentTarget.value)}
                        disabled={connecting}
                        autoComplete="off"
                      />
                    </label>
                  )}

                  {error && (
                    <p
                      role="alert"
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                    >
                      {error}
                    </p>
                  )}
                </>
              )}
            </div>

            <DrawerFooter>
              {connectedTool && needsSignIn ? (
                <>
                  <Button type="button" disabled={signIn.busy} onClick={() => void startSignIn()}>
                    {signIn.busy ? "Connecting…" : "Sign in"}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                    Done
                  </Button>
                </>
              ) : connectedTool ? (
                <Button type="button" onClick={() => handleOpenChange(false)}>
                  Done
                </Button>
              ) : (
                <>
                  <Button type="submit" disabled={!canConnect}>
                    {connecting ? "Connecting…" : editing ? "Save changes" : "Connect"}
                  </Button>
                  <DrawerClose asChild>
                    <Button type="button" variant="outline">
                      Cancel
                    </Button>
                  </DrawerClose>
                </>
              )}
            </DrawerFooter>
          </form>
          {/* While the sheet is open it is modal (overlay on top, the rest aria-hidden), so the
              hand-off status — copy and confirm code — has to live inside it to be seen. */}
          <ConnectStatusAlert status={signIn.status} onDismiss={() => signIn.setStatus(null)} />
        </DrawerContent>
      </Drawer>
      {/* Once the sheet is closed the same status moves to page level: a system-browser chain's
          code must outlive the sheet, which in Agent settings is the only place the chain starts from. */}
      {open ? null : <ConnectStatusAlert status={signIn.status} onDismiss={() => signIn.setStatus(null)} />}
    </>
  );
}
