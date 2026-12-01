import type { ProjectFile } from "@/api/files";
import { isVideoProjectFile } from "./video-preview";

// `.ogg` stays with video-preview (a `<video>` element plays audio-only Ogg too).
const AUDIO_FILE_EXTENSION_RE = /\.(?:mp3|m4a|aac|wav|flac|oga|opus|weba)(?:$|[?#])/i;

export function isAudioMimeType(mimeType: string | null | undefined): boolean {
  return (mimeType ?? "").toLowerCase().split(";")[0]?.trim().startsWith("audio/") ?? false;
}

export function isAudioFileName(name: string | null | undefined): boolean {
  return AUDIO_FILE_EXTENSION_RE.test(name ?? "");
}

/**
 * An audio project file streams into a native player. Without this the Files
 * preview treats it as a document and downloads the whole file to build HTML,
 * which a song exceeds ("This preview is too large to load safely").
 */
export function isAudioProjectFile(file: Pick<ProjectFile, "mimeType" | "name">): boolean {
  return isAudioMimeType(file.mimeType) || isAudioFileName(file.name);
}

export type StreamedMediaKind = "video" | "audio";

/**
 * Which native player streams this file, or null for anything else. Video wins
 * a tie (`.ogg`, `video/*` with audio-only content) so both previews agree.
 */
export function streamedMediaKind(file: Pick<ProjectFile, "mimeType" | "name">): StreamedMediaKind | null {
  if (isVideoProjectFile(file)) return "video";
  if (isAudioProjectFile(file)) return "audio";
  return null;
}
