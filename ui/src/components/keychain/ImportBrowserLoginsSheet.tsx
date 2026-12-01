import { FileUpIcon, InfoIcon } from "lucide-react";
import { useRef, useState } from "react";
import {
  type BrowserLoginImportResult,
  browserImportError,
  browserLoginErrorMessage,
  importBrowserLogins,
} from "@/api/browser";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import { BROWSER_LOGIN_IMPORT_LIMITS } from "@/lib/browser-contract";

const BROWSER_IMPORT_COPY = {
  title: "Upload cookies file",
  formats:
    "Export cookies from your own browser with an extension like Cookie-Editor or EditThisCookie (JSON), or use a cookies.txt file (Netscape format).",
  privacy: "Cookies are stored encrypted and are never shown to your agent.",
  google: "Google sign-ins can't be imported. Sign in to Google directly in the browser.",
  tooBig: "That file is over 1 MB. Export only the sites you need.",
  failed: "We couldn't read that file. Check it is a Cookie-Editor JSON or cookies.txt export.",
} as const;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "Imported 3 logins (42 cookies)" — one login per site. */
export function importedLine(result: Pick<BrowserLoginImportResult, "logins" | "importedCookies">): string {
  return `Imported ${plural(result.logins.length, "login", "logins")} (${plural(result.importedCookies, "cookie", "cookies")})`;
}

/** What the import left out and why, or null when it kept everything. */
export function skippedLine(result: Pick<BrowserLoginImportResult, "googleSkipped" | "expiredSkipped">): string | null {
  const parts = [
    ...(result.googleSkipped > 0 ? [`${plural(result.googleSkipped, "Google cookie", "Google cookies")}`] : []),
    ...(result.expiredSkipped > 0 ? [`${plural(result.expiredSkipped, "expired cookie", "expired cookies")}`] : []),
  ];
  return parts.length > 0 ? `Skipped ${parts.join(" and ")}.` : null;
}

/** Imports sign-ins from a cookie file into the person's own Keychain (Just me). */
export function ImportBrowserLoginsSheet({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result: BrowserLoginImportResult) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BrowserLoginImportResult | null>(null);

  const reset = () => {
    setError(null);
    setResult(null);
  };
  // However the sheet closes, it opens fresh next time.
  const close = () => {
    reset();
    onOpenChange(false);
  };

  const upload = async (file: File) => {
    reset();
    if (file.size > BROWSER_LOGIN_IMPORT_LIMITS.maxBodyBytes) {
      setError(BROWSER_IMPORT_COPY.tooBig);
      return;
    }
    setBusy(true);
    try {
      const imported = await importBrowserLogins(await file.text());
      setResult(imported);
      onImported(imported);
    } catch (caught) {
      // A file the server could not read says which row and why; a full Keychain says how many it keeps.
      setError(browserImportError(caught) ?? browserLoginErrorMessage(caught, BROWSER_IMPORT_COPY.failed));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{BROWSER_IMPORT_COPY.title}</DialogTitle>
          <DialogDescription>{BROWSER_IMPORT_COPY.formats}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Alert>
            <InfoIcon />
            <AlertDescription>{BROWSER_IMPORT_COPY.google}</AlertDescription>
          </Alert>
          <p className="text-xs leading-5 text-muted-foreground">{BROWSER_IMPORT_COPY.privacy}</p>
          <input
            ref={inputRef}
            type="file"
            accept=".json,.txt,application/json,text/plain"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void upload(file);
            }}
          />
          {result && (
            <Alert>
              <AlertTitle>{importedLine(result)}</AlertTitle>
              {/* The Google note sits right above; the result only counts what it skipped. */}
              {skippedLine(result) && <AlertDescription>{skippedLine(result)}</AlertDescription>}
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertTitle>{error}</AlertTitle>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {result ? "Done" : "Cancel"}
          </Button>
          <Button disabled={busy} onClick={() => inputRef.current?.click()}>
            <FileUpIcon />
            {busy ? "Uploading…" : result ? "Upload another" : "Choose file…"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
