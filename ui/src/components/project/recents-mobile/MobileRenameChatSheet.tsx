import { useEffect, useState } from "react";
import { Button, Drawer, DrawerContent, DrawerDescription, DrawerFooter, DrawerTitle, Input } from "@/components/ui";

export interface MobileRenameChatSheetProps {
  open: boolean;
  currentTitle: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (title: string) => void;
}

export function MobileRenameChatSheet({ open, currentTitle, onOpenChange, onSubmit }: MobileRenameChatSheetProps) {
  const [value, setValue] = useState(currentTitle);

  useEffect(() => {
    if (open) setValue(currentTitle);
  }, [open, currentTitle]);

  const trimmed = value.trim();
  const submit = () => {
    if (trimmed.length === 0 || trimmed === currentTitle) {
      onOpenChange(false);
      return;
    }
    onSubmit(trimmed);
    onOpenChange(false);
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} direction="bottom">
      <DrawerContent className="pb-[max(0.75rem,var(--app-inset-bottom))]">
        <div className="px-4 pb-2 pt-3">
          <DrawerTitle className="text-left text-sm font-medium">Rename chat</DrawerTitle>
          <DrawerDescription className="sr-only">Give this chat a new title</DrawerDescription>
        </div>
        <div className="px-4">
          <Input
            value={value}
            autoFocus
            aria-label="Chat title"
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              submit();
            }}
            className="h-12! text-base"
          />
        </div>
        <DrawerFooter className="flex-row gap-2 px-4">
          <Button variant="outline" className="h-12! flex-1" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button className="h-12! flex-1" disabled={trimmed.length === 0} onClick={submit}>
            Save
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
