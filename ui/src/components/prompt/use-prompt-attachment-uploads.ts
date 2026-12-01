import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PromptAttachment } from "../../api/agent-session";
import { deleteFile, type ProjectFile } from "../../api/files";
import { describeProjectFilesError, UploadTooLargeError } from "../../lib/project-files-errors";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE, uploadFileToProject } from "../../lib/upload-file";
import {
  type StoredPromptUpload,
  taskIdFromComposerAttachmentKey,
  useComposerAttachmentDraftsStore,
} from "../../stores/composer-attachment-drafts-store";
import type { PromptAttachmentDraft } from "./ImageAttachmentControl";
import { reportAttachmentsWithoutProject, reportAttachmentUploadFailure } from "./prompt-attachment-upload-report";
import { UPLOAD_CONCURRENCY } from "./prompt-attachments";

export type PromptAttachmentUploadState =
  | { status: "deferred" }
  | { status: "uploading" }
  | { status: "ready" }
  | { status: "error"; error: string; retryable?: boolean };

/**
 * Where a composer's uploads land. `chat_attachment` (the default) stages them
 * for an agent turn; `project_file` uploads plain project files that show in
 * Files straight away (people group chats, which have no staging turn);
 * `private_chat_file` uploads files only the members of a direct message can
 * read, and the upload target is then that DM's id, not a project's.
 */
export type PromptAttachmentUploadPurpose = "chat_attachment" | "project_file" | "private_chat_file";

function uploadPurposeOption(
  purpose: PromptAttachmentUploadPurpose,
  target: string,
): {
  purpose?: typeof CHAT_ATTACHMENT_UPLOAD_PURPOSE;
  privateChatId?: string;
} {
  switch (purpose) {
    case "chat_attachment":
      return { purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE };
    case "project_file":
      return {};
    case "private_chat_file":
      return { privateChatId: target };
  }
}

type UploadProjectFile = (
  projectId: string,
  file: File,
  options?: { purpose?: typeof CHAT_ATTACHMENT_UPLOAD_PURPOSE; privateChatId?: string; signal?: AbortSignal },
) => Promise<ProjectFile>;

interface InternalUploadState {
  projectId: string;
  file: File;
  maskFile: File | null;
  view: PromptAttachmentUploadState;
  attachment?: PromptAttachment;
}

type UploadOutcome = { ok: true; attachment: PromptAttachment | null } | { ok: false; error: unknown };

/**
 * One attempt to upload one draft. Jobs live at module level, owned by a scope
 * (the composer's attachment key, or a private per-composer scope), not by the
 * component that started them: a composer that is hidden, or unmounts and
 * comes back, finds its draft's upload still running and joins it instead of
 * starting a second one.
 */
interface UploadJob {
  /** The composer's attachment key: the scope its jobs run in and the key its results are filed under. */
  scope: string;
  id: string;
  projectId: string;
  draft: PromptAttachmentDraft;
  purpose: PromptAttachmentUploadPurpose;
  controller: AbortController;
  outcome: Promise<UploadOutcome>;
  settle: (outcome: UploadOutcome) => void;
}

interface UsePromptAttachmentUploadsResult {
  uploadStates: Record<string, PromptAttachmentUploadState>;
  uploadedAttachments: PromptAttachment[] | null;
  uploading: boolean;
  uploadError: string | null;
  retryUpload: (id: string) => Promise<void>;
  discardUpload: (id: string) => Promise<void>;
  hasDeferredUploads: boolean;
  prepareDeferredUploads: () => Promise<PromptAttachment[]>;
}

/**
 * The rejection reaching this queue is the Error thrown by
 * `uploadPromptAttachmentDraft`, whose message is already the user-facing
 * text. A non-Error rejection still has to be described.
 */
function uploadStateErrorText(error: unknown): string {
  return error instanceof Error ? error.message : describeProjectFilesError(error);
}

export const ILLUSTRATOR_NOT_PDF_COMPATIBLE_MESSAGE =
  "This Illustrator file can't be read. Save it with 'Create PDF Compatible File' on, or export it to PDF, SVG or PNG, and attach that.";

const UNSUPPORTED_FILE_TYPE_MESSAGE =
  "This file type isn't supported. Export it to PDF, PNG, JPG or SVG, and attach that.";

