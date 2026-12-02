import { Bot, ImageIcon, Plug } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getAppsCatalog } from "@/api/apps";
import { type ExploreCard, fetchExploreFeatured } from "@/api/explore";
import { fetchGalleryItem, type GalleryItem } from "@/api/gallery";
import { getMcpServer } from "@/api/mcp";
import { AwesomicUnlock } from "@/components/awesomic/AwesomicUnlock";
import { GalleryCard } from "@/components/gallery/GalleryCard";
import { galleryMediaUrl, galleryPosterImageProps } from "@/components/gallery/use-gallery-video-playback";
import { SkillCoverThumb } from "@/components/skills/skill-cover-media";
import { Card, Skeleton } from "@/components/ui";
import { useAppConnections } from "@/hooks/use-personal-apps";
import { getAgentProviderForModel } from "@/lib/agent-models";
import { mcpAppReady, mcpChipRef, queueExploreAttachment, queueExploreCard } from "@/lib/explore-cards";
import { MADE_WITH_AWESOMIC_VISIBLE } from "@/lib/hosted-surfaces";
import { dispatchNewTaskModelPick, dispatchNewTaskPromptFocus } from "@/lib/new-task-prompt-events";
import { resolveTrendModel } from "@/lib/trend-models";
import { TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { useAuthStore } from "@/stores/auth-store";
import { useGalleryStore, useTrendCategoryLabel } from "@/stores/gallery-store";
import { ExploreEmpty } from "./ExploreEmpty";
import { ExploreRow } from "./ExploreRow";

function agentLogo(modelId: string) {
  const provider = getAgentProviderForModel(modelId);
  const model = resolveTrendModel(modelId);
  const providerModel = resolveTrendModel(provider === "claude" ? "claude-code" : provider);
  const Logo = model.Logo ?? providerModel.Logo;
  return Logo ? <Logo className="size-4" /> : <Bot className="size-4" />;
}

function rowIcon(card: ExploreCard) {
  if (card.type === "agent") return agentLogo(card.ref);
  // A skill or prompt card's preview is its optional cover; `logo` is never sent for these types.
  if (card.type === "skill" || card.type === "prompt") {
    const { kind, url, poster } = card.preview;
    return (
      <SkillCoverThumb
        kind={card.type}
        preview={{ kind: kind === "logo" ? "none" : kind, url, poster }}
        slug={card.ref}
      />
    );
  }
  return <Plug className="size-4" />;
}

/** Featured can hold dozens of projects; fetch them a few at a time, keeping the curated order. */
const FEATURED_FETCH_CONCURRENCY = 6;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const ABSOLUTE_URL = /^https?:\/\//i;

/** Fallback trends may come from production's public JSON: absolute URLs stay as sent, paths go through the API base. */
function fallbackMediaUrl(url: string | null): string | null {
  if (!url) return null;
  return ABSOLUTE_URL.test(url) ? url : galleryMediaUrl(url);
}

/**
 * One "Trending on Awesomic" card, built only from the card's public fields: cover, title, author,
 * category and link. A link to another Awesomic origin opens in a new tab.
 */
function FallbackTrendCard({ card, priority }: { card: ExploreCard; priority: boolean }) {
  const poster = fallbackMediaUrl(card.preview.kind === "video" ? card.preview.poster : card.preview.url);
  const video = card.preview.kind === "video" ? fallbackMediaUrl(card.preview.url) : null;
  const categoryLabel = useTrendCategoryLabel();
  const category = card.categoryLabel ?? (card.category ? categoryLabel(card.category) : null);
  const caption = [card.author?.displayName, category].filter(Boolean).join(" · ");
  const body = (
    <Card size="sm" padding="none" className="overflow-hidden transition-shadow group-hover:shadow-md">
      <div className={`overflow-hidden bg-muted ${TREND_COVER_ASPECT_CLASS}`}>
        {poster ? (
          <img
            {...galleryPosterImageProps(priority)}
            src={poster}
            alt=""
            className="size-full object-cover transition-transform duration-[400ms] ease-[var(--ease-out)] group-hover:scale-105 motion-reduce:transition-none"
          />
        ) : video ? (
          <video src={video} muted playsInline preload="metadata" className="size-full object-cover" />
        ) : (
          <div className="grid size-full place-items-center text-muted-foreground">
            <ImageIcon aria-hidden className="size-6" />
          </div>
        )}
      </div>
      <div className="min-w-0 space-y-0.5 p-3">
        <p className="truncate text-sm font-medium text-foreground">{card.title}</p>
        {caption ? <p className="truncate text-xs text-muted-foreground">{caption}</p> : null}
      </div>
    </Card>
  );
  const linkClass = "group block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return ABSOLUTE_URL.test(card.href) ? (
    <a
      href={card.href}
      target="_blank"
      rel="noopener noreferrer"
      className={linkClass}
      data-fallback-trend={card.ref}
      aria-label={`${card.title} (opens in a new tab)`}
    >
      {body}
    </a>
  ) : (
    <Link to={card.href} className={linkClass} data-fallback-trend={card.ref} aria-label={card.title}>
      {body}
    </Link>
  );
}

