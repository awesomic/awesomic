export const PASTED_TEXT_ATTACHMENT_MIN_CHARACTERS = 4_000;
export const PASTED_TEXT_ATTACHMENT_MIME_TYPE = "text/plain;charset=utf-8";

export interface CreatePastedTextAttachmentFileOptions {
  now?: Date;
  existingFileNames?: Iterable<string>;
}

export function shouldConvertPastedTextToAttachment(text: string): boolean {
  return text.length >= PASTED_TEXT_ATTACHMENT_MIN_CHARACTERS;
}

export function createPastedTextAttachmentFile(
  text: string,
  options: CreatePastedTextAttachmentFileOptions = {},
): File {
  const now = options.now ?? new Date();
  const fileName = nextPastedTextAttachmentFileName(now, options.existingFileNames ?? []);
  return new File([text], fileName, {
    type: PASTED_TEXT_ATTACHMENT_MIME_TYPE,
    lastModified: now.getTime(),
  });
}

export function nextPastedTextAttachmentFileName(now: Date, existingFileNames: Iterable<string>): string {
  const timestamp = [
    `${now.getFullYear()}-${padDatePart(now.getMonth() + 1)}-${padDatePart(now.getDate())}`,
    `${padDatePart(now.getHours())}-${padDatePart(now.getMinutes())}-${padDatePart(now.getSeconds())}`,
  ].join("_");
  const stem = `pasted_text_${timestamp}`;
  const existing = new Set(existingFileNames);
  const baseName = `${stem}.txt`;
  if (!existing.has(baseName)) return baseName;

  let suffix = 2;
  while (existing.has(`${stem}_${suffix}.txt`)) suffix += 1;
  return `${stem}_${suffix}.txt`;
}

function padDatePart(value: number): string {
  return String(value).padStart(2, "0");
}
