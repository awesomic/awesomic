import { QrCode, ScanLine } from "lucide-react";
import { AUTH_SECONDARY_BUTTON_CLASS } from "@/components/auth/AuthForms";
import { Button } from "@/components/ui";
import { useQrScan } from "@/hooks/use-qr-scan";
import { QrSignInPanel } from "./QrSignInPanel";

/** Web sign-in page: a quiet "Sign in with QR code" link that swaps the card to the QR panel. */
export function QrWebSignInOption({ onOpen }: { onOpen: () => void }) {
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="mx-auto mt-4 flex !text-muted-foreground hover:!text-foreground"
      onClick={onOpen}
    >
      <QrCode aria-hidden="true" className="size-3.5" />
      Sign in with QR code
    </Button>
  );
}

/** The card body while signing in with a QR code: the panel plus the way back. */
export function QrWebSignInMode({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      <QrSignInPanel />
      <Button type="button" variant="ghost" className="min-h-11 text-muted-foreground" onClick={onClose}>
        Use email and password
      </Button>
    </div>
  );
}

/**
 * In the app: "Scan QR code" right under Sign in.
 * Renders nothing on a shell that cannot scan.
 */
export function QrNativeScanOption() {
  const scan = useQrScan();
  if (!scan) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="lg"
      className={AUTH_SECONDARY_BUTTON_CLASS}
      onClick={() => void scan()}
    >
      <ScanLine className="size-4" />
      Scan QR code
    </Button>
  );
}
