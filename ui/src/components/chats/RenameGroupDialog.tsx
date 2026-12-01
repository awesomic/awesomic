import { useEffect, useState } from "react";
import { toast } from "sonner";
import { renameChat } from "../../api/chats";
import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input } from "../ui";

/** Any member renames a group for everyone; used by the chat header and the Recents row menu. */
export function RenameGroupDialog({
  chatId,
  title,
  open,
  onOpenChange,
  onRenamed,
}: {
  chatId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRenamed: () => void;
}) {
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) setDraft(title);
  }, [open, title]);
  const rename = async () => {
    if (!draft.trim() || saving) return;
    setSaving(true);
    try {
      await renameChat(chatId, draft.trim());
      onOpenChange(false);
      onRenamed();
    } catch {
      toast.error("Couldn’t rename this group. Try again.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rename group</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <Input
            autoFocus
            aria-label="Group name"
            value={draft}
            maxLength={80}
            onChange={(e) => setDraft(e.target.value)}
          />
          <DialogFooter>
            <Button type="submit" disabled={saving || !draft.trim()}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
