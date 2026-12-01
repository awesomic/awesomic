import { CircleCheck, CircleX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { getAppsCatalog } from "@/api/apps";
import { listMcpServers } from "@/api/mcp";
import { Button, Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui";
import {
  connectResultAppName,
  connectResultQuery,
  isCustomAppId,
  joinNames,
  parseConnectResult,
  safeReturnPath,
} from "@/lib/apps-connect";

const REASON_COPY = {
  expired: "the sign-in took too long. Try again in Awesomic.",
  mismatch: "a different account came back. Try again in Awesomic.",
} as const;

/**
 * Where a sign-in chain ends: `/apps/connected?done=gmail,slack&failed=discord&return_to=/apps`.
 * Public and chrome-free — it may open in Safari or the default browser while
 * Awesomic itself runs in the iPhone or desktop app, so it never needs a session.
 * "Back to Awesomic" carries the outcome on, so a browser that is signed in shows
 * the same result strip on the Apps page.
 */
export function AppsConnectedPage() {
  const [searchParams] = useSearchParams();
  const result = useMemo(() => parseConnectResult(searchParams), [searchParams]);
  const returnPath = safeReturnPath(searchParams.get("return_to"));
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());

  // Proper names ("Google Calendar") from the public catalog — no session needed; slugs only if it fails.
  // A custom app came back as its installation id: its display name needs the person's own
  // session (a system browser may have none), so without it the page says "Your custom app".
  const customAppIds = useMemo(
    () => [...(result?.done ?? []), ...(result?.failed ?? [])].filter(isCustomAppId),
    [result],
  );
  useEffect(() => {
    let cancelled = false;
    const merge = (entries: Array<[string, string]>) => {
      if (!cancelled && entries.length > 0) setNames((current) => new Map([...current, ...entries]));
    };
    getAppsCatalog().then(
      (catalog) => merge(catalog.enabled ? catalog.verified.map((app) => [app.toolkit, app.name]) : []),
      () => undefined,
    );
    if (customAppIds.length > 0) {
      listMcpServers().then(
        ({ servers }) =>
          merge(
            servers.flatMap((server) =>
              server.installationId && customAppIds.includes(server.installationId)
                ? [[server.installationId, server.displayName]]
                : [],
            ),
          ),
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [customAppIds]);

  const nameOf = (toolkit: string) => connectResultAppName(toolkit, names);
  const done = (result?.done ?? []).map(nameOf);
  const failed = (result?.failed ?? []).map(nameOf);
  const query = result ? connectResultQuery(result) : "";
  const backHref = query ? `${returnPath}${returnPath.includes("?") ? "&" : "?"}${query}` : returnPath;

  const title =
    done.length > 0
      ? `${joinNames(done)} ${done.length === 1 ? "is" : "are"} connected`
      : failed.length > 0
        ? "Nothing was connected"
        : "Nothing to finish here";

  return (
    <main className="style-mira grid min-h-dvh place-items-center bg-background px-[max(1.5rem,var(--app-inset-left))] pt-[max(1.5rem,var(--app-inset-top))] pb-[max(1.5rem,var(--app-inset-bottom))]">
      <Empty className="max-w-md border border-border bg-card">
        <EmptyHeader>
          <EmptyMedia variant="icon">{done.length > 0 ? <CircleCheck /> : <CircleX />}</EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>
            {done.length > 0
              ? `Return to Awesomic — agents in your chats can use ${done.length === 1 ? "it" : "them"} now.`
              : "Return to Awesomic to connect your apps."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          {failed.length > 0 ? (
            <p className="text-sm text-muted-foreground">
              Not connected: {joinNames(failed)} —{" "}
              {result?.reason ? REASON_COPY[result.reason] : "you can retry in Awesomic."}
            </p>
          ) : null}
          <Button asChild>
            {/* The chain may have started in a chat or a project, not only in Explore's Apps. */}
            <Link to={backHref}>Back to Awesomic</Link>
          </Button>
          <p className="text-xs text-muted-foreground">Using the Awesomic app? Switch back to it now.</p>
        </EmptyContent>
      </Empty>
    </main>
  );
}
