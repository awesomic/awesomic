import { Link as LinkIcon, Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import type { GalleryItem } from "@/api/gallery";
import { getUserProfile, getUserShowcase, type UserProfile } from "@/api/profiles";
import { AgentActivityWidget } from "@/components/agent-widgets/AgentActivityWidget";
import { ReportContentButton } from "@/components/content-reports/ReportContentButton";
import { ProfileShowcaseGrid } from "@/components/profile/ProfileShowcaseGrid";
import { copyWithToast } from "@/components/shared/copy-toast";
import { Button } from "@/components/ui";
import { formatAgentTime } from "@/lib/agent-time";

function initialOf(name: string | null): string {
  return (name?.trim()?.[0] ?? "?").toUpperCase();
}

/** Upsert a <meta> by selector; returns a restorer for cleanup. */
function upsertMeta(selector: string, create: () => HTMLMetaElement, content: string): () => void {
  let el = document.head.querySelector<HTMLMetaElement>(selector);
  const created = !el;
  if (!el) {
    el = create();
    document.head.appendChild(el);
  }
  const prev = el.getAttribute("content");
  el.setAttribute("content", content);
  return () => {
    if (created) el?.remove();
    else if (prev === null) el?.removeAttribute("content");
    else el?.setAttribute("content", prev);
  };
}

/** Set crawlable title + description/OG tags for a public profile (SEO). */
function applyProfileSeo(name: string | null, totalAgentSeconds: number): () => void {
  const title = `${name ?? "User"} - Awesomic`;
  const description = `${name ?? "A creator"} on Awesomic - ${formatAgentTime(totalAgentSeconds)} of AI agent time in the last year. Explore their activity and showcased designs.`;
  const prevTitle = document.title;
  document.title = title;
  const restorers = [
    upsertMeta(
      'meta[name="description"]',
      () => {
        const m = document.createElement("meta");
        m.setAttribute("name", "description");
        return m;
      },
      description,
    ),
    upsertMeta(
      'meta[property="og:title"]',
      () => {
        const m = document.createElement("meta");
        m.setAttribute("property", "og:title");
        return m;
      },
      title,
    ),
    upsertMeta(
      'meta[property="og:description"]',
      () => {
        const m = document.createElement("meta");
        m.setAttribute("property", "og:description");
        return m;
      },
      description,
    ),
  ];
  return () => {
    document.title = prevTitle;
    for (const restore of restorers) restore();
  };
}

function joinedLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

export function UserProfilePage() {
  const { userId } = useParams<{ userId: string }>();
  const navigate = useNavigate();
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [showcase, setShowcase] = useState<GalleryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const { profile: p } = await getUserProfile(userId);
        if (cancelled) return;
        setProfile(p);
        // Showcase is best-effort; a profile with no showcase still renders.
        try {
          const s = await getUserShowcase(userId);
          if (!cancelled) setShowcase(s.items);
        } catch {
          if (!cancelled) setShowcase([]);
        }
      } catch {
        if (!cancelled) setError("This profile is not available.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // SEO: crawlable <title> + description/OG tags once the profile resolves.
  // Only public profiles are indexable; a private one keeps the default title.
  useEffect(() => {
    if (!profile || !profile.profilePublic) return;
    return applyProfileSeo(profile.name, profile.totalAgentSeconds);
  }, [profile]);

  function copyLink() {
    const url = `${window.location.origin}/u/${userId}`;
    void copyWithToast(url, "Profile link copied");
  }

  if (loading) {
    return (
      <div className="flex h-app-screen w-screen items-center justify-center bg-app-bg">
        <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
      </div>
    );
  }

  if (error || !profile) {
    return (
      <div className="flex h-app-screen w-screen flex-col items-center justify-center gap-4 bg-app-bg text-foreground">
        <p className="text-sm text-muted-foreground">{error ?? "Profile not available."}</p>
        <Button variant="outline" onClick={() => navigate("/")}>
          Back to home
        </Button>
      </div>
    );
  }

  return (
    <div className="min-h-app-screen bg-app-bg text-foreground">
      {/* A public page outside every shell, so it pads for the cutout itself: the status bar
          above the header, the Dynamic Island beside it on a phone held sideways (past `sm`). */}
      <header className="flex items-center justify-between border-b border-border bg-background/90 pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] pt-[max(0.625rem,var(--app-inset-top))] pb-2.5 backdrop-blur-md sm:pl-[max(1.5rem,var(--app-inset-left))] sm:pr-[max(1.5rem,var(--app-inset-right))]">
        <button
          type="button"
          onClick={() => navigate("/")}
          className="text-sm font-semibold text-foreground transition-colors hover:text-muted-foreground"
        >
          Awesomic
        </button>
        {profile.isOwner ? (
          <Button variant="outline" size="sm" className="gap-1.5" onClick={copyLink}>
            <LinkIcon className="size-3.5" />
            Copy profile link
          </Button>
        ) : (
          <ReportContentButton
            target={{ type: "user_profile", id: profile.id }}
            ownerId={profile.id}
            // A blocked creator's profile is hidden for this viewer, so the page leaves.
            block={{ creatorName: profile.name, onBlocked: () => navigate("/", { replace: true }) }}
          />
        )}
      </header>

      <main className="mx-auto w-full max-w-5xl pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] pt-8 pb-[max(2rem,var(--app-inset-bottom))] sm:pl-[max(1.5rem,var(--app-inset-left))] sm:pr-[max(1.5rem,var(--app-inset-right))]">
        {/* Identity */}
        <section className="flex flex-wrap items-center gap-4">
          {profile.avatarUrl ? (
            <img
              src={profile.avatarUrl}
              alt={profile.name ?? "User"}
              className="size-16 rounded-full border border-border object-cover"
            />
          ) : (
            <div className="flex size-16 items-center justify-center rounded-full bg-muted text-xl font-semibold text-muted-foreground">
              {initialOf(profile.name)}
            </div>
          )}
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-bold text-foreground">{profile.name ?? "Anonymous"}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              <span className="font-medium text-foreground">{formatAgentTime(profile.totalAgentSeconds)}</span> of agent
              time in the last year
              {profile.joinedAt && ` · Joined ${joinedLabel(profile.joinedAt)}`}
            </p>
          </div>
        </section>

        {profile.isOwner && !profile.profilePublic && (
          <div className="mt-4 flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
            <Lock className="size-4 shrink-0" />
            <span>
              Your profile is private - only you can see this page. Make it public in{" "}
              <button
                type="button"
                className="font-medium text-foreground underline underline-offset-2"
                onClick={() => navigate("/settings/account")}
              >
                Settings
              </button>
              .
            </span>
          </div>
        )}

        {/* Activity, then Showcase stacked below it (one scrollable page). */}
        <section aria-labelledby="activity-heading" className="mt-8">
          <AgentActivityWidget
            titleId="activity-heading"
            activity={profile.activity}
            longestRunSeconds={profile.longestRunSeconds}
            longestRunDate={profile.longestRunDate}
            favouriteThisWeek={profile.favouriteThisWeek}
            totalTokens={profile.totalTokens}
            outputTokens={profile.outputTokens}
            isOwner={profile.isOwner}
          />
        </section>

        <section aria-labelledby="showcase-heading" className="mt-10">
          <h2 id="showcase-heading" className="mb-3 font-heading text-base font-semibold text-foreground">
            Showcase
          </h2>
          <ProfileShowcaseGrid
            // Key by the item *set* (sorted ids) so loading items remounts the
            // grid, but a reorder (same set) does not; reorder syncs via onReorder.
            key={[...showcase.map((i) => i.id)].sort().join(",")}
            userId={profile.id}
            isOwner={profile.isOwner}
            items={showcase}
            onReorder={setShowcase}
          />
        </section>
      </main>
    </div>
  );
}