/** An upload the server refused for what the file is: sending it again cannot succeed. */
class PromptAttachmentUploadError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "PromptAttachmentUploadError";
    this.retryable = retryable;
  }
}

function failureCode(error: unknown): string {
  const body = (error as { body?: unknown } | null)?.body;
  const bodyError = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (typeof bodyError === "string") return bodyError;
  return error instanceof Error ? error.message : "";
}

/**
 * The user-facing reason an attachment failed, and whether Retry can help.
 * A refused type (415, an `.ai` that is not PDF-compatible, an unsafe SVG) is
 * final: the same bytes will be refused again, so the composer offers Remove,
 * not Retry.
 */
export function describeAttachmentUploadFailure(
  fileName: string,
  error: unknown,
): { message: string; retryable: boolean } {
  // The transport already normalised an over-limit refusal into a message that
  // explains itself and names what to do next, so it is not buried behind a
  // filename prefix.
  // The same bytes are refused again, so it offers Remove, not Retry.
  if (error instanceof UploadTooLargeError) return { message: error.message, retryable: false };
  const code = failureCode(error);
  // Wire code from worker `ILLUSTRATOR_NOT_PDF_COMPATIBLE` (files-helpers.ts); a worker test pins this literal.
  if (code === "illustrator_not_pdf_compatible") {
    return { message: ILLUSTRATOR_NOT_PDF_COMPATIBLE_MESSAGE, retryable: false };
  }
  if (
    (error as { status?: unknown } | null)?.status === 415 ||
    code === "unsupported_media_type" ||
    code.startsWith("unsupported_file_type")
  ) {
    return { message: `${fileName} can't be attached. ${UNSUPPORTED_FILE_TYPE_MESSAGE}`, retryable: false };
  }
  return {
    message: `Upload failed for ${fileName}: ${describeProjectFilesError(error)}`,
    retryable: !code.startsWith("invalid_svg"),
  };
}

function uploadFailure(fileName: string, error: unknown): PromptAttachmentUploadError {
  const { message, retryable } = describeAttachmentUploadFailure(fileName, error);
  return new PromptAttachmentUploadError(message, retryable);
}

/**
 * Files one Sentry event for an attachment that did not upload (issue #5038). A cancel the
 * composer asked for (the draft was removed or retried) is not a failure and is not reported.
 */
function existingAttachment(draft: PromptAttachmentDraft): PromptAttachment | null {
  if (!draft.existing) return null;
  return {
    type: draft.existing.isImage ? "image" : "file",
    fileId: draft.existing.fileId,
    name: draft.existing.name,
    mimeType: draft.existing.mimeType,
  };
}

