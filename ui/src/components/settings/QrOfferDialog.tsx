import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  useIsMobile,
} from "@/components/ui";
import { QrOfferFlow } from "./QrOfferFlow";

interface QrOfferDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Settings › "Show QR code": a sheet on phones, a dialog elsewhere. The flow restarts each time it opens. */
export function QrOfferDialog({ open, onOpenChange }: QrOfferDialogProps) {
  const mobile = useIsMobile();
  const [title, setTitle] = useState({ heading: "", description: "" });
  const flow = open ? <QrOfferFlow onTitle={setTitle} onClose={() => onOpenChange(false)} /> : null;
  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="pb-[max(1rem,var(--app-inset-bottom))]">
          <DrawerHeader>
            <DrawerTitle>{title.heading}</DrawerTitle>
            <DrawerDescription>{title.description}</DrawerDescription>
          </DrawerHeader>
          <div className="px-4 pb-2">{flow}</div>
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title.heading}</DialogTitle>
          <DialogDescription>{title.description}</DialogDescription>
        </DialogHeader>
        {flow}
      </DialogContent>
    </Dialog>
  );
}
