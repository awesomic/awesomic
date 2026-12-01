import type { AccountDeletionPreview } from "@/api/auth";

type DeletedForever = AccountDeletionPreview["deletedForever"];

const COUNTER_LABELS: Record<Exclude<keyof DeletedForever, "projects">, string> = {
  privateChatCount: "private chats",
  fileCount: "files",
  artifactCount: "artifacts",
  publishedCopyCount: "published copies",
  commentCount: "comments",
  showcaseCount: "showcase items",
  videoCount: "videos",
  videoAssetCount: "video assets",
  videoCommentCount: "video comments",
  videoJobCount: "video jobs",
};

export function deletedLines(deletedForever: DeletedForever): string[] {
  return [
    ...deletedForever.projects.map((project) => project.name),
    ...Object.entries(COUNTER_LABELS)
      .map(([key, label]) => [deletedForever[key as keyof typeof COUNTER_LABELS], label] as const)
      .filter(([count]) => count > 0)
      .map(([count, label]) => `${count} ${label}`),
  ];
}
