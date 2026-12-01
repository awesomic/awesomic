import { Bot, ImageOff } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { GalleryItem } from "@/api/gallery";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import { Button, Card, Skeleton } from "@/components/ui";
import { useTeamModelAllowlist } from "@/hooks/use-team-model-allowlist";
import { buildExploreAgentGroups } from "@/lib/explore-agents";
import { dispatchNewTaskModelPick, dispatchNewTaskPromptFocus } from "@/lib/new-task-prompt-events";
import { stashShareReturn } from "@/lib/share-return-intent";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { resolveTrendModel, TREND_MODEL_OPTIONS, type TrendModel } from "@/lib/trend-models";
import { resolveTrendTemplateMedia, TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { trendsModelHref } from "@/lib/trends-url-state";
import { useAuthStore } from "@/stores/auth-store";
import { useUserPreferencesStore } from "@/stores/user-preferences-store";
import { ExploreEmpty } from "./ExploreEmpty";
import { MODEL_WORKS_LIMIT, useModelWorks } from "./use-model-works";

type AgentProvider = "claude" | "codex" | "opencode" | "cursor";
const WORK_SLOTS = Array.from({ length: MODEL_WORKS_LIMIT }, (_, index) => `slot-${index}`);

function AgentLogo({ modelId, provider }: { modelId: string; provider?: AgentProvider }) {
  const model = resolveTrendModel(modelId);
  const providerModel = provider ? resolveTrendModel(provider === "claude" ? "claude-code" : provider) : undefined;
  const Logo = model.Logo ?? providerModel?.Logo;
  return Logo ? <Logo className="size-7" /> : <Bot className="size-7" />;
}

function workPoster(item: GalleryItem): string | null {
  const { posterUrl } = resolveTrendTemplateMedia(item);
  if (!posterUrl) return null;
  try {
    return galleryMediaUrl(posterUrl);
  } catch {
    return null;
  }
}

function WorkThumb({ item }: { item: GalleryItem }) {
  const location = useLocation();
  const src = workPoster(item);
  const [broken, setBroken] = useState(false);
  return (
    <Link
      to={`/explore/p/${encodeURIComponent(item.id)}`}
      state={{ backgroundLocation: location, from: `${location.pathname}${location.search}` }}
      aria-label={`Open trend: ${item.title}`}
      className={`group relative block overflow-hidden rounded-md border border-border bg-muted ${TREND_COVER_ASPECT_CLASS}`}
    >
      {src && !broken ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
          className="size-full object-cover transition-transform duration-[400ms] ease-[var(--ease-out)] group-hover:scale-105 motion-reduce:transition-none"
        />
      ) : (
        <span className="flex size-full items-center justify-center text-muted-foreground">
          <ImageOff className="size-4" />
        </span>
      )}
    </Link>
  );
}

interface ModelBlockProps {
  id: string;
  title: string;
  description: string;
  provider?: AgentProvider;
  detailsHref: string;
  onUse?: () => void;
}

