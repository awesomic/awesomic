import { ImageOff, Images, Pencil, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { fetchMySubmissions, type GalleryItem, withdrawMySubmission } from "@/api/gallery";
import { SubmissionForm } from "@/components/gallery/submission-form";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  FieldError,
} from "@/components/ui";
import { submissionStatus } from "@/lib/submission-status";
import { TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { useTrendsSubmitEnabled } from "@/lib/trends-submit";
import { useGalleryStore, useTrendCategoryLabel } from "@/stores/gallery-store";

function SubmissionCard({
  item,
  href,
  onEdit,
  onWithdraw,
}: {
  item: GalleryItem;
  href: string;
  /** Absent when the team may not submit to Trends: the server refuses edits too. */
  onEdit?: (() => void) | undefined;
  onWithdraw: () => void;
}) {
  const categoryLabel = useTrendCategoryLabel();
  const status = submissionStatus(item);
  return (
    <Card
      size="sm"
      padding="none"
      className="group relative h-full overflow-hidden transition-[transform,box-shadow,background-color] duration-150 ease-[var(--ease-out)] hover:-translate-y-px hover:bg-muted hover:shadow-sm motion-reduce:transition-none"
    >
      <div
        className={`relative w-full overflow-hidden border-b border-foreground/10 bg-muted ${TREND_COVER_ASPECT_CLASS}`}
      >
        {item.thumbnailUrl ? (
          <img src={galleryMediaUrl(item.thumbnailUrl)} alt="" className="h-full w-full object-cover" />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-muted-foreground">
            <ImageOff className="size-5" />
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
            <h2 className="w-full min-w-0 text-xs font-medium text-foreground">
              <Link
                to={href}
                className="block w-full truncate text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              >
                {item.title}
              </Link>
            </h2>
            <Badge variant="neutral" size="sm">
              {categoryLabel(item.category)}
            </Badge>
          </div>
          <Badge variant={status.variant} size="sm" className="shrink-0">
            {status.label}
          </Badge>
        </div>
        <div className="relative z-10 mt-1 flex flex-wrap items-center gap-1.5">
          {onEdit ? (
            <Button variant="outline" className="flex-1 basis-auto" onClick={onEdit}>
              <Pencil className="size-3.5" />
              Edit
            </Button>
          ) : null}
          {status.published ? null : (
            <Button variant="outline" className="flex-1 basis-auto" onClick={onWithdraw}>
              <X className="size-3.5" />
              Cancel submission
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

export function SubmissionCabinetPage() {
  const navigate = useNavigate();
  const canSubmit = useTrendsSubmitEnabled();
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<GalleryItem | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchMySubmissions();
      setItems(result.items);
      setCategories(result.categories);
      if (result.categoryOptions) useGalleryStore.setState({ categoryOptions: result.categoryOptions });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load your submissions");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const grouped = useMemo(() => [...items].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)), [items]);
  const editingItem = items.find((item) => item.id === editing) ?? null;

  function handleSaved(saved: GalleryItem) {
    const before = items.find((item) => item.id === saved.id);
    setItems((current) => current.map((item) => (item.id === saved.id ? saved : item)));
    setEditing(null);
    toast.success(
      before && before.status !== saved.status && saved.status === "pending"
        ? "Project updated and sent for review"
        : "Project updated",
    );
  }

  async function withdraw(target: GalleryItem) {
    const previous = items;
    setItems((current) => current.filter((item) => item.id !== target.id));
    try {
      await withdrawMySubmission(target.id);
      toast.success("Submission cancelled");
    } catch (err) {
      setItems(previous);
      toast.error(err instanceof Error ? err.message : "Couldn't cancel this submission");
    }
  }

  return (
    <main className="style-mira recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+7.25rem)] not-phone:px-10 not-phone:pt-3.5 not-phone:pb-[calc(2.5rem)]">
      <div>
        <header className="mb-[11px] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-heading text-base font-semibold leading-7 text-foreground">My submissions</h2>
          </div>
          {canSubmit ? (
            <Button className="font-normal!" onClick={() => navigate("/submissions/new")}>
              Submit a project
            </Button>
          ) : null}
        </header>
        {error ? <FieldError className="mb-4">{error}</FieldError> : null}
        {loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
        {!loading && grouped.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Images />
              </EmptyMedia>
              <EmptyTitle>No submissions yet</EmptyTitle>
              <EmptyDescription>
                Projects you send to the catalog appear here while they wait for review.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {grouped.map((item) => (
            <li key={item.id}>
              <SubmissionCard
                item={item}
                href={`/trends/${item.id}`}
                onEdit={canSubmit ? () => setEditing(item.id) : undefined}
                onWithdraw={() => setWithdrawing(item)}
              />
            </li>
          ))}
        </ul>
        <Dialog open={canSubmit && Boolean(editingItem)} onOpenChange={(open) => (open ? undefined : setEditing(null))}>
          {canSubmit && editingItem ? (
            <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl!">
              <DialogHeader>
                <DialogTitle>Edit project</DialogTitle>
              </DialogHeader>
              <SubmissionForm
                key={editingItem.id}
                layout="dialog"
                item={editingItem}
                categories={categories}
                onDone={handleSaved}
                onCancel={() => setEditing(null)}
              />
            </DialogContent>
          ) : null}
        </Dialog>
        <ConfirmDialog
          open={Boolean(withdrawing)}
          onOpenChange={(open) => (open ? undefined : setWithdrawing(null))}
          title="Cancel this submission?"
          description={
            canSubmit
              ? "We'll stop reviewing it and it won't appear in Trends. You can submit it again any time."
              : "We'll stop reviewing it and it won't appear in Trends."
          }
          confirmLabel="Cancel submission"
          cancelLabel="Keep it"
          destructive
          onConfirm={() => {
            if (withdrawing) void withdraw(withdrawing);
          }}
        />
      </div>
    </main>
  );
}
