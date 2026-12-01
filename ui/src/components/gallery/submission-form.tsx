import { LoaderCircle, Upload } from "lucide-react";
import { type GalleryItem, TREND_COVER_ACCEPT, TREND_MOTION_ACCEPT } from "@/api/gallery";
import { CoverUploadField } from "@/components/gallery/cover-upload-field";
import { TrendModelPicker } from "@/components/gallery/trend-model-picker";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useSubmissionDraft } from "@/hooks/use-submission-draft";
import { describeFreezeRejection } from "@/lib/freeze-rejection-copy";
import {
  clampTrendDescription,
  TREND_DESCRIPTION_MAX_BYTES,
  trendDescriptionBytes,
} from "@/lib/trend-submission-media";
import { useTrendCategoryLabel } from "@/stores/gallery-store";

/** Byte headroom below which the form warns that the description is nearly full. */
const DESCRIPTION_WARNING_BYTES = 400;

interface SubmissionFormProps {
  categories: string[];
  item?: GalleryItem;
  onDone: (item: GalleryItem) => void;
  onCancel?: () => void;
  layout?: "page" | "dialog";
  className?: string;
}

export function SubmissionForm({
  categories,
  item,
  onDone,
  onCancel,
  layout = "page",
  className,
}: SubmissionFormProps) {
  const categoryLabel = useTrendCategoryLabel();
  const stacked = layout === "dialog";
  const draft = useSubmissionDraft({ categories, item, onDone });
  const { editing, hasLink, currentMedia, cover, motion, saving, error, freezeRejections, canSubmit } = draft;
  const { link, title, description, category, tags, models } = draft.fields;

  // The budget is bytes, so a character count would mislead in non-Latin scripts.
  const descriptionBytesLeft = TREND_DESCRIPTION_MAX_BYTES - trendDescriptionBytes(description);
  const descriptionLimitNote =
    descriptionBytesLeft <= 0
      ? " Length limit reached."
      : descriptionBytesLeft < DESCRIPTION_WARNING_BYTES
        ? " Almost at the length limit."
        : "";

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    void draft.submit();
  }

  const editNote = editing ? (
    <p className="text-xs text-muted-foreground">Saving a change sends the project back for review.</p>
  ) : null;
  const submitButton = (
    <Button type="submit" disabled={!canSubmit}>
      {editing ? null : <Upload className="mr-2 size-4" />}
      {saving ? (editing ? "Saving…" : "Submitting…") : editing ? "Save changes" : "Submit for review"}
    </Button>
  );
  const cancelButton = onCancel ? (
    <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
      Cancel
    </Button>
  ) : null;
  const actions = stacked ? (
    <>
      {cancelButton}
      {submitButton}
    </>
  ) : (
    <>
      {editNote}
      {submitButton}
      {cancelButton}
    </>
  );

  return (
    <form
      onSubmit={handleSubmit}
      className={cn(stacked ? "flex flex-col gap-6" : "grid gap-10 lg:grid-cols-[minmax(0,1fr)_22rem]", className)}
    >
      <FieldGroup className="gap-6">
        {error ? <FieldError>{error}</FieldError> : null}

        {hasLink ? (
          <Field>
            <FieldLabel htmlFor="submit-link">Project link</FieldLabel>
            <Input
              id="submit-link"
              type="url"
              required
              value={link}
              onChange={(event) => draft.setLink(event.target.value)}
              placeholder="Paste your Studio project link"
            />
            <FieldDescription>This is what opens when someone previews your work.</FieldDescription>
            {freezeRejections.length > 0 ? (
              <FieldError>
                <ul className="list-disc space-y-1 pl-4">
                  {freezeRejections.map((rejection) => (
                    <li key={`${rejection.code}:${rejection.ref}`}>{describeFreezeRejection(rejection)}</li>
                  ))}
                </ul>
              </FieldError>
            ) : null}
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="submit-title">Title</FieldLabel>
          <Input
            id="submit-title"
            required
            maxLength={160}
            value={title}
            onChange={(event) => draft.setTitle(event.target.value)}
            placeholder="Orbit — launch landing page"
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="submit-description">About this project</FieldLabel>
          <Textarea
            id="submit-description"
            rows={6}
            value={description}
            onChange={(event) => draft.setDescription(clampTrendDescription(event.target.value))}
            placeholder="What it is, who it was made for, and what you used to build it."
          />
          <FieldDescription>Shown on your project page.{descriptionLimitNote}</FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor="submit-category">Category</FieldLabel>
          <Select value={category} onValueChange={draft.setCategory}>
            <SelectTrigger id="submit-category" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {draft.categoryOptions.map((value) => (
                <SelectItem key={value} value={value}>
                  {categoryLabel(value)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription>Decides which tab your project appears under in the catalog.</FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor="submit-models">Models and agents</FieldLabel>
          <TrendModelPicker id="submit-models" value={models} onChange={draft.setModels} disabled={saving} />
          <FieldDescription>
            {draft.detecting ? (
              <span className="inline-flex items-center gap-1.5" role="status" data-trend-model-detecting>
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" />
                Checking which models your chat used…
              </span>
            ) : (
              "What made this project. We fill these in from your linked chat when we can."
            )}
          </FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor="submit-tags">Tags</FieldLabel>
          <Input
            id="submit-tags"
            value={tags}
            onChange={(event) => draft.setTags(event.target.value)}
            placeholder="AI, Editorial, Launch"
          />
          <FieldDescription>Comma separated. They help people find your work.</FieldDescription>
        </Field>
      </FieldGroup>

      <div
        className={cn(
          "flex flex-col gap-5",
          stacked ? "border-t border-border pt-6" : "h-full rounded-xl border border-border bg-card p-5",
        )}
      >
        <h3 className="font-heading text-sm font-semibold text-foreground">Covers</h3>

        <CoverUploadField
          id="submit-cover"
          label="Static cover"
          description="JPG, PNG, GIF or WebP up to 10 MB."
          accept={TREND_COVER_ACCEPT}
          kind="image"
          currentUrl={currentMedia.posterUrl ? galleryMediaUrl(currentMedia.posterUrl) : null}
          file={cover.file}
          previewUrl={cover.previewUrl}
          error={cover.error}
          onSelect={cover.select}
        />

        <CoverUploadField
          id="submit-motion"
          label="Video cover"
          description="Plays on your card. MP4, WebM or MOV up to 100 MB."
          accept={TREND_MOTION_ACCEPT}
          kind="video"
          optional
          currentUrl={currentMedia.videoUrl ? galleryMediaUrl(currentMedia.videoUrl) : null}
          file={motion.file}
          previewUrl={motion.previewUrl}
          error={motion.error}
          onSelect={motion.select}
        />

        {stacked ? null : <div className="mt-auto flex flex-col gap-2">{actions}</div>}
      </div>

      {stacked ? (
        <div className="sticky -bottom-4 -mx-4 -mb-4 flex flex-col gap-3 border-t border-border bg-popover px-4 py-3 sm:flex-row sm:items-center">
          {editNote}
          <div className="flex gap-2 sm:ml-auto">{actions}</div>
        </div>
      ) : null}
    </form>
  );
}
