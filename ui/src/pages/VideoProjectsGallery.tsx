import { ExternalLink, Video } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { deleteVideoProject, listVideoProjects, updateVideoProject, type VideoProject } from "@/api/video-studio";
import { PROJECT_THUMB_ASPECT_CLASS } from "@/components/project/project-thumb-aspect";
import {
  MOBILE_HEADER_CREATE_CLASS,
  MobileNewProjectCta,
} from "@/components/project/projects-mobile/MobileNewProjectCta";
import { MobilePageHeaderRow } from "@/components/shell/nav-mobile/MobilePageHeaderRow";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Skeleton,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { VideoProjectCard } from "@/components/video-studio/VideoProjectCard";
import { buildDocsHref } from "@/lib/docs-links";
import { removeProject, replaceProjectTitle, sortProjectsByUpdated } from "@/lib/video-projects-utils";

const NEW_VIDEO_PATH = "/video-studio/new";
/** A Pro Max held sideways is past `sm` but only ~440px tall: a third column keeps a whole row of tiles on screen. */
const GRID_CLASS =
  "grid grid-cols-1 gap-4 sm:grid-cols-2 phone-landscape-wide:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4";
const SKELETON_KEYS = ["one", "two", "three", "four", "five", "six"] as const;

export function VideoProjectsGallery() {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<VideoProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listVideoProjects();
      setProjects(sortProjectsByUpdated(list));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load your videos");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRename = useCallback(
    async (id: string, next: string) => {
      const previous = projects.find((p) => p.id === id)?.title;
      setProjects((cur) => replaceProjectTitle(cur, id, next));
      try {
        await updateVideoProject(id, { title: next });
      } catch (err) {
        if (previous !== undefined) setProjects((cur) => replaceProjectTitle(cur, id, previous));
        toast.error(`Couldn't rename — ${err instanceof Error ? err.message : "try again"}`);
      }
    },
    [projects],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      const snapshot = projects;
      setProjects((cur) => removeProject(cur, id));
      try {
        await deleteVideoProject(id);
        toast.success("Video deleted");
      } catch (err) {
        setProjects(snapshot);
        toast.error(`Couldn't delete — ${err instanceof Error ? err.message : "try again"}`);
      }
    },
    [projects],
  );

  const createVideo = useCallback(() => navigate(NEW_VIDEO_PATH), [navigate]);

  const empty = !loading && !error && projects.length === 0;

  // The phone gutters follow `recents-mobile-gutters` (index.css), which Projects uses: a wide phone
  // shell and a Pro Max held sideways center the grid in the column the tab bar and the CTA share.
  // The bottom padding clears the floating "New video" button, as on Projects (held sideways the
  // button moves to the header row).
  return (
    <main className="style-mira flex h-app-screen flex-col overflow-y-auto pl-[max(0.75rem,var(--app-inset-left))] pr-[max(0.75rem,var(--app-inset-right))] pt-[max(1rem,calc(var(--app-inset-top)+1rem))] pb-[max(8.75rem,calc(var(--app-inset-bottom)+8.75rem))] phone-landscape:pb-[max(7.25rem,calc(var(--app-inset-bottom)+7.25rem))] phone-wide:pl-[max(0.75rem,var(--app-inset-left),calc(50%_-_var(--container-xl)/2))] phone-wide:pr-[max(0.75rem,var(--app-inset-right),calc(50%_-_var(--container-xl)/2))] phone-landscape-wide:pl-[max(0.75rem,var(--app-inset-left),calc(50%_-_var(--container-2xl)/2))] phone-landscape-wide:pr-[max(0.75rem,var(--app-inset-right),calc(50%_-_var(--container-2xl)/2))] not-phone:pl-[max(2.5rem,var(--app-inset-left))] not-phone:pr-[max(2.5rem,var(--app-inset-right))] not-phone:pt-[max(0.875rem,var(--app-inset-top))] not-phone:pb-[max(2.5rem,var(--app-inset-bottom))]">
      <MobilePageHeaderRow />
      <div className="mb-3 flex items-center justify-between gap-2 not-phone:hidden">
        <h2 className="truncate font-heading text-xl font-semibold text-foreground">Video Studio</h2>
        {/* A phone held sideways is exactly where the floating CTA hides, so "New video" shows once per screen. */}
        <Button className={MOBILE_HEADER_CREATE_CLASS} onClick={createVideo}>
          New video
        </Button>
      </div>

      <div className="mb-3 hidden flex-wrap items-center justify-between gap-3 not-phone:flex">
        <h2 className="font-heading text-base font-semibold leading-7 text-foreground">Video Studio</h2>
        <Button className="shrink-0 font-normal!" onClick={createVideo}>
          New video
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive phone:px-4 phone:py-3 phone:text-base">
          Couldn't load your videos.{" "}
          <Button variant="ghost" size="sm" className="h-auto p-0 underline" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      )}

      {loading && (
        <div className={GRID_CLASS}>
          {SKELETON_KEYS.map((key) => (
            <Skeleton key={`video-skeleton-${key}`} className={cn("w-full rounded-lg", PROJECT_THUMB_ASPECT_CLASS)} />
          ))}
        </div>
      )}

      {empty && (
        <Empty className="flex-1 p-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Video className="size-4.5" />
            </EmptyMedia>
            <EmptyTitle className="text-lg">No videos yet</EmptyTitle>
            <EmptyDescription>Video Studio projects will appear here.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" className="font-normal!" onClick={createVideo}>
              New video
            </Button>
            <Button asChild size="sm" variant="outline">
              <a href={buildDocsHref("create-video")} target="_blank" rel="noreferrer noopener">
                Learn how video generation works
                <ExternalLink />
              </a>
            </Button>
          </EmptyContent>
        </Empty>
      )}

      {!loading && !error && projects.length > 0 && (
        <ul className={GRID_CLASS}>
          {projects.map((project) => (
            <li key={project.id}>
              <Link
                to={`/video-studio/${project.id}`}
                className="block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <VideoProjectCard
                  project={project}
                  onRename={(next) => handleRename(project.id, next)}
                  onDelete={() => handleDelete(project.id)}
                />
              </Link>
            </li>
          ))}
        </ul>
      )}

      <MobileNewProjectCta to={NEW_VIDEO_PATH} label="New video" />
    </main>
  );
}
