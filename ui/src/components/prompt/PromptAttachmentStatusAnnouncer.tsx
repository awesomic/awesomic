import { useEffect, useMemo, useRef, useState } from "react";
import type { PromptAttachmentDraft } from "./ImageAttachmentControl";
import type { PromptAttachmentUploadState } from "./use-prompt-attachment-uploads";

interface PromptAttachmentStatusAnnouncerProps {
  drafts: PromptAttachmentDraft[];
  uploadStates: Record<string, PromptAttachmentUploadState>;
}

interface AttachmentAnnouncementState {
  name: string;
  typeLabel: "File" | "Image";
  status: PromptAttachmentUploadState;
}

function attachmentName(draft: PromptAttachmentDraft): string {
  return draft.file?.name ?? draft.existing?.name ?? "file";
}

function attachmentTypeLabel(draft: PromptAttachmentDraft): "File" | "Image" {
  return draft.previewUrl || draft.file?.type.startsWith("image/") || draft.existing?.isImage ? "Image" : "File";
}

function announcementState(
  draft: PromptAttachmentDraft,
  uploadStates: Record<string, PromptAttachmentUploadState>,
): AttachmentAnnouncementState {
  return {
    name: attachmentName(draft),
    typeLabel: attachmentTypeLabel(draft),
    status: uploadStates[draft.id] ?? { status: draft.deferred ? "deferred" : "ready" },
  };
}

function nonErrorMessage(state: AttachmentAnnouncementState): string | null {
  switch (state.status.status) {
    case "deferred":
      return `${state.typeLabel} attachment ${state.name} is waiting to upload.`;
    case "uploading":
      return `${state.typeLabel} attachment ${state.name} is uploading.`;
    case "ready":
      return `${state.typeLabel} attachment ${state.name} is ready.`;
    case "error":
      return null;
  }
}

function stateSignature(state: AttachmentAnnouncementState): string {
  return state.status.status === "error" ? `${state.status.status}:${state.status.error}` : state.status.status;
}

export function PromptAttachmentStatusAnnouncer({ drafts, uploadStates }: PromptAttachmentStatusAnnouncerProps) {
  const previousRef = useRef(new Map<string, AttachmentAnnouncementState>());
  const [politeAnnouncement, setPoliteAnnouncement] = useState("");
  const current = useMemo(
    () => new Map(drafts.map((draft) => [draft.id, announcementState(draft, uploadStates)] as const)),
    [drafts, uploadStates],
  );

  useEffect(() => {
    const messages = new Set<string>();
    let transitioned = false;
    for (const [id, state] of current) {
      const previous = previousRef.current.get(id);
      if (!previous || stateSignature(previous) !== stateSignature(state)) {
        transitioned = true;
        const message = nonErrorMessage(state);
        if (message) messages.add(message);
      }
    }
    for (const [id, state] of previousRef.current) {
      if (!current.has(id)) {
        transitioned = true;
        messages.add(`${state.typeLabel} attachment ${state.name} was removed.`);
      }
    }
    if (messages.size > 0) setPoliteAnnouncement([...messages].join(" "));
    else if (transitioned) setPoliteAnnouncement("");
    previousRef.current = current;
  }, [current]);

  const alertAnnouncement = [...current.values()]
    .filter(
      (
        state,
      ): state is AttachmentAnnouncementState & { status: Extract<PromptAttachmentUploadState, { status: "error" }> } =>
        state.status.status === "error",
    )
    // Most reasons are full sentences already; do not read them out with "..".
    .map(
      (state) =>
        `${state.typeLabel} attachment ${state.name} upload failed: ${state.status.error.replace(/[.!?]$/, "")}.`,
    )
    .filter((message, index, messages) => messages.indexOf(message) === index)
    .join(" ");

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {politeAnnouncement}
      </span>
      {alertAnnouncement ? (
        <span className="sr-only" role="alert" aria-atomic="true">
          {alertAnnouncement}
        </span>
      ) : null}
    </>
  );
}
