import { Pencil } from "lucide-react";
import { useState } from "react";
import { AssistantMarkdown } from "@/components/chat/assistant-markdown";
import { Button, Textarea } from "@/components/ui";

// Save / Cancel are sized like the card's pills (status, assignee) so the card reads as one set of controls.
// `!` because the unlayered Mira button sizes win over plain utilities; phones keep Mira's touch size.
const DESCRIPTION_ACTION_CLASS = "rounded-md! not-phone:h-6! not-phone:px-2.5! not-phone:text-xs!";

export function TaskDescription({
  description,
  canEdit,
  busy,
  onSave,
}: {
  description: string | null;
  canEdit: boolean;
  busy: boolean;
  onSave: (value: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const startEditing = () => {
    setDraft(description ?? "");
    setEditing(true);
  };
  // A viewer has nothing to read or add when the task has no description.
  if (!description && !canEdit && !editing) return null;
  if (editing)
    return (
      <section aria-label="Task description" className="space-y-1.5">
        <Textarea
          aria-label="Description"
          autoFocus
          placeholder="Add a description…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="flex gap-1.5">
          <Button
            size="sm"
            className={DESCRIPTION_ACTION_CLASS}
            disabled={busy}
            onClick={() =>
              void onSave(draft).then((saved) => {
                if (saved) setEditing(false);
              })
            }
          >
            Save description
          </Button>
          <Button size="sm" variant="secondary" className={DESCRIPTION_ACTION_CLASS} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </section>
    );
  if (!description)
    return (
      <Button
        variant="ghost"
        size="xs"
        className="-ml-1.5 w-fit px-1.5 font-normal text-muted-foreground"
        onClick={startEditing}
      >
        Add a description…
      </Button>
    );
  const long = description.length > 160 || description.split("\n").length > 2;
  return (
    <section aria-label="Task description" className="group/description flex min-w-0 items-start gap-1">
      <div className="min-w-0 flex-1 text-xs text-muted-foreground">
        <div className={expanded ? "" : "line-clamp-2"}>
          <AssistantMarkdown text={description} sessionId={null} onFileClick={undefined} />
        </div>
        {long ? (
          <Button size="xs" variant="link" className="h-auto px-0 text-xs" onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show less" : "Show more"}
          </Button>
        ) : null}
      </div>
      {canEdit ? (
        <Button size="icon-xs" variant="ghost" className="shrink-0 text-muted-foreground" onClick={startEditing}>
          <Pencil />
          <span className="sr-only">Edit description</span>
        </Button>
      ) : null}
    </section>
  );
}