/** Public trends standing in for an empty curated Featured list. */
function TrendingOnAwesomic({ cards }: { cards: readonly ExploreCard[] }) {
  return (
    <section aria-labelledby="explore-trending-heading" className="space-y-3" data-featured-fallback>
      <header className="space-y-0.5">
        <h3 id="explore-trending-heading" className="text-base font-semibold text-foreground">
          Trending on Awesomic
        </h3>
        <p className="text-sm text-muted-foreground">Featured picks coming soon</p>
      </header>
      <ul
        aria-label="Trending projects"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 phone-landscape-wide:grid-cols-3 lg:grid-cols-3"
      >
        {cards.map((card, index) => (
          <li key={card.ref}>
            <FallbackTrendCard card={card} priority={index < 3} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A Featured app card names a Composio toolkit or a custom (MCP) server but carries no readiness of its own.
 * Resolve it the same way the Apps tab does, so a ready app never blocks Send and an MCP app reaches `app_ids`.
 */
async function queueFeaturedApp(card: ExploreCard, connectedToolkits: ReadonlySet<string>): Promise<void> {
  const catalog = await getAppsCatalog({ q: card.ref }).catch(() => null);
  const toolkit =
    catalog?.enabled === true
      ? [...catalog.verified, ...catalog.apps].find(
          // An Awesomic MCP app's card resolves through its server below, never as a partner chip.
          (entry) =>
            entry.toolkit === card.ref && (entry.connectsVia === "partner" || entry.connectsVia === "github_app"),
        )
      : undefined;
  if (toolkit) {
    queueExploreCard(card, { connected: toolkit.connectKind === "none" || connectedToolkits.has(toolkit.toolkit) });
    return;
  }
  const server = await getMcpServer(card.ref).then(
    (result) => result.server,
    () => null,
  );
  if (!server) {
    queueExploreCard(card, { connected: false });
    return;
  }
  queueExploreAttachment({
    kind: "app",
    ref: mcpChipRef(server.slug),
    title: server.displayName,
    preview: card.preview,
    meta: {
      href: card.href,
      connected: mcpAppReady(server),
      appKind: "mcp",
      installationId: server.installationId,
    },
  });
}

export function ExploreFeatured() {
  const navigate = useNavigate();
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const { connections } = useAppConnections(signedIn);
  // A Featured app card carries no connection state of its own; the viewer's active connections decide it.
  const connectedToolkits = useMemo(
    () => new Set(connections.filter((connection) => connection.status === "active").map((c) => c.toolkit)),
    [connections],
  );
  const [items, setItems] = useState<ExploreCard[]>([]);
  const [fallback, setFallback] = useState(false);
  const [projects, setProjects] = useState<GalleryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the latest load may render: a slower answer from before a block must not bring its cards back.
  const latestLoad = useRef(0);
  const load = useCallback(() => {
    const loadId = ++latestLoad.current;
    setLoading(true);
    setError(null);
    void fetchExploreFeatured().then(
      async (result) => {
        if (loadId !== latestLoad.current) return;
        if (result.fallback) {
          // Fallback cards may name another deployment's trends: render their public fields, never refetch them.
          setItems(result.items);
          setFallback(true);
          setProjects([]);
          setLoading(false);
          return;
        }
        const made = result.items.filter((item) => item.type === "made");
        const projectResults = await mapWithConcurrency(made, FEATURED_FETCH_CONCURRENCY, (item) =>
          fetchGalleryItem(item.ref)
            .then(({ item: project }) => project)
            .catch(() => null),
        );
        if (loadId !== latestLoad.current) return;
        setItems(result.items);
        setFallback(false);
        setProjects(projectResults.filter((project): project is GalleryItem => project !== null));
        setLoading(false);
      },
      (reason: unknown) => {
        if (loadId !== latestLoad.current) return;
        setError(reason instanceof Error ? reason.message : "Unknown error");
        setLoading(false);
      },
    );
  }, []);
  // Featured stays mounted under an item's popup; a block there must take the creator's work off it now.
  const publicListsEpoch = useGalleryStore((state) => state.publicListsEpoch);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch after every block, not only on mount.
  useEffect(load, [load, publicListsEpoch]);

  if (loading)
    return (
      <div
        role="status"
        aria-label="Loading featured"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 phone-landscape-wide:grid-cols-3 lg:grid-cols-3"
      >
        {[1, 2, 3, 4, 5, 6].map((key) => (
          <Skeleton key={key} className="h-20 rounded-lg" />
        ))}
      </div>
    );
  if (error)
    return (
      <ExploreEmpty title="Couldn't load featured" description={error} action={{ label: "Retry", onClick: load }} />
    );
  if (items.length === 0)
    return (
      // A self-hosted Studio not connected to Awesomic: the empty list is the moment to say what connecting brings.
      <AwesomicUnlock
        kind="featured"
        fallback={
          <ExploreEmpty
            title="Nothing featured yet"
            {...(MADE_WITH_AWESOMIC_VISIBLE
              ? { action: { label: "Browse Made with Awesomic", onClick: () => navigate("/explore?type=made") } }
              : {})}
          />
        }
      />
    );

  if (fallback) return <TrendingOnAwesomic cards={items.filter((item) => item.type === "made")} />;

  const compactItems = items.filter((item) => item.type !== "made");
  const madeByRef = new Map(items.filter((item) => item.type === "made").map((item) => [item.ref, item]));

  return (
    <div className="space-y-5">
      {projects.length > 0 ? (
        <ul
          aria-label="Featured projects"
          className="grid grid-cols-1 gap-4 sm:grid-cols-2 phone-landscape-wide:grid-cols-3 lg:grid-cols-3"
        >
          {projects.map((project, index) => {
            const card = madeByRef.get(project.id);
            return (
              <li key={project.id}>
                <GalleryCard
                  item={project}
                  href={card?.href ?? `/explore/p/${project.id}`}
                  priority={index < 3}
                  titleClassName="text-sm leading-5 phone:text-base phone:leading-5.5"
                  tagSize="md"
                  tagsClassName="gap-1.5"
                  descriptionClassName="text-sm leading-5 phone:my-1.5"
                  bodyClassName="phone:px-4 phone:pt-3.5 phone:pb-4"
                  headingClassName="phone:gap-2"
                  onCopy={card ? () => queueExploreCard(card) : undefined}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {compactItems.length > 0 ? (
        <ul
          aria-label="Featured catalog items"
          className="grid grid-cols-1 gap-2 sm:grid-cols-2 phone-landscape-wide:grid-cols-3 lg:grid-cols-3"
        >
          {compactItems.map((item) => (
            <ExploreRow
              key={`${item.type}:${item.ref}`}
              title={item.title}
              description={item.subtitle ?? ""}
              media={rowIcon(item)}
              useLabel={item.type === "agent" ? "Use for this message" : "Add to message"}
              onUse={() => {
                if (item.type === "agent") {
                  dispatchNewTaskModelPick({ provider: getAgentProviderForModel(item.ref), model: item.ref });
                  dispatchNewTaskPromptFocus();
                } else if (item.type === "app") void queueFeaturedApp(item, connectedToolkits);
                else queueExploreCard(item);
              }}
              previewHref={item.href}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
