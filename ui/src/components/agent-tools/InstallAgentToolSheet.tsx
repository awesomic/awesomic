import {
  BookOpenText,
  CheckCircle2,
  ExternalLink,
  MessageCircle,
  PlugZap,
  ShieldCheck,
  Stethoscope,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { sendMessage } from "@/api/agent-session";
import type { McpServer } from "@/api/mcp";
import {
  bindMcpInstallation,
  getMcpAvailability,
  getMcpServer,
  installMcpServer,
  putMcpInstallationSecret,
  startMcpInstallationOAuth,
  testMcpInstallation,
} from "@/api/mcp";
import { type ConnectScope, ScopeSplitButton } from "@/components/connect/ScopeSplitButton";
import {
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
} from "@/components/ui";
import { useTabOwnedNavigate } from "@/hooks/use-tab-owned-navigate";
import { getAgentProviderForModel } from "@/lib/agent-models";
import { saveAgentToolSecrets } from "@/lib/agent-tool-secret-save";
import {
  type AgentToolScopeType,
  buildAgentToolScopeOptions,
  connectionTestResultText,
  customAppConnectionDescription,
  customAppSecretFields,
  defaultAgentToolScopeType,
  getAgentToolSecretFields,
  isSupportedAgentToolOAuthSlug,
  requiresAgentToolOAuthConnector,
  withInstallationHealth,
} from "@/lib/agent-tool-setup";
import {
  buildAgentToolConnectDraftPath,
  buildAgentToolConnectPrompt,
  buildAgentToolDoctorDraftPath,
  buildAgentToolDoctorPrompt,
  getAgentToolInstallationGuide,
} from "@/lib/agent-tools-routes";
import { figmaConnectedIdentity } from "@/lib/figma-tool-identity";
import { safeHttpsUrl } from "@/lib/safe-external-url";
import { useAuthStore } from "@/stores/auth-store";
import { useActiveTaskStore, useTaskStore } from "@/stores/task-store";
import { useUserPreferencesStore } from "@/stores/user-preferences-store";
import { DocsLink } from "../docs/DocsLink";
import { GithubPersonalSheet } from "./GithubPersonalConnection";
import { ToolPermissionMatrix } from "./ToolPermissionMatrix";

export function InstallAgentToolSheet({
  tool,
  projectId,
  taskId,
  onToolChange,
  trigger,
  open: controlledOpen,
  onOpenChange,
}: {
  tool: McpServer;
  projectId?: string | null;
  taskId?: string | null;
  onToolChange: (tool: McpServer) => void;
  // Omit the trigger when the owner keeps the drawer open through `open`: a
  // trigger that lives inside a filtered list dies with its row.
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const beginTabOwnedNavigation = useTabOwnedNavigate();
  const createTask = useTaskStore((s) => s.createTask);
  const setActiveTaskId = useActiveTaskStore((s) => s.setActiveTaskId);
  const model = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const imageModel = useUserPreferencesStore((s) => s.defaultImageModel);
  const videoModel = useUserPreferencesStore((s) => s.defaultVideoModel);
  const reasoningEffort = useUserPreferencesStore((s) => s.agentReasoningEffort);
  const persistTaskAgentModel = useUserPreferencesStore((s) => s.setTaskAgentModel);
  const isCustomApp = tool.sourceKind === "team_private";
  const secretFields = useMemo(() => {
    const fields = getAgentToolSecretFields(tool.secretSchema);
    return isCustomApp ? customAppSecretFields(fields) : fields;
  }, [isCustomApp, tool.secretSchema]);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const isMcpOAuth = isSupportedAgentToolOAuthSlug(tool.slug);
  const hasUnsupportedOAuthConnection = !isMcpOAuth && requiresAgentToolOAuthConnector(tool.secretSchema);
  const visibleSecretFields = isMcpOAuth || hasUnsupportedOAuthConnection ? [] : secretFields;
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [boundScopeKeys, setBoundScopeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const isPrivateApp = tool.visibility === "private";
  const scopeOptions = useMemo(
    () => buildAgentToolScopeOptions({ projectId, taskId, visibility: tool.visibility }),
    [projectId, taskId, tool.visibility],
  );
  const [scopeType, setScopeType] = useState<AgentToolScopeType>(() => defaultAgentToolScopeType(scopeOptions));
  const isRuntimeApproved = tool.validationStatus === "passed";
  const canInstall = isRuntimeApproved && tool.sourceKind !== "system";
  const hasRequiredSecrets = visibleSecretFields.some((field) => field.required);
  const hasAskFirstActions = tool.toolManifest.some((item) => item.defaultPolicy === "always_ask");
  const installationGuide = hasUnsupportedOAuthConnection ? null : getAgentToolInstallationGuide(tool);
  const docsUrl = safeHttpsUrl(installationGuide?.docsUrl ?? null);
  const selectedScope = scopeOptions.find((option) => option.scopeType === scopeType) ?? scopeOptions[0];
  const needsOAuthConnection = isMcpOAuth && !tool.connected;
  const returnTo = `${location.pathname}${location.search}`;
  const connectedIdentity = tool.slug === "figma" ? figmaConnectedIdentity(tool.installationSettings) : null;

  useEffect(() => {
    if (!scopeOptions.some((option) => option.scopeType === scopeType)) {
      setScopeType(defaultAgentToolScopeType(scopeOptions));
    }
  }, [scopeOptions, scopeType]);

  const refreshBindings = useCallback(async () => {
    if (!tool.installationId) {
      setBoundScopeKeys(new Set());
      return;
    }
    try {
      const result = await getMcpAvailability({ projectId: projectId ?? null, taskId: taskId ?? null });
      setBoundScopeKeys(
        new Set(
          result.bindings
            .filter((binding) => binding.installationId === tool.installationId)
            .map((binding) => scopeKey(binding.scopeType, binding.scopeId)),
        ),
      );
    } catch {
      setBoundScopeKeys(new Set());
    }
  }, [projectId, taskId, tool.installationId]);

  useEffect(() => {
    if (open && tool.connected) void refreshBindings();
  }, [open, tool.connected, refreshBindings]);

  const install = async () => {
    if (!canInstall) return;
    setBusy(true);
    try {
      const result = await installMcpServer(tool.slug);
      onToolChange(result.server);
      toast.success(`${tool.displayName} added to Apps`);
    } catch (err) {
      toast.error(`Could not add app: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  };

  const connectOAuth = async () => {
    if (!canInstall) return;
    setBusy(true);
    try {
      let installationId = tool.installationId;
      if (!installationId) {
        const result = await installMcpServer(tool.slug);
        onToolChange(result.server);
        installationId = result.installation.id;
      }
      startMcpInstallationOAuth(installationId, returnTo);
    } catch (err) {
      setBusy(false);
      toast.error(`Could not connect ${tool.displayName}: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  };

  const testConnection = async () => {
    const installationId = tool.installationId;
    if (!installationId || !canInstall) return;
    setBusy(true);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await testMcpInstallation(installationId);
      onToolChange(withInstallationHealth(tool, result.installation));
      // Inline, beside the button: a toast behind the open drawer is easy to miss.
      setTestResult({ ok: result.ok, text: connectionTestResultText(result) });
    } catch (err) {
      setTestResult({
        ok: false,
        text: `Could not test connection: ${err instanceof Error ? err.message : "unknown error"}`,
      });
    } finally {
      setTesting(false);
      setBusy(false);
    }
  };

  const saveSecrets = async () => {
    const installationId = tool.installationId;
    if (!installationId || !canInstall) return;
    const entries = visibleSecretFields
      .map((field) => ({ field, value: secretValues[field.key]?.trim() ?? "" }))
      .filter((entry) => entry.value.length > 0);
    const missingRequired = visibleSecretFields.some((field) => field.required && !secretValues[field.key]?.trim());
    if (entries.length === 0 || (missingRequired && !tool.connected)) {
      toast.error("Add the required connection details first");
      return;
    }

    setBusy(true);
    try {
      const result = await saveAgentToolSecrets({
        installationId,
        serverSlug: tool.slug,
        entries: entries.map((entry) => ({
          key: entry.field.key,
          label: entry.field.label,
          value: entry.value,
        })),
        putSecret: putMcpInstallationSecret,
        getServer: async (serverSlug) => {
          const refreshed = await getMcpServer(serverSlug);
          return refreshed.server;
        },
        enable:
          selectedScope && !selectedScopeBound
            ? async () => {
                const bound = await bindMcpInstallation(installationId, {
                  scopeType: selectedScope.scopeType,
                  scopeId: selectedScope.scopeId,
                });
                return bound.server;
              }
            : null,
      });

      if (result.server) {
        onToolChange(result.server);
      }

      if (result.savedKeys.length > 0) {
        setSecretValues((current) => {
          const next = { ...current };
          for (const key of result.savedKeys) {
            delete next[key];
          }
          return next;
        });
      }

      if (result.failed.length > 0) {
        const failedLabels = result.failed.map((failure) => failure.label).join(", ");
        const message = result.failed[0]?.message ?? "unknown error";
        toast.error(
          result.savedKeys.length > 0
            ? `Saved some details, but could not save ${failedLabels}: ${message}`
            : `Could not save ${failedLabels}: ${message}`,
        );
        return;
      }

      if (result.enableError) {
        toast.error(`Connection saved, but could not enable it: ${result.enableError}`);
        return;
      }
      if (result.enabled && selectedScope) {
        await refreshBindings();
        toast.success(`Connected and enabled for ${selectedScope.label.toLowerCase()}`);
        return;
      }
      toast.success("Connection details saved");
    } catch (err) {
      toast.error(`Could not save connection: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  };

  const addForScope = async (scope: ConnectScope) => {
    const installationId = tool.installationId;
    if (!installationId) return;
    const scopeId =
      (scope.type === "project" ? scope.id || projectId : scope.type === "team" ? null : user?.id) ?? null;
    if ((scope.type === "project" || scope.type === "user") && !scopeId) return;
    setBusy(true);
    try {
      const result = await bindMcpInstallation(installationId, { scopeType: scope.type, scopeId });
      onToolChange(result.server);
      await refreshBindings();
      toast.success(`${tool.displayName} added for ${scope.type === "user" ? "just you" : scope.type}`);
    } catch (err) {
      toast.error(`Could not add app: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  };

  const startToolChat = async (prompt: string, fallbackPath: string, errorPrefix: string) => {
    if (!canInstall) return;
    if (!projectId) {
      navigate(fallbackPath);
      return;
    }

    // Captured before the first await so the chat lands in the tab it started in.
    const navigateOwned = beginTabOwnedNavigation();
    setBusy(true);
    try {
      const task = await createTask({ brief: prompt, projectId });
      setActiveTaskId(task.id);
      persistTaskAgentModel(task.id, model);
      await sendMessage({
        taskId: task.id,
        content: prompt,
        provider: getAgentProviderForModel(model),
        model,
        imageModel,
        videoModel,
        reasoningEffort,
      });
      setOpen(false);
      navigateOwned(`/tasks/${encodeURIComponent(task.id)}`);
    } catch (err) {
      toast.error(`${errorPrefix}: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  };

  const connectInChat = async () => {
    await startToolChat(
      buildAgentToolConnectPrompt(tool),
      buildAgentToolConnectDraftPath(tool),
      "Could not start setup chat",
    );
  };

  const runToolDoctor = async () => {
    await startToolChat(
      buildAgentToolDoctorPrompt(tool),
      buildAgentToolDoctorDraftPath(tool),
      "Could not start App Doctor",
    );
  };

  const selectedScopeBound = Boolean(
    selectedScope && boundScopeKeys.has(scopeKey(selectedScope.scopeType, selectedScope.scopeId)),
  );
  const canEnable = tool.connected && canInstall;
  const canConnectInChat =
    tool.installed && !tool.connected && canInstall && !needsOAuthConnection && !hasUnsupportedOAuthConnection;
  const canRunToolDoctor = tool.connected && canInstall;

  // GitHub is personal only: each person's own token, used in the chats they
  // start. There is no team token, scope or tool matrix to set for it.
  if (tool.slug === "github") {
    return <GithubPersonalSheet tool={tool} open={open} onOpenChange={setOpen} trigger={trigger} />;
  }

  return (
    <Drawer direction="right" open={open} onOpenChange={setOpen}>
      {trigger ? <DrawerTrigger asChild>{trigger}</DrawerTrigger> : null}
      <DrawerContent className="data-[vaul-drawer-direction=right]:sm:max-w-xl">
        <DrawerHeader>
          <DrawerTitle className="text-base! font-semibold! leading-7!">{tool.displayName}</DrawerTitle>
          <DrawerDescription className="text-xs!">{tool.description}</DrawerDescription>
          <DocsLink topic="apps-and-tools" className="mt-1">
            Learn about apps and permissions
          </DocsLink>
        </DrawerHeader>

        <div className="flex-1 space-y-12 overflow-y-auto px-4 pt-6 pb-4">
          {installationGuide || canConnectInChat ? (
            <Step icon={<BookOpenText className="size-3.5" />} title="Installation" active={!tool.connected}>
              <p className="text-xs text-muted-foreground">
                {installationGuide?.summary ?? "Start a guided setup chat to connect this app to the project."}
              </p>
              {installationGuide?.prerequisites.length ? (
                <div className="mt-3">
                  <div className="text-xs font-medium text-foreground">You need</div>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                    {installationGuide.prerequisites.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {installationGuide ? (
                <ol className="mt-3 list-decimal space-y-2 pl-5 text-xs text-muted-foreground">
                  {installationGuide.steps.map((step) => (
                    <li key={`${step.title}:${step.body}`}>
                      <span className="font-medium text-foreground">{step.title}</span>
                      <span className="block">{step.body}</span>
                    </li>
                  ))}
                </ol>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {docsUrl ? (
                  <Button asChild size="sm" variant="outline">
                    <a href={docsUrl} target="_blank" rel="noreferrer">
                      Open instructions
                      <ExternalLink className="ml-1.5 size-3.5" />
                    </a>
                  </Button>
                ) : null}
                {canConnectInChat ? (
                  <Button size="sm" disabled={busy} onClick={connectInChat}>
                    <MessageCircle className="mr-1.5 size-3.5" />
                    Connect {tool.displayName}
                  </Button>
                ) : null}
              </div>
            </Step>
          ) : null}

          <Step
            icon={<PlugZap className="size-3.5" />}
            title="Connection"
            active={!tool.installed || needsOAuthConnection || hasUnsupportedOAuthConnection}
          >
            {tool.sourceKind === "system" ? (
              <p className="text-xs text-muted-foreground">
                This built-in app is managed by Awesomic and attached automatically when a task needs it.
              </p>
            ) : !isRuntimeApproved ? (
              <p className="text-xs text-muted-foreground">
                This app is still under runtime review and cannot be installed yet.
              </p>
            ) : hasUnsupportedOAuthConnection ? (
              <p className="text-xs text-muted-foreground">
                This app requires an OAuth connector that is not available in Awesomic yet. It cannot be tested or
                enabled until Awesomic has a supported OAuth connector or gateway for this provider.
              </p>
            ) : isCustomApp ? (
              <p className="text-xs text-muted-foreground">
                {customAppConnectionDescription(tool.endpointUrl, secretFields.length > 0)}
              </p>
            ) : isMcpOAuth ? (
              <p className="text-xs text-muted-foreground">
                {tool.slug === "figma"
                  ? "Connect Figma with OAuth. The encrypted token is shared through this Tool for the scopes you enable."
                  : `Connect ${tool.displayName} with OAuth. The user token is encrypted and only attached to approved MCP tools while an agent turn is running.`}
              </p>
            ) : !hasRequiredSecrets ? (
              <p className="text-xs text-muted-foreground">
                This app connects through its official MCP endpoint. Add it, then choose where agents can use it.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Secrets are encrypted and never shown to the agent. Awesomic passes them only to this app while an agent
                turn is running.
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {hasUnsupportedOAuthConnection ? (
                <Button size="sm" variant="outline" disabled>
                  OAuth connector required
                </Button>
              ) : needsOAuthConnection ? (
                <Button size="sm" disabled={busy || !canInstall} onClick={connectOAuth}>
                  Connect {tool.displayName}
                </Button>
              ) : !tool.installed ? (
                <Button size="sm" disabled={busy || !canInstall} onClick={install}>
                  {isRuntimeApproved ? "Add app" : "Reviewing"}
                </Button>
              ) : (
                <>
                  {visibleSecretFields.length > 0 && (
                    <div className="w-full space-y-3">
                      {visibleSecretFields.map((field) => (
                        <label key={field.key} className="block space-y-1">
                          <span className="text-xs font-medium text-foreground">
                            {field.label}
                            {field.required ? " *" : ""}
                          </span>
                          <Input
                            type="password"
                            // Chrome ignores autoComplete="off" on password inputs and then
                            // pairs this field with the nearest text input as a login form.
                            autoComplete="new-password"
                            value={secretValues[field.key] ?? ""}
                            onChange={(event) =>
                              setSecretValues((current) => ({ ...current, [field.key]: event.target.value }))
                            }
                            placeholder={tool.connected ? "Paste a new value to rotate" : "Paste token"}
                          />
                          {field.description && (
                            <span className="block text-xs leading-5 text-muted-foreground">{field.description}</span>
                          )}
                        </label>
                      ))}
                      <Button size="sm" disabled={busy || !canInstall} onClick={saveSecrets}>
                        Save connection
                      </Button>
                    </div>
                  )}
                  <Button size="sm" variant="outline" disabled={busy || !canInstall} onClick={testConnection}>
                    {testing ? "Testing…" : "Test connection"}
                  </Button>
                  {testResult ? (
                    <p
                      role="status"
                      className={`w-full text-xs ${testResult.ok ? "text-muted-foreground" : "text-destructive"}`}
                    >
                      {testResult.text}
                    </p>
                  ) : null}
                  {connectedIdentity ? (
                    <span className="inline-flex items-center text-xs text-muted-foreground">
                      Connected as {connectedIdentity}
                    </span>
                  ) : null}
                  {canRunToolDoctor ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={runToolDoctor}>
                      <Stethoscope className="mr-1.5 size-3.5" />
                      App Doctor
                    </Button>
                  ) : null}
                </>
              )}
            </div>
          </Step>

          <Step icon={<ShieldCheck className="size-3.5" />} title="Permissions" active={tool.installed}>
            <ToolPermissionMatrix tools={tool.toolManifest} />
          </Step>

          <Step icon={<CheckCircle2 className="size-3.5" />} title="Availability" active={canEnable}>
            <p className="text-xs text-muted-foreground">
              {hasAskFirstActions
                ? "Allowed tools run automatically. Ask-first actions still require approval."
                : "Allowed tools run automatically in the selected scope."}
            </p>
            <div className="mt-3">
              <ScopeSplitButton
                busy={busy || !canEnable}
                allowTeam={!isPrivateApp && (user?.teamRole === "owner" || user?.teamRole === "admin")}
                {...(isPrivateApp ? { teamReason: "Personal apps can only be added for you" } : {})}
                allowProject={!isPrivateApp && Boolean(projectId)}
                projectReason={
                  isPrivateApp ? "Personal apps can only be added for you" : "Open this app from a project"
                }
                onAdd={() => void addForScope({ type: "user" })}
                onScope={(scope) => void addForScope(scope)}
              />
            </div>
          </Step>
        </div>

        <DrawerFooter>
          <DrawerClose asChild>
            <Button variant="outline" className="w-full">
              Close
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

function scopeKey(scopeType: string, scopeId: string | null): string {
  return `${scopeType}:${scopeId ?? ""}`;
}

function Step({
  icon,
  title,
  active,
  children,
}: {
  icon: ReactNode;
  title: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="mb-2 flex items-center gap-1.5">
        <span className={active ? "text-foreground" : "text-muted-foreground"}>{icon}</span>
        <h3 className="text-xs font-medium text-foreground">{title}</h3>
      </div>
      {children}
    </section>
  );
}
