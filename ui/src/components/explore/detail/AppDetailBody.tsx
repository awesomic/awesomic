import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import type { AppEntry } from "@/api/apps";
import { type ExploreAppDetail, fetchExploreAppDetail } from "@/api/explore-detail";
import { AppLogo } from "@/components/apps/AppLogo";
import { AppTrustBadge } from "@/components/apps/AppTrustBadge";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { type AppConnectionState, appConnectionRemoveDescription } from "@/lib/apps-connect";
import { type ComposerExploreAttachment, useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { ExploreDetailLayout } from "./ExploreDetailLayout";
import { TrustColumn } from "./TrustColumn";
import { TryAskingList } from "./TryAskingList";

export type ExploreAppSummary = Pick<
  AppEntry,
  | "toolkit"
  | "name"
  | "description"
  | "logoUrl"
  | "categories"
  | "trust"
  | "connectKind"
  | "connectsVia"
  | "signInLabel"
> & {
  connected: boolean;
  connectionLabel?: string | null;
  addedFor?: string | null;
  /** Paused or signed-out connections offer Resume / Reconnect instead of Add. */
  state?: AppConnectionState | null;
  /** "Try asking" requests; none renders no list. */
  useCases?: readonly string[];
};

const PRIMARY_LABEL: Record<AppConnectionState, string> = {
  connected: "Use in message",
  paused: "Resume",
  reconnect: "Reconnect",
};

function DetailRows({ rows, empty }: { rows: ExploreAppDetail["actions"]; empty: string }) {
  if (rows.length === 0) return <p className="py-8 text-center text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="divide-y divide-border rounded-lg border border-border">
      {rows.map((row) => (
        <div key={row.name} className="grid gap-1 p-4">
          <p className="text-sm font-medium text-foreground">{row.name}</p>
          {row.description ? <p className="text-sm text-muted-foreground">{row.description}</p> : null}
        </div>
      ))}
    </div>
  );
}

interface AppDetailBodyProps {
  app: ExploreAppSummary;
  onConnect?: () => void;
  /** Turns a paused connection back on. */
  onResume?: () => void;
  /** The connection's own controls (an app Awesomic connects itself), in place of Manage. */
  manage?: ReactNode;
  /** Signs the person out of this app, whatever its state, so they can connect it again. */
  onRemove?: () => void;
  /** What Use in message and Try asking queue; a Composio app's chip when absent. */
  attachment?: ComposerExploreAttachment;
  busy?: boolean;
}

export function AppDetailBody({
  app,
  onConnect,
  onResume,
  manage,
  onRemove,
  attachment: given,
  busy = false,
}: AppDetailBodyProps) {
  const [detail, setDetail] = useState<ExploreAppDetail | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  // Composio's action list is not what the agent does with an app Awesomic connects itself.
  const listsActions = app.connectsVia === "partner";
  useEffect(() => {
    let active = true;
    setDetail(null);
    setFailed(false);
    if (!listsActions) return;
    fetchExploreAppDetail(app.toolkit)
      .then((value) => active && setDetail(value))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [app.toolkit, listsActions]);
  const state = app.state ?? (app.connected ? "connected" : null);
  const attachment: ComposerExploreAttachment = given ?? {
    kind: "app",
    ref: app.toolkit,
    title: app.name,
    preview: { kind: "logo", url: app.logoUrl, poster: null },
    meta: {
      description: app.description,
      href: `/explore/apps/${app.toolkit}`,
      connected: app.connected,
      appKind: "composio",
    },
  };
  const useApp = () => {
    const result = useComposerAttachmentStore.getState().queue(attachment);
    toast(result === "duplicate" ? "Already in your message" : `Added ${app.name} to your message`);
  };
  return (
    <ExploreDetailLayout
      title={
        <div className="flex items-start gap-3">
          <AppLogo name={app.name} logoUrl={app.logoUrl} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-heading text-2xl font-semibold text-foreground">{app.name}</h1>
              <AppTrustBadge trust={app.trust} />
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {app.categories.map((category) => (
                <Badge key={category} variant="outline">
                  {category}
                </Badge>
              ))}
            </div>
          </div>
        </div>
      }
      description={app.description}
      body={
        <div className="grid gap-6">
          {app.useCases?.length ? <TryAskingList useCases={app.useCases} attachment={attachment} /> : null}
          {listsActions ? (
            <Tabs defaultValue="actions">
              <TabsList className="w-full" aria-label="App details" data-trend-categories>
                <TabsTrigger value="actions" className="flex-1">
                  Actions{detail ? ` ${detail.actions.length}` : null}
                </TabsTrigger>
                <TabsTrigger value="triggers" className="flex-1">
                  Triggers{detail ? ` ${detail.triggers.length}` : null}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="actions" className="mt-4">
                {!detail && !failed ? (
                  <div className="space-y-2">
                    <Skeleton className="h-16" />
                    <Skeleton className="h-16" />
                  </div>
                ) : null}
                {detail ? <DetailRows rows={detail.actions} empty="No actions listed for this app." /> : null}
                {failed ? (
                  <Alert variant="destructive">
                    <AlertDescription>Couldn't load this app's actions. Try again later.</AlertDescription>
                  </Alert>
                ) : null}
              </TabsContent>
              <TabsContent value="triggers" className="mt-4">
                {!detail && !failed ? <Skeleton className="h-16" /> : null}
                {detail ? <DetailRows rows={detail.triggers} empty="This app has no triggers." /> : null}
                {failed ? (
                  <Alert variant="destructive">
                    <AlertDescription>Couldn't load this app's triggers. Try again later.</AlertDescription>
                  </Alert>
                ) : null}
              </TabsContent>
            </Tabs>
          ) : null}
        </div>
      }
      actions={
        <Card className="grid gap-2 p-4">
          {state === "paused" ? (
            <p className="text-sm text-muted-foreground">Paused — agents can't use {app.name} until you resume it.</p>
          ) : state === "reconnect" ? (
            <p className="text-sm text-muted-foreground">Your {app.name} sign-in expired. Reconnect to use it again.</p>
          ) : null}
          <Button
            size="lg"
            disabled={busy}
            onClick={app.connected ? useApp : state === "paused" ? onResume : onConnect}
          >
            {state ? PRIMARY_LABEL[state] : "Add"}
          </Button>
          {manage ??
            (app.connected && onConnect ? (
              <Button variant="outline" onClick={onConnect}>
                Manage
              </Button>
            ) : null)}
          {onRemove ? (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => setRemoveOpen(true)}>
                Remove
              </Button>
              <ConfirmDialog
                open={removeOpen}
                onOpenChange={setRemoveOpen}
                title={`Remove ${app.name}?`}
                description={appConnectionRemoveDescription(app.name)}
                confirmLabel="Remove"
                destructive
                onConfirm={onRemove}
              />
            </>
          ) : null}
        </Card>
      }
      trust={
        <TrustColumn
          facts={[
            {
              label: "Sign-in",
              value:
                app.signInLabel ??
                (app.connectKind === "api_key"
                  ? "API key"
                  : app.connectKind === "none"
                    ? "No sign-in"
                    : `Sign in with ${app.name}`),
            },
            { label: "Connection", value: app.connected ? (app.connectionLabel ?? "Connected") : "Not connected" },
            { label: "Added for", value: app.addedFor ?? "Not added" },
          ]}
        />
      }
    />
  );
}