export async function uploadPromptAttachmentDraft(
  projectId: string,
  draft: PromptAttachmentDraft,
  uploadProjectFile: UploadProjectFile = uploadFileToProject,
  signal?: AbortSignal,
  purpose: PromptAttachmentUploadPurpose = "chat_attachment",
  taskId: string | null = null,
): Promise<PromptAttachment | null> {
  const existing = existingAttachment(draft);
  if (existing) return existing;
  if (!draft.file) return null;
  const reportContext = { projectId, taskId, purpose, ...(signal ? { signal } : {}) };

  let uploaded: ProjectFile;
  try {
    uploaded = await uploadProjectFile(projectId, draft.file, {
      ...uploadPurposeOption(purpose, projectId),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    reportAttachmentUploadFailure(draft.file, error, reportContext);
    throw uploadFailure(draft.file.name, error);
  }

  let uploadedMask: ProjectFile | null = null;
  if (draft.maskFile) {
    try {
      uploadedMask = await uploadProjectFile(projectId, draft.maskFile, {
        ...uploadPurposeOption(purpose, projectId),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      reportAttachmentUploadFailure(draft.maskFile, error, reportContext);
      await deleteFile(uploaded.id).catch(() => undefined);
      throw uploadFailure(draft.maskFile.name, error);
    }
  }

  const isImage = uploaded.mimeType?.startsWith("image/") ?? draft.file.type.startsWith("image/");
  return {
    type: isImage ? "image" : "file",
    fileId: uploaded.id,
    name: uploaded.name,
    mimeType: uploaded.mimeType,
    ...(isImage && uploadedMask
      ? {
          mask: {
            fileId: uploadedMask.id,
            name: uploadedMask.name,
            mimeType: uploadedMask.mimeType,
          },
        }
      : {}),
  };
}

const EMPTY_UPLOADS: Readonly<Record<string, StoredPromptUpload>> = Object.freeze({});

/** Bounded across every composer, so a large batch neither crawls nor floods the connection. */
const uploadQueue: UploadJob[] = [];
let activeUploads = 0;
/** The current job per draft, per scope. */
const jobsByScope = new Map<string, Map<string, UploadJob>>();
/**
 * Source and mask uploads per draft, so adding or retrying a mask never
 * uploads the source twice. Keyed by scope, project and draft.
 */
const fileUploads = new Map<string, WeakMap<File, Promise<ProjectFile>>>();

function fileUploadsKey(scope: string, projectId: string, draftId: string): string {
  return `${scope}\u0000${projectId}\u0000${draftId}`;
}

function scopeJobs(scope: string): Map<string, UploadJob> {
  let jobs = jobsByScope.get(scope);
  if (!jobs) {
    jobs = new Map();
    jobsByScope.set(scope, jobs);
  }
  return jobs;
}

function isCurrentJob(job: UploadJob): boolean {
  return jobsByScope.get(job.scope)?.get(job.id) === job;
}

function cachedUpload(
  scope: string,
  draftId: string,
  targetProjectId: string,
  file: File,
  options?: { purpose?: typeof CHAT_ATTACHMENT_UPLOAD_PURPOSE; signal?: AbortSignal },
): Promise<ProjectFile> {
  const cacheKey = fileUploadsKey(scope, targetProjectId, draftId);
  let projectUploads = fileUploads.get(cacheKey);
  if (!projectUploads) {
    projectUploads = new WeakMap<File, Promise<ProjectFile>>();
    fileUploads.set(cacheKey, projectUploads);
  }
  const cached = projectUploads.get(file);
  if (cached) return cached;
  const upload = uploadFileToProject(targetProjectId, file, options);
  projectUploads.set(file, upload);
  // Keep successful source uploads cached so adding/retrying a mask never
  // uploads the source twice. Failed promises evict themselves so Retry can
  // start only the failed file again.
  void upload.catch(() => {
    if (projectUploads.get(file) === upload) projectUploads.delete(file);
  });
  return upload;
}

function createJob(
  scope: string,
  projectId: string,
  draft: PromptAttachmentDraft,
  purpose: PromptAttachmentUploadPurpose,
): UploadJob {
  let settle!: (outcome: UploadOutcome) => void;
  const outcome = new Promise<UploadOutcome>((resolve) => {
    settle = resolve;
  });
  return { scope, id: draft.id, projectId, draft, purpose, controller: new AbortController(), outcome, settle };
}

function pumpUploads(): void {
  while (activeUploads < UPLOAD_CONCURRENCY) {
    const job = uploadQueue.shift();
    if (!job) return;
    if (!isCurrentJob(job) || job.controller.signal.aborted) {
      job.settle({ ok: false, error: new Error("Upload cancelled.") });
      continue;
    }
    activeUploads += 1;
    void uploadPromptAttachmentDraft(
      job.projectId,
      job.draft,
      (targetProjectId, file, options) => cachedUpload(job.scope, job.id, targetProjectId, file, options),
      job.controller.signal,
      job.purpose,
      taskIdFromComposerAttachmentKey(job.scope),
    )
      .then((attachment) => {
        // Filed by key, not through the component: the composer that started
        // this upload may be hidden or gone by now. The store keeps the result
        // only while the very same draft is still attached.
        if (attachment && job.draft.file) {
          useComposerAttachmentDraftsStore.getState().recordUpload(job.scope, job.id, {
            projectId: job.projectId,
            file: job.draft.file,
            maskFile: job.draft.maskFile ?? null,
            attachment,
          });
        }
        job.settle({ ok: true, attachment });
      })
      .catch((error: unknown) => {
        // A failed attempt leaves nothing on the server this job may reuse:
        // when the mask upload fails, the compensation deletes the source it
        // had already uploaded. Keeping that source's resolved promise cached
        // would hand Retry the id of a file that no longer exists, so the
        // job's uploads are forgotten before a retry can read them.
        fileUploads.delete(fileUploadsKey(job.scope, job.projectId, job.id));
        job.settle({ ok: false, error });
      })
      .finally(() => {
        activeUploads = Math.max(0, activeUploads - 1);
        pumpUploads();
      });
  }
}

function forgetJob(job: UploadJob): void {
  job.controller.abort();
  const jobs = jobsByScope.get(job.scope);
  if (jobs?.get(job.id) === job) jobs.delete(job.id);
  if (jobs?.size === 0) jobsByScope.delete(job.scope);
}

/** Stops every upload filed under `scope` (an attachment key) whose composer is gone for good. */
export function abandonPromptAttachmentUploads(scope: string): void {
  const jobs = jobsByScope.get(scope);
  for (const job of jobs?.values() ?? []) {
    forgetJob(job);
    fileUploads.delete(fileUploadsKey(scope, job.projectId, job.id));
  }
  jobsByScope.delete(scope);
}

function matchesUpload(
  state: Pick<InternalUploadState, "projectId" | "file" | "maskFile"> | undefined,
  projectId: string | null | undefined,
  draft: PromptAttachmentDraft,
): boolean {
  return (
    state !== undefined &&
    state.projectId === projectId &&
    state.file === draft.file &&
    state.maskFile === (draft.maskFile ?? null)
  );
}

function jobMatches(job: UploadJob, projectId: string, draft: PromptAttachmentDraft): boolean {
  return (
    job.projectId === projectId &&
    job.draft.file === draft.file &&
    (job.draft.maskFile ?? null) === (draft.maskFile ?? null)
  );
}

/**
 * Starts project-file uploads as drafts enter the composer and retains the
 * resulting file ids for submit, with bounded concurrency across composers.
 *
 * Uploads run under the composer's attachment key (`scope`, from
 * useComposerAttachmentKey): finished ones are filed in the attachment drafts
 * store, and an upload outlives the composer: it keeps running while the
 * composer is hidden or unmounted and lands in the store, so the chat's
 * attachments are ready when it comes back. A chatless composer's uploads stop
 * when useReleaseComposerAttachments retires its key.
 */
export function usePromptAttachmentUploads(
  projectId: string | null | undefined,
  drafts: PromptAttachmentDraft[],
  scope: string,
  options: { purpose?: PromptAttachmentUploadPurpose } = {},
): UsePromptAttachmentUploadsResult {
  const purpose = options.purpose ?? "chat_attachment";
  const [states, setStates] = useState<Record<string, InternalUploadState>>({});
  const stored = useComposerAttachmentDraftsStore((state) => state.entries[scope]?.uploads ?? EMPTY_UPLOADS);
  // What this composer saw itself, joined with what the store holds for the
  // chat: an upload that finished while the composer was away counts as ready.
  const effective = useMemo<Record<string, InternalUploadState>>(() => {
    const merged = { ...states };
    for (const [id, upload] of Object.entries(stored)) {
      const local = merged[id];
      if (
        !local ||
        matchesUpload(local, upload.projectId, { id, file: upload.file, maskFile: upload.maskFile, previewUrl: null })
      ) {
        merged[id] = { ...upload, view: { status: "ready" } };
      }
    }
    return merged;
  }, [states, stored]);
  const statesRef = useRef<Record<string, InternalUploadState>>({});
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const listenedRef = useRef(new WeakSet<UploadJob>());

  useEffect(() => {
    statesRef.current = effective;
  }, [effective]);

  const listen = useCallback((job: UploadJob): void => {
    if (listenedRef.current.has(job)) return;
    listenedRef.current.add(job);
    void job.outcome.then((outcome) => {
      if (!isCurrentJob(job) || !job.draft.file) return;
      const base = { projectId: job.projectId, file: job.draft.file, maskFile: job.draft.maskFile ?? null };
      if (outcome.ok) {
        const { attachment } = outcome;
        if (!attachment) return;
        setStates((current) => ({ ...current, [job.id]: { ...base, view: { status: "ready" }, attachment } }));
        return;
      }
      setStates((current) => ({
        ...current,
        [job.id]: {
          ...base,
          view: {
            status: "error",
            error: uploadStateErrorText(outcome.error),
            ...(outcome.error instanceof PromptAttachmentUploadError && !outcome.error.retryable
              ? { retryable: false }
              : {}),
          },
        },
      }));
    });
  }, []);

  useEffect(() => {
    const liveIds = new Set(drafts.map((draft) => draft.id));
    // A draft no longer in the composer was removed: stop its upload.
    for (const [id, job] of jobsByScope.get(scope) ?? []) {
      if (liveIds.has(id)) continue;
      forgetJob(job);
      fileUploads.delete(fileUploadsKey(scope, job.projectId, id));
    }
    setStates((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([id]) => liveIds.has(id)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });

    if (!projectId) return;
    for (const draft of drafts) {
      if (draft.existing || draft.deferred || !draft.file) continue;
      const current = effective[draft.id];
      if (matchesUpload(current, projectId, draft) && current?.view.status === "ready") continue;
      const currentJob = jobsByScope.get(scope)?.get(draft.id);
      if (currentJob && jobMatches(currentJob, projectId, draft)) {
        // The upload is already running, or has failed and waits for Retry:
        // join it rather than start another.
        listen(currentJob);
        if (!current) {
          setStates((currentStates) => ({
            ...currentStates,
            [draft.id]: {
              projectId,
              file: draft.file as File,
              maskFile: draft.maskFile ?? null,
              view: { status: "uploading" },
            },
          }));
        }
        continue;
      }

      if (currentJob) {
        forgetJob(currentJob);
        if (currentJob.projectId !== projectId) {
          fileUploads.delete(fileUploadsKey(scope, currentJob.projectId, draft.id));
        }
      }
      const job = createJob(scope, projectId, draft, purpose);
      scopeJobs(scope).set(draft.id, job);
      uploadQueue.push(job);
      listen(job);
      setStates((currentStates) => ({
        ...currentStates,
        [draft.id]: {
          projectId,
          file: draft.file as File,
          maskFile: draft.maskFile ?? null,
          view: { status: "uploading" },
        },
      }));
    }
    pumpUploads();
  }, [drafts, projectId, effective, scope, listen, purpose]);

  const retryUpload = useCallback(
    async (id: string): Promise<void> => {
      const draft = drafts.find((item) => item.id === id);
      if (!draft?.file || !projectId) return;
      const job = jobsByScope.get(scope)?.get(id);
      job?.controller.abort();
      // Wait for BOTH files this attempt may still have in flight. Awaiting only
      // the source lets a mask that resolves later survive the job's removal: the
      // generation guard then drops its result and nothing ever deletes the file
      // it uploaded.
      const pending = fileUploads.get(fileUploadsKey(scope, projectId, id));
      await Promise.all(
        [draft.file, draft.maskFile]
          .filter((file): file is File => file !== null && file !== undefined)
          .map((file) => pending?.get(file)?.catch(() => undefined)),
      );
      if (job) forgetJob(job);
      setStates((current) => {
        const { [id]: _removed, ...rest } = current;
        return rest;
      });
    },
    [drafts, projectId, scope],
  );

  const discardUpload = useCallback(async (id: string): Promise<void> => {
    const currentScope = scopeRef.current;
    const job = jobsByScope.get(currentScope)?.get(id);
    job?.controller.abort();
    // An aborted transfer can still land: the transport reconciles a cancelled
    // attempt against the server and may return a file that was created anyway.
    // Reading statesRef straight after abort() would miss exactly that file, so
    // wait for whatever this attempt still has in flight and delete the ids it
    // actually produced, not the ones already visible.
    const pending = job ? fileUploads.get(fileUploadsKey(currentScope, job.projectId, id)) : undefined;
    const lateFiles = job
      ? await Promise.all(
          [job.draft.file, job.draft.maskFile]
            .filter((file): file is File => file !== null && file !== undefined)
            .map((file) => pending?.get(file)?.catch(() => undefined)),
        )
      : [];

    const current = statesRef.current[id];
    const isExisting = current?.file.name.startsWith("existing:") ?? Boolean(job?.draft.existing);
    if (isExisting) return;

    const ids = new Set<string>();
    if (current?.attachment) {
      ids.add(current.attachment.fileId);
      if (current.attachment.type === "image" && current.attachment.mask) {
        ids.add(current.attachment.mask.fileId);
      }
    }
    for (const file of lateFiles) if (file) ids.add(file.id);
    if (ids.size === 0) return;
    await Promise.all([...ids].map((fileId) => deleteFile(fileId))).catch(() => undefined);
  }, []);

  const uploadStates = useMemo<Record<string, PromptAttachmentUploadState>>(() => {
    const views: Record<string, PromptAttachmentUploadState> = {};
    for (const draft of drafts) {
      if (draft.existing) {
        views[draft.id] = { status: "ready" };
        continue;
      }
      if (draft.deferred) {
        const current = effective[draft.id];
        views[draft.id] =
          current && matchesUpload(current, projectId, draft) && current.view.status === "ready"
            ? current.view
            : { status: "deferred" };
        continue;
      }
      if (!draft.file) continue;
      if (!projectId) {
        views[draft.id] = { status: "error", error: "Choose a project before adding files." };
        continue;
      }
      const current = effective[draft.id];
      views[draft.id] = current && matchesUpload(current, projectId, draft) ? current.view : { status: "uploading" };
    }
    return views;
  }, [drafts, projectId, effective]);

  const uploadedAttachments = useMemo<PromptAttachment[] | null>(() => {
    const resolved: PromptAttachment[] = [];
    for (const draft of drafts) {
      const existing = existingAttachment(draft);
      if (existing) {
        resolved.push(existing);
        continue;
      }
      if (!draft.file) continue;
      if (draft.deferred) return null;
      const current = effective[draft.id];
      if (
        !projectId ||
        !matchesUpload(current, projectId, draft) ||
        current?.view.status !== "ready" ||
        !current.attachment
      ) {
        return null;
      }
      resolved.push(current.attachment);
    }
    return resolved;
  }, [drafts, projectId, effective]);

  const uploading = Object.values(uploadStates).some((state) => state.status === "uploading");
  const uploadError =
    Object.values(uploadStates).find(
      (state): state is Extract<PromptAttachmentUploadState, { status: "error" }> => state.status === "error",
    )?.error ?? null;

  const hasDeferredUploads = drafts.some((draft) => draft.deferred && Boolean(draft.file));

  const prepareDeferredUploads = useCallback(async (): Promise<PromptAttachment[]> => {
    const resolved = new Map<string, PromptAttachment>();
    for (const draft of drafts) {
      const existing = existingAttachment(draft);
      if (existing) resolved.set(draft.id, existing);
      const current = statesRef.current[draft.id];
      if (
        current &&
        matchesUpload(current, projectId, draft) &&
        current.view.status === "ready" &&
        current.attachment
      ) {
        resolved.set(draft.id, current.attachment);
      }
    }

    if (!projectId && drafts.some((draft) => draft.file && !resolved.has(draft.id))) {
      reportAttachmentsWithoutProject(
        drafts.flatMap((draft) => (draft.file && !resolved.has(draft.id) ? [draft.file] : [])),
        taskIdFromComposerAttachmentKey(scope),
      );
      throw new Error("Choose a project before adding files.");
    }

    const pending = drafts.filter((draft) => draft.file && !resolved.has(draft.id));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const draft = pending[cursor];
        cursor += 1;
        if (!draft?.file || !projectId) continue;
        const attachment = await uploadPromptAttachmentDraft(
          projectId,
          draft,
          (targetProjectId, file, options) => cachedUpload(scope, draft.id, targetProjectId, file, options),
          undefined,
          purpose,
          taskIdFromComposerAttachmentKey(scope),
        );
        if (!attachment) throw new Error(`Attachment ${draft.id} could not be resolved.`);
        resolved.set(draft.id, attachment);
        const nextState: InternalUploadState = {
          projectId,
          file: draft.file,
          maskFile: draft.maskFile ?? null,
          view: { status: "ready" },
          attachment,
        };
        statesRef.current = { ...statesRef.current, [draft.id]: nextState };
        useComposerAttachmentDraftsStore.getState().recordUpload(scope, draft.id, {
          projectId,
          file: draft.file,
          maskFile: draft.maskFile ?? null,
          attachment,
        });
        setStates((current) => ({ ...current, [draft.id]: nextState }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, () => worker()));

    return drafts.map((draft) => {
      const attachment = resolved.get(draft.id);
      if (!attachment) throw new Error(`Attachment ${draft.id} could not be resolved.`);
      return attachment;
    });
  }, [drafts, projectId, scope, purpose]);

  return {
    uploadStates,
    uploadedAttachments,
    uploading,
    uploadError,
    retryUpload,
    discardUpload,
    hasDeferredUploads,
    prepareDeferredUploads,
  };
}
