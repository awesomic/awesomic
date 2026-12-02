import { ArrowRight, Sparkles } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect } from "react";
import { Link } from "react-router-dom";
import { TimeChip } from "@/components/connect-model/connect-model-parts";
import { Button } from "@/components/ui";
import { CONNECT_AWESOMIC_PATH } from "@/lib/awesomic-paths";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";

export type AwesomicUnlockKind = "featured" | "skills" | "apps";

/**
 * No counts on purpose: the catalog sizes come from Awesomic at sync time and are not known
 * here, so the copy promises kinds of things, never numbers.
 */
const UNLOCK_COPY: Record<AwesomicUnlockKind, { title: string; body: string; samples: readonly string[] }> = {
  featured: {
    title: "Fresh ideas, every morning",
    body: "Trending sites, decks and videos. Tap one, make it yours.",
    samples: ["Coffee brand launch site", "Seed-round pitch deck", "15s product teaser"],
  },
  skills: {
    title: "Ready-made skills",
    body: "Brand kits, investor decks, SEO audits, video edits. Always fresh.",
    samples: ["Brand kit", "Investor deck", "SEO audit", "Product video", "Landing copy", "Ad set"],
  },
  apps: {
    title: "Apps, one click each",
    body: "Connect the tools you use without setting up sign-in on your server.",
    samples: ["Docs", "Design files", "Payments", "Issues", "Chat", "CRM"],
  },
};

/**
 * A native "unlock" block on Explore pages whose catalog comes from Awesomic, shown only on a
 * self-hosted Studio that is not connected (never on Awesomic's own cloud, `enabled: false`).
 * The button opens the existing Connect Awesomic step; a member is told who can connect.
 * `fallback` renders whenever the block does not.
 */
export function AwesomicUnlock({
  kind,
  fallback = null,
}: {
  kind: AwesomicUnlockKind;
  fallback?: ReactNode;
}): ReactElement | null {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const connection = useAwesomicConnectionStore((state) => state.connection);
  const load = useAwesomicConnectionStore((state) => state.load);

  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);

  if (!connection?.enabled || connection.status === "connected") return <>{fallback}</>;
  const copy = UNLOCK_COPY[kind];
  return (
    <section className="mb-4 overflow-hidden rounded-xl border" data-testid={`awesomic-unlock-${kind}`}>
      <ul className="grid grid-cols-2 gap-2.5 p-4 opacity-55 blur-xs select-none sm:grid-cols-3" aria-hidden>
        {copy.samples.map((sample) => (
          <li key={sample} className="flex items-center gap-2 rounded-lg border bg-card p-3 text-sm">
            <Sparkles className="size-4 text-muted-foreground" />
            {sample}
          </li>
        ))}
      </ul>
      <div className="flex flex-col items-start gap-3 border-t bg-card p-4 sm:flex-row sm:items-center">
        <img src="/awesomic-symbol.svg" alt="" className="h-6 w-auto dark:invert" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{copy.title}</p>
          <p className="text-sm text-muted-foreground">{copy.body}</p>
        </div>
        {connection.canManage ? (
          <div className="flex flex-col items-start gap-1 sm:items-end">
            <Button asChild>
              <Link to={CONNECT_AWESOMIC_PATH}>
                Unlock free
                <ArrowRight />
              </Link>
            </Button>
            <TimeChip>20 sec · no card</TimeChip>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Ask an admin to connect Awesomic.</p>
        )}
      </div>
    </section>
  );
}
