import type { ProjectFile } from "@/api/files";

const VIDEO_FILE_EXTENSION_RE = /\.(?:mp4|webm|mov|m4v|ogv|ogg|avi)(?:$|[?#])/i;

export function isVideoMimeType(mimeType: string | null | undefined): boolean {
  return (mimeType ?? "").toLowerCase().split(";")[0]?.trim().startsWith("video/") ?? false;
}

export function isVideoFileName(name: string | null | undefined): boolean {
  return VIDEO_FILE_EXTENSION_RE.test(name ?? "");
}

export function isVideoProjectFile(file: Pick<ProjectFile, "mimeType" | "name">): boolean {
  return isVideoMimeType(file.mimeType) || isVideoFileName(file.name);
}
