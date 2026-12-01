export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export const MAX_UPLOAD_LABEL = "2 GB";

/**
 * A file over the upload ceiling, refused in the browser before any byte is sent. Typed so the
 * failure report can read it as a size refusal; its `message` is the sentence the user reads.
 */
export class UploadOverLimitError extends Error {
  constructor(fileName: string) {
    super(`"${fileName}" is too large. The maximum upload size is ${MAX_UPLOAD_LABEL}.`);
    this.name = "UploadOverLimitError";
  }
}

export function assertUploadWithinLimit(file: File): void {
  if (file.size > MAX_UPLOAD_BYTES) throw new UploadOverLimitError(file.name);
}
