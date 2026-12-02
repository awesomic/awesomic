import { type ReactNode, useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import {
  type AwesomicPreflight,
  disconnectAwesomic,
  type EnabledAwesomicConnection,
  getStudioVersion,
  startAwesomicConnect,
} from "@/api/awesomic";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { Alert, AlertDescription, Badge, Button, Card, CardContent } from "@/components/ui";
import { AWESOMIC_SETTINGS_PATH } from "@/lib/awesomic-paths";
import { displayEmail, personLabel } from "@/lib/display-email";
import { SETTINGS_INDEX_PATH } from "@/lib/settings-nav";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";
import { AWESOMIC_PREFLIGHT_COPY, AWESOMIC_TRY_AGAIN_COPY } from "./ConnectAwesomicPage";

function formatWhen(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "Never";
}

/** Who connected: their name, with the email beside it when it is a real one. */
function accountLabel(account: { name: string | null; email: string }): string {
  const email = displayEmail(account.email);
  return account.name && email ? `${account.name} (${email})` : personLabel(account);
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-3 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right text-foreground">{children}</dd>
    </div>
  );
}

function ConnectionDetails({ connection }: { connection: EnabledAwesomicConnection }) {
  const account = connection.connectedBy;
  return (
    <dl className="divide-y">
      <Row label="Status">
        <Badge variant={connection.status === "connected" ? "default" : "secondary"}>
          {connection.status === "connected" ? "Connected" : "Not connected"}
        </Badge>
      </Row>
      <Row label="Account">{account ? accountLabel(account) : "—"}</Row>
      <Row label="Team">{connection.teamId ?? "—"}</Row>
      <Row label="Connected">{connection.connectedAt ? formatWhen(connection.connectedAt) : "—"}</Row>
      <Row label="Last content sync">{formatWhen(connection.lastContentSyncAt)}</Row>
    </dl>
  );
}

/** `/settings/awesomic`: the admin's view of this Studio's Awesomic connection. */
export function AwesomicSettingsPage() {
  const connection = useAwesomicConnectionStore((s) => s.connection);
  const load = useAwesomicConnectionStore((s) => s.load);
  const setConnection = useAwesomicConnectionStore((s) => s.setConnection);
  const [params] = useSearchParams();
  const [version, setVersion] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(
    params.get("awesomic") === "failed" ? AWESOMIC_TRY_AGAIN_COPY : null,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void load();
    getStudioVersion()
      .then(setVersion)
      .catch(() => setVersion(null));
  }, [load]);

  if (connection && (!connection.enabled || !connection.canManage))
    return <Navigate to={SETTINGS_INDEX_PATH} replace />;

  async function connect() {
    setBusy(true);
    setNotice(null);
    const result = await startAwesomicConnect(AWESOMIC_SETTINGS_PATH).catch(
      (): AwesomicPreflight => ({ ok: false, reason: "unreachable" }),
    );
    if (result.ok && result.authorizeUrl) return window.location.assign(result.authorizeUrl);
    setNotice(AWESOMIC_PREFLIGHT_COPY[result.ok ? "unreachable" : result.reason]);
    setBusy(false);
  }

  async function disconnect() {
    setBusy(true);
    try {
      setConnection(await disconnectAwesomic());
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background px-6 pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:px-10">
      <div className="mx-auto w-full max-w-3xl" data-testid="awesomic-settings">
        <SettingsBackButton />
        <header className="mb-8">
          <h1 className="font-heading text-2xl font-semibold text-foreground">Awesomic</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            A free Awesomic account brings Awesomic skills, apps and trends to everyone on this Studio.
          </p>
        </header>
        {notice ? (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
        <Card>
          <CardContent>
            {connection?.enabled ? <ConnectionDetails connection={connection} /> : null}
            <div className="flex justify-end pt-4">
              {connection?.enabled && connection.status === "connected" ? (
                <Button variant="outline" onClick={disconnect} disabled={busy}>
                  Disconnect
                </Button>
              ) : (
                <Button onClick={connect} disabled={busy || !connection}>
                  Connect Awesomic
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
        <p className="mt-6 text-xs text-muted-foreground" data-testid="awesomic-version">
          {version ? `Awesomic ${version}` : "Awesomic"}
        </p>
      </div>
    </main>
  );
}
