import type { ProjectFile } from "@/api/files";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";

interface FileDeleteDialogProps {
  file: ProjectFile | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function FileDeleteDialog({ file, busy, onClose, onConfirm }: FileDeleteDialogProps) {
  return (
    <Dialog open={Boolean(file)} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Delete file</DialogTitle>
          <DialogDescription>
            Delete <span className="font-medium text-foreground">{file?.name ?? "this file"}</span>? This can be undone
            for a short time.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button variant="destructive" onClick={onConfirm} disabled={busy}>
            {busy ? "Deleting..." : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
