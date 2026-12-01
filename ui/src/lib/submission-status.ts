import type { GalleryItem } from "@/api/gallery";

interface SubmissionStatus {
  label: string;
  variant: "success" | "warning" | "destructive";
  published: boolean;
}

export function submissionStatus(item: Pick<GalleryItem, "status" | "isPublished">): SubmissionStatus {
  if (item.status === "approved" && item.isPublished)
    return { label: "Published", variant: "success", published: true };
  if (item.status === "rejected") return { label: "Needs changes", variant: "destructive", published: false };
  return { label: "Pending review", variant: "warning", published: false };
}
