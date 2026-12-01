import { CommandItem } from "@/components/ui";
import { useVideoStudioEnabled } from "../../lib/video-studio-availability";

/** Video Studio lives under Explore in the two-level navigation, so ⌘K reaches it from there too, while an admin has it on. */
export function VideoStudioPaletteItem({ onNavigate }: { onNavigate: (path: string) => void }) {
  if (!useVideoStudioEnabled()) return null;
  return <CommandItem onSelect={() => onNavigate("/video-studio")}>Video Studio</CommandItem>;
}
