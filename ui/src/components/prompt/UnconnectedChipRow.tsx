import { BookOpen } from "lucide-react";
import type { ReactElement } from "react";
import type { ComposerExploreAttachment } from "../../stores/composer-attachment-store";
import { AppLogo } from "../apps/AppLogo";
import { Button, Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "../ui";

export function UnconnectedChipRow({
  attachment,
  onConnect,
}: {
  attachment: ComposerExploreAttachment;
  onConnect: (attachment: ComposerExploreAttachment) => void;
}): ReactElement {
  return (
    <Item variant="muted" size="sm">
      <ItemMedia>
        {attachment.kind === "skill" ? (
          <BookOpen className="size-4" />
        ) : (
          <AppLogo name={attachment.title} logoUrl={attachment.preview.url ?? ""} size="sm" />
        )}
      </ItemMedia>
      <ItemContent>
        <ItemTitle
          title={`${attachment.title} isn't connected yet`}
          aria-label={`${attachment.title} isn't connected yet`}
        >
          {attachment.title} isn't connected yet
        </ItemTitle>
      </ItemContent>
      <ItemActions>
        <Button type="button" size="sm" variant="outline" onClick={() => onConnect(attachment)}>
          Connect
        </Button>
      </ItemActions>
    </Item>
  );
}
