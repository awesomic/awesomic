import { toast } from "sonner";
import { copyWithToast } from "@/components/shared/copy-toast";
import { siteLinkLabel } from "@/lib/site-link-label";

/** Long enough to read a domain and act on it, short enough to leave on its own. */
const PUBLISHED_TOAST_DURATION_MS = 12_000;

export async function copySiteLink(url: string): Promise<void> {
  await copyWithToast(url, "Link copied");
}

/**
 * Publishing used to report `Published to <url>` as flat toast text, so the live link
 * was readable for a few seconds and reachable from nowhere: the publish dialog closes
 * on success and the only durable copy sits behind Settings -> Publishing. The URL is a
 * real anchor here so the document-level handler installed in `main.tsx` routes it to
 * the system browser inside the desktop shell, the same path the Live link Open button
 * takes, while the browser keeps the plain `target="_blank"` open.
 */
export function showSitePublishedToast(publishedUrl: string | null): void {
  if (!publishedUrl) {
    toast.success("Published");
    return;
  }
  toast.success("Published", {
    duration: PUBLISHED_TOAST_DURATION_MS,
    // Widened from the phone breakpoint up only: sonner already sizes itself to the
    // viewport on mobile, and a fixed width there would overflow a narrow screen.
    className: "sm:w-104!",
    description: (
      <a
        href={publishedUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="break-words underline underline-offset-2"
      >
        {siteLinkLabel(publishedUrl)}
      </a>
    ),
    action: { label: "Copy link", onClick: () => void copySiteLink(publishedUrl) },
  });
}
