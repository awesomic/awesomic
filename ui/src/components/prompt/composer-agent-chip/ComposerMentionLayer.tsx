import type { ReactElement } from "react";
import { ComposerMentionMenu } from "../ComposerMentionMenu";
import type { useComposerMentions } from "../use-composer-mentions";
/** Own the mention popover mount so the parent keeps only the composer layout. */
export function ComposerMentionLayer({
  mentions,
}: {
  mentions: ReturnType<typeof useComposerMentions>;
}): ReactElement | null {
  if (!mentions.menuOpen) return null;
  return (
    <ComposerMentionMenu
      listboxId={mentions.listboxId}
      suggestions={mentions.suggestions}
      activeIndex={mentions.navigation.activeIndex}
      onActiveIndexChange={mentions.navigation.setActiveIndex}
      onSelect={mentions.selectMention}
      onToggleModels={mentions.toggleModels}
      humanLabel={mentions.chatV1}
    />
  );
}
