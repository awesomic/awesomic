import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import type { ConnectScope } from "@/api/connect-agents";
import { createConnectKey } from "@/api/connect-agents";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  useIsMobile,
} from "@/components/ui";
import { useClipboard } from "@/hooks/use-clipboard";
import { manualCopyHint } from "@/lib/clipboard";
import { HOSTING_COPY } from "@/lib/credits-name";
import type { ConnectClient } from "../connect-agent-guides";

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const KEY_CONFIRM_DELAY_MS = 1_500;
export function PersonalKeyDialog({
  client,
  onClose,
  onCreated,
}: {
  client: ConnectClient | null;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const mobile = useIsMobile();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ConnectScope[]>(["read"]);
  const [token, setToken] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canConfirm, setCanConfirm] = useState(false);
  const warningRef = useRef<HTMLHeadingElement>(null);
  const secretRef = useRef<HTMLElement>(null);
  const { copy, copied, manualCopy } = useClipboard();
  useEffect(() => {
    if (!client) return;
    setName(`${client} on ${DATE_FORMAT.format(new Date())}`);
    setScope(client === "Any MCP client" ? ["read"] : ["read", "chat"]);
    setToken(null);
    setCreating(false);
    setError(null);
    setCanConfirm(false);
  }, [client]);
  useEffect(() => {
    if (!token) return;
    warningRef.current?.focus();
    const timer = window.setTimeout(() => setCanConfirm(true), KEY_CONFIRM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [token]);
  const blockDismiss = (event: Event) => {
    if (token) event.preventDefault();
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const result = await createConnectKey({ label: name.trim(), scopes: scope });
      setToken(result.token);
      await onCreated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create this key.");
    } finally {
      setCreating(false);
    }
  };
  const confirm = () => {
    if (canConfirm) {
      setToken(null);
      onClose();
    }
  };
  const body = (
    <>
      {mobile ? (
        <DrawerHeader>
          <DrawerTitle>{token ? "Save your key" : "Create a personal key"}</DrawerTitle>
          <DrawerDescription>Use this key only in a client you trust.</DrawerDescription>
        </DrawerHeader>
      ) : (
        <DialogHeader>
          <DialogTitle>{token ? "Save your key" : "Create a personal key"}</DialogTitle>
          <DialogDescription>Use this key only in a client you trust.</DialogDescription>
        </DialogHeader>
      )}
      {token ? (
        <div className="space-y-4 px-4">
          <h3 ref={warningRef} tabIndex={-1} className="font-heading text-base font-semibold outline-none">
            Key created. Copy it now. We show it only once.
          </h3>
          <div aria-hidden="true" className="rounded-md border bg-muted p-3">
            <code ref={secretRef} tabIndex={-1} className="block break-all text-sm">
              {token}
            </code>
          </div>
          <Button type="button" variant="outline" onClick={() => void copy(token, secretRef.current)}>
            {copied ? "Copied" : "Copy key"}
          </Button>
          <p aria-live="polite" className="text-sm text-muted-foreground">
            {copied
              ? "Copied."
              : manualCopy
                ? `Couldn’t copy automatically. ${manualCopyHint()}`
                : canConfirm
                  ? "Lost it later? Create a new key."
                  : "Wait a moment before confirming so you can save the key."}
          </p>
        </div>
      ) : (
        <form id="create-connect-key" className="space-y-5 px-4" onSubmit={create}>
          <div className="space-y-2">
            <Label htmlFor="connect-key-name">Name</Label>
            <Input
              id="connect-key-name"
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Access</legend>
            <RadioGroup
              value={scope.includes("chat") ? "chat" : "read"}
              onValueChange={(value) => setScope(value === "chat" ? ["read", "chat"] : ["read"])}
            >
              <label className="flex items-start gap-3 rounded-md border p-3">
                <RadioGroupItem value="read" aria-label="Read only" />
                <span>
                  <span className="block text-sm font-medium">Read only</span>
                  <span className="block text-xs text-muted-foreground">See projects, files and chats.</span>
                </span>
              </label>
              <label className="flex items-start gap-3 rounded-md border p-3">
                <RadioGroupItem value="chat" aria-label="Read and start chats" />
                <span>
                  <span className="block text-sm font-medium">Read and start chats</span>
                  <span className="block text-xs text-muted-foreground">{HOSTING_COPY.connectKeyChatScope}</span>
                </span>
              </label>
            </RadioGroup>
          </fieldset>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </form>
      )}
      {mobile ? (
        <DrawerFooter>
          <Button
            aria-disabled={token ? !canConfirm : undefined}
            type={token ? "button" : "submit"}
            form={token ? undefined : "create-connect-key"}
            disabled={token ? false : creating || !name.trim()}
            onClick={token ? confirm : undefined}
          >
            {token ? "I’ve copied it" : creating ? "Creating…" : "Create key"}
          </Button>
        </DrawerFooter>
      ) : (
        <DialogFooter>
          <Button
            aria-disabled={token ? !canConfirm : undefined}
            type={token ? "button" : "submit"}
            form={token ? undefined : "create-connect-key"}
            disabled={token ? false : creating || !name.trim()}
            onClick={token ? confirm : undefined}
          >
            {token ? "I’ve copied it" : creating ? "Creating…" : "Create key"}
          </Button>
        </DialogFooter>
      )}
    </>
  );
  return mobile ? (
    <Drawer
      open={client !== null}
      onOpenChange={(open) => {
        if (!open && !token) onClose();
      }}
    >
      <DrawerContent swipeToClose={!token} onEscapeKeyDown={blockDismiss} onPointerDownOutside={blockDismiss}>
        {body}
      </DrawerContent>
    </Drawer>
  ) : (
    <Dialog
      open={client !== null}
      onOpenChange={(open) => {
        if (!open && !token) onClose();
      }}
    >
      <DialogContent showCloseButton={!token} onEscapeKeyDown={blockDismiss} onPointerDownOutside={blockDismiss}>
        {body}
      </DialogContent>
    </Dialog>
  );
}
