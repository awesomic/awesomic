import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectTrendModels,
  FreezeRejectedError,
  type FreezeRejection,
  type GalleryItem,
  replaceMySubmissionCover,
  replaceMySubmissionMotion,
  submitGeneration,
  trendCoverValidationError,
  trendMotionValidationError,
  updateMySubmission,
} from "@/api/gallery";
import { isAwesomicProjectLink, normalizeProjectLink, parseTagInput } from "@/lib/trend-submission-link";
import { resolveTrendTemplateMedia, trendCaseDescription } from "@/lib/trend-submission-media";
import { DEFAULT_TRENDS_CATEGORY } from "@/lib/trends-discovery";
import { useSubmissionDraftStore } from "@/stores/submission-draft-store";

const submissionApi = {
  submitGeneration,
  updateMySubmission,
  replaceMySubmissionCover,
  replaceMySubmissionMotion,
  detectTrendModels,
};

/** Wait for the author to stop typing or pasting before asking which models the linked chat used. */
const DETECT_DELAY_MS = 400;

export type SubmissionApi = typeof submissionApi;

function useFilePick(validate: (file: File) => string | null, initialFile: File | null) {
  const [file, setFile] = useState<File | null>(initialFile);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The preview belongs to the mounted page: a file restored from a draft gets a
  // fresh URL, and leaving the page or picking another file revokes the old one.
  useEffect(() => {
    const url = file ? URL.createObjectURL(file) : null;
    setPreviewUrl(url);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);

  const select = useCallback(
    (next: File | null) => {
      const validationError = next ? validate(next) : null;
      setFile(validationError ? null : next);
      setError(validationError);
    },
    [validate],
  );

  return { file, previewUrl, error, select };
}

interface SubmissionDraftOptions {
  categories: string[];
  item?: GalleryItem | undefined;
  onDone: (item: GalleryItem) => void;
  api?: SubmissionApi;
}

export function useSubmissionDraft({ categories, item, onDone, api = submissionApi }: SubmissionDraftOptions) {
  const editing = Boolean(item);
  const hasLink = !item?.directMediaUrl;
  const currentMedia = item ? resolveTrendTemplateMedia(item) : { posterUrl: null, videoUrl: null };
  // A new submission picks up where the author left it before switching tabs.
  const [restored] = useState(() => (item ? null : useSubmissionDraftStore.getState().draft));
  const [link, setLink] = useState(item && hasLink ? (item.submittedUrl ?? "") : (restored?.link ?? ""));
  const [title, setTitle] = useState(item?.title ?? restored?.title ?? "");
  const [description, setDescription] = useState(
    item ? (trendCaseDescription(item) ?? "") : (restored?.description ?? ""),
  );
  const [category, setCategory] = useState(item?.category ?? restored?.category ?? DEFAULT_TRENDS_CATEGORY);
  const [tags, setTags] = useState(item?.tags?.join(", ") ?? restored?.tags ?? "");
  const [models, setModelsState] = useState<string[]>(item?.models ?? restored?.models ?? []);
  const [detecting, setDetecting] = useState(false);
  // Detection only fills what the author has not chosen; an edit already carries both choices.
  // Until the author picks, each detection replaces the previous auto-fill, even with nothing.
  const modelsChosenRef = useRef(editing || Boolean(restored?.modelsChosen));
  const categoryChosenRef = useRef(editing || Boolean(restored?.categoryChosen));
  // The category the author had before any hint, restored when a later link suggests none.
  const categoryBeforeHintRef = useRef<string | null>(restored?.categoryBeforeHint ?? null);
  // Only an edit's link is already stored; a restored draft's link is detected again.
  const storedLinkRef = useRef(editing ? link.trim() : "");
  const categoriesRef = useRef(categories);
  categoriesRef.current = categories;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [freezeRejections, setFreezeRejections] = useState<FreezeRejection[]>([]);
  const cover = useFilePick(trendCoverValidationError, restored?.coverFile ?? null);
  const motion = useFilePick(trendMotionValidationError, restored?.motionFile ?? null);
  const createdRef = useRef<GalleryItem | null>(restored?.created ?? null);
  const submittedRef = useRef(false);

  // No dependency list: the snapshot also carries refs, so it is taken after every render.
  useEffect(() => {
    if (editing || submittedRef.current) return;
    useSubmissionDraftStore.getState().save({
      link,
      title,
      description,
      category,
      tags,
      models,
      modelsChosen: modelsChosenRef.current,
      categoryChosen: categoryChosenRef.current,
      categoryBeforeHint: categoryBeforeHintRef.current,
      coverFile: cover.file,
      motionFile: motion.file,
      created: createdRef.current,
    });
  });

  useEffect(() => {
    if (editing || !categories.length) return;
    setCategory((current) => (categories.includes(current) ? current : (categories[0] ?? current)));
  }, [categories, editing]);

  // A new valid link asks the server which models and agents its chat used and
  // suggests a category. It is a suggestion: pending, slow or failed detection
  // never blocks submit, and a stale answer for an older link is dropped.
  useEffect(() => {
    setDetecting(false);
    const target = link.trim();
    if (!hasLink || !target || target === storedLinkRef.current || !isAwesomicProjectLink(target)) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setDetecting(true);
      Promise.resolve()
        // Resolving first turns a synchronous throw into the same quiet failure as a rejected request.
        .then(() => api.detectTrendModels(target))
        .then((detected) => {
          if (!active) return;
          if (!modelsChosenRef.current) setModelsState(detected.models);
          if (categoryChosenRef.current) return;
          const hint = detected.categoryHint;
          const usableHint = hint && categoriesRef.current.includes(hint) ? hint : null;
          setCategory((current) => {
            categoryBeforeHintRef.current ??= current;
            return usableHint ?? categoryBeforeHintRef.current;
          });
        })
        .catch(() => undefined)
        .finally(() => {
          if (active) setDetecting(false);
        });
    }, DETECT_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [api, hasLink, link]);

  function chooseModels(next: string[]): void {
    modelsChosenRef.current = true;
    setModelsState(next);
  }

  function chooseCategory(next: string): void {
    categoryChosenRef.current = true;
    setCategory(next);
  }

  const categoryOptions = categories.includes(category) ? categories : [category, ...categories];
  const hasCover = Boolean(cover.file || currentMedia.posterUrl);
  const canSubmit = Boolean(
    (!hasLink || link.trim()) && title.trim() && hasCover && !cover.error && !motion.error && !saving,
  );

  async function attachCovers(target: GalleryItem): Promise<GalleryItem> {
    let latest = target;
    if (cover.file) latest = (await api.replaceMySubmissionCover(target.id, cover.file)).item;
    if (motion.file) latest = (await api.replaceMySubmissionMotion(target.id, motion.file)).item;
    return latest;
  }

  async function create(finalLink: string): Promise<GalleryItem> {
    const created = (
      await api.submitGeneration({
        url: finalLink,
        title: title.trim(),
        category,
        tags: parseTagInput(tags),
        metadata: { description: description.trim() },
        models,
      })
    ).item;
    createdRef.current = created;
    return attachCovers(created);
  }

  // The server treats any different submittedUrl as a new source (back to
  // review, frozen copy dropped), so only send one the author actually edited.
  // Normalizing adds ?preview=1, so compare both the typed and normalized forms.
  function linkEditedFrom(target: GalleryItem): boolean {
    const stored = target.submittedUrl ?? "";
    return hasLink && link.trim() !== stored && normalizeProjectLink(link) !== stored;
  }

  async function update(target: GalleryItem, finalLink: string): Promise<GalleryItem> {
    const updated = await api.updateMySubmission(target.id, {
      title: title.trim(),
      category,
      tags: parseTagInput(tags),
      metadata: { ...(target.metadata ?? {}), description: description.trim() },
      models,
      ...(linkEditedFrom(target) ? { submittedUrl: finalLink } : {}),
    });
    return attachCovers(updated.item);
  }

  async function run(): Promise<void> {
    const finalLink = hasLink ? normalizeProjectLink(link) : "";
    const existing = item ?? createdRef.current;
    const saved = existing ? await update(existing, finalLink) : await create(finalLink);
    if (!editing) {
      submittedRef.current = true;
      useSubmissionDraftStore.getState().clear();
    }
    onDone(saved);
  }

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    // A legacy case may keep a non-Awesomic link; only a new link must be one.
    const linkEdited = item ? linkEditedFrom(item) : hasLink;
    if (linkEdited && !isAwesomicProjectLink(link)) {
      setError("Paste a link to your Awesomic project — a task, a showcase, or a share preview.");
      return;
    }
    setSaving(true);
    setError(null);
    setFreezeRejections([]);
    try {
      await run();
    } catch (err) {
      if (err instanceof FreezeRejectedError) {
        setFreezeRejections(err.rejections);
        setError(err.message);
      } else setError(err instanceof Error ? err.message : "Couldn't save this project");
    } finally {
      setSaving(false);
    }
  }

  return {
    editing,
    hasLink,
    currentMedia,
    fields: { link, title, description, category, tags, models },
    setLink,
    setTitle,
    setDescription,
    setCategory: chooseCategory,
    setTags,
    setModels: chooseModels,
    detecting,
    categoryOptions,
    cover,
    motion,
    saving,
    error,
    freezeRejections,
    canSubmit,
    submit,
  };
}