/** One agent or model: logo, name, tagline, actions, and up to three trends made with it. */
function ModelBlock({ id, title, description, provider, detailsHref, onUse }: ModelBlockProps) {
  const works = useModelWorks(id);
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const use = () => {
    if (!onUse) return;
    if (!user) {
      stashShareReturn(`${location.pathname}${location.search}`);
      navigate("/login");
      return;
    }
    onUse();
  };
  return (
    <li>
      <Card ref={works.ref} data-testid="explore-model-block" className="h-full gap-4 p-5">
        <div className="flex items-start gap-4">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-border bg-background">
            <AgentLogo modelId={id} {...(provider ? { provider } : {})} />
          </span>
          <div className="min-w-0 flex-1">
            <h4 className="truncate text-base font-semibold">{title}</h4>
            <p className="line-clamp-2 text-sm text-muted-foreground">{description}</p>
          </div>
        </div>
        {works.loading ? (
          <div className="grid grid-cols-3 gap-2" role="status" aria-label={`Loading works made with ${title}`}>
            {WORK_SLOTS.map((key) => (
              <Skeleton key={key} className={`rounded-md ${TREND_COVER_ASPECT_CLASS}`} />
            ))}
          </div>
        ) : works.items.length > 0 ? (
          <ul aria-label={`Made with ${title}`} className="grid grid-cols-3 gap-2">
            {works.items.map((item) => (
              <li key={item.id}>
                <WorkThumb item={item} />
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-auto flex flex-wrap items-center gap-2">
          {onUse ? (
            <Button
              type="button"
              size="sm"
              className={TABLET_TOUCH_BUTTON}
              onClick={use}
              aria-label={`Use for this message: ${title}`}
            >
              Use
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TABLET_TOUCH_BUTTON}
            onClick={() => navigate(detailsHref, onUse ? { state: { backgroundLocation: location } } : undefined)}
            aria-label={`Details: ${title}`}
          >
            {onUse ? "Details" : "See trends"}
          </Button>
        </div>
      </Card>
    </li>
  );
}

const MEDIA_MODELS: readonly TrendModel[] = TREND_MODEL_OPTIONS.filter(
  (model) => model.kind === "image" || model.kind === "video",
);

export function ExploreAgents({ query = "" }: { query?: string }) {
  const modelToggles = useUserPreferencesStore((state) => state.modelToggles);
  const selectedModel = useUserPreferencesStore((state) => state.agentModel);
  const teamAllowlist = useTeamModelAllowlist();
  const needle = query.trim().toLocaleLowerCase();
  const groups = useMemo(
    () =>
      buildExploreAgentGroups(modelToggles, selectedModel, teamAllowlist)
        .map((group) => ({
          ...group,
          agents: needle
            ? group.agents.filter((agent) =>
                `${agent.title} ${agent.description} ${agent.providerLabel}`.toLocaleLowerCase().includes(needle),
              )
            : group.agents,
        }))
        .filter((group) => group.agents.length > 0),
    [modelToggles, needle, selectedModel, teamAllowlist],
  );
  const mediaModels = useMemo(
    () =>
      needle
        ? MEDIA_MODELS.filter((model) =>
            `${model.label} ${model.vendor ?? ""} ${model.kind ?? ""}`.toLocaleLowerCase().includes(needle),
          )
        : MEDIA_MODELS,
    [needle],
  );

  if (groups.length === 0 && mediaModels.length === 0)
    return <ExploreEmpty title="No agents available for your team" />;
  return (
    <div className="space-y-8">
      {groups.map((group) => (
        <section key={group.provider} aria-labelledby={`explore-agent-${group.provider}`}>
          <h3 id={`explore-agent-${group.provider}`} className="mb-3 text-sm font-semibold text-foreground">
            {group.label}
          </h3>
          <ul className="grid gap-6 md:grid-cols-2">
            {group.agents.map((agent) => (
              <ModelBlock
                key={agent.id}
                id={agent.id}
                title={agent.title}
                description={agent.description}
                provider={agent.provider}
                detailsHref={agent.href}
                onUse={() => {
                  dispatchNewTaskModelPick({ provider: agent.provider, model: agent.id });
                  dispatchNewTaskPromptFocus();
                }}
              />
            ))}
          </ul>
        </section>
      ))}
      {mediaModels.length > 0 ? (
        <section aria-labelledby="explore-agent-models">
          <h3 id="explore-agent-models" className="mb-3 text-sm font-semibold text-foreground">
            Models
          </h3>
          <ul className="grid gap-6 md:grid-cols-2">
            {mediaModels.map((model) => (
              <ModelBlock
                key={model.id}
                id={model.id}
                title={model.label}
                description={[model.vendor, model.kind === "video" ? "Video model" : "Image model"]
                  .filter(Boolean)
                  .join(" · ")}
                detailsHref={trendsModelHref(model.id)}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
