import { ChevronDown } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import {
  type KeychainEntry,
  type KeychainEntryInput,
  type KeychainScopeType,
  type KeychainWriteError,
  keychainWriteError,
} from "@/api/keychain";
import {
  Alert,
  AlertDescription,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import {
  BEARER_HEADER,
  inferKeychainEntryFromValue,
  isEngineReservedName,
  KEYCHAIN_VALUE_MIN_LENGTH,
  proposeKeychainName,
} from "@/lib/keychain-known-prefixes";
import { type KeychainLoginDraft, KeychainLoginFields, loginEntryNames } from "./KeychainLoginFields";
import {
  KEYCHAIN_NAME_RULE,
  KEYCHAIN_NO_HOST_READABLE_REASON,
  KEYCHAIN_PERSONAL_READABLE_REASON,
  KEYCHAIN_VALUE_TOO_SHORT,
  keychainErrorMessage,
  keychainNameMessage,
} from "./keychain-errors";
import {
  KEYCHAIN_COPY,
  KEYCHAIN_SCOPE_LABELS,
  KEYCHAIN_SEALED_LIMIT,
  KEYCHAIN_SEALED_WARN_AT,
  sealedHint,
} from "./keychain-scopes";

export interface KeychainScopeOption {
  scope: KeychainScopeType;
  writable: boolean;
}

type Access = "sealed" | "readable";
type HeaderMode = "bearer" | "custom";
type FormError = { message: string; rename: string | null };

const EMPTY_LOGIN: KeychainLoginDraft = { label: "", username: "", password: "", siteUrl: "" };

// Inputs wire onInput next to onChange: React's onChange never fires for text inputs under linkedom.
function textHandlers(set: (value: string) => void) {
  return {
    onChange: (event: { target: { value: string } }) => set(event.target.value),
    onInput: (event: { currentTarget: { value: string } }) => set(event.currentTarget.value),
  };
}

/**
 * Value-first add: paste the key, Studio proposes the name and API host, and the
 * agent uses it without seeing it whenever a host is known and the scope is shared.
 */
export function AddKeychainEntrySheet({
  open,
  onOpenChange,
  scopes,
  defaultScope,
  initialName,
  replacing,
  sealedInUse,
  onSave,
  onDiscard,
  isSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scopes: KeychainScopeOption[];
  defaultScope: KeychainScopeType;
  initialName: string | null;
  replacing: KeychainEntry | null;
  sealedInUse: number;
  onSave: (scope: KeychainScopeType, name: string, input: KeychainEntryInput) => Promise<KeychainEntry>;
  onDiscard: (entry: KeychainEntry) => Promise<void>;
  /** Whether this scope already holds a key of this name (a login save then replaces it). */
  isSaved: (scope: KeychainScopeType, name: string) => boolean;
}) {
  const ids = { value: useId(), name: useId(), host: useId(), header: useId(), description: useId() };
  const [mode, setMode] = useState<"key" | "login">("key");
  const [value, setValue] = useState("");
  const [name, setName] = useState(replacing?.name ?? initialName ?? "");
  const [nameLocked, setNameLocked] = useState(Boolean(replacing ?? initialName));
  const [nameReason, setNameReason] = useState<string | null>(null);
  const [host, setHost] = useState(replacing?.sealedHost ?? "");
  const [hostEdited, setHostEdited] = useState(Boolean(replacing?.sealedHost));
  const [scope, setScope] = useState<KeychainScopeType>(defaultScope);
  const [accessChoice, setAccessChoice] = useState<Access | null>(replacing ? accessOf(replacing) : null);
  const initialHeader = replacing?.sealedHeader ?? BEARER_HEADER;
  const [headerMode, setHeaderMode] = useState<HeaderMode>(initialHeader === BEARER_HEADER ? "bearer" : "custom");
  const [customHeader, setCustomHeader] = useState(initialHeader === BEARER_HEADER ? "" : initialHeader);
  const [description, setDescription] = useState(replacing?.description ?? "");
  const [login, setLogin] = useState<KeychainLoginDraft>(EMPTY_LOGIN);
  const [error, setError] = useState<FormError | null>(null);
  const [saving, setSaving] = useState(false);

  const trimmedHost = host.trim();
  // Live once there is a name: shared scopes need a credential-like suffix, which the server also enforces.
  const liveNameProblem = name.trim() ? keychainNameMessage(name.trim(), scope) : null;
  // The live name error already sits under the Name field; the banner carries every other error.
  const bannerError = error && error.message !== liveNameProblem ? error : null;
  const readableReason =
    scope === "user" ? KEYCHAIN_PERSONAL_READABLE_REASON : trimmedHost ? null : KEYCHAIN_NO_HOST_READABLE_REASON;
  const access: Access = readableReason ? "readable" : (accessChoice ?? "sealed");
  const sealedLeft = KEYCHAIN_SEALED_LIMIT - sealedInUse;
  const writableScopes = scopes.filter((option) => option.writable);

  const handleValue = (next: string) => {
    setValue(next);
    setError(null);
    const inferred = inferKeychainEntryFromValue(next);
    if (!inferred) return;
    if (!nameLocked) {
      const proposal = proposeKeychainName(inferred.name);
      setName(proposal.name);
      setNameReason(proposal.reason);
    }
    if (!hostEdited) setHost(inferred.host ?? "");
    setHeaderMode(inferred.header === BEARER_HEADER ? "bearer" : "custom");
    setCustomHeader(inferred.header === BEARER_HEADER ? "" : inferred.header);
  };

  const saveFailed = (caught: unknown) => {
    const parsed: KeychainWriteError = keychainWriteError(caught);
    setError({ message: keychainErrorMessage(parsed, scope, name.trim()), rename: parsed.suggestedName });
  };

  /** Checks what the browser can know before asking the server; returns the inline error, if any. */
  const checkKey = (finalName: string, sealedHeader: string): FormError | null => {
    const nameProblem = keychainNameMessage(finalName, scope);
    if (nameProblem) return { message: nameProblem, rename: null };
    if (isEngineReservedName(finalName)) {
      const suggestedName = proposeKeychainName(finalName).name;
      return {
        message: keychainErrorMessage({ code: "engine_reserved_name", suggestedName }, scope),
        rename: suggestedName,
      };
    }
    if (value.trim().length < KEYCHAIN_VALUE_MIN_LENGTH) return { message: KEYCHAIN_VALUE_TOO_SHORT, rename: null };
    if (access === "sealed" && !sealedHeader) return { message: "That header can't carry a key", rename: null };
    return null;
  };

  const saveKey = async (): Promise<FormError | null> => {
    const finalName = name.trim();
    const sealed = access === "sealed";
    const sealedHeader = headerMode === "bearer" ? BEARER_HEADER : customHeader.trim().toLowerCase();
    const invalid = checkKey(finalName, sealedHeader);
    if (invalid) return invalid;
    await onSave(scope, finalName, {
      value: value.trim(),
      description: description.trim() || null,
      sealed,
      sealedHost: sealed ? trimmedHost : null,
      sealedHeader: sealed ? sealedHeader : null,
    });
    toast.success(`${finalName} saved`);
    return null;
  };

  /**
   * Two readable entries; if the second fails, a username this save created is removed so no half
   * login is left behind. A username it replaced stays: values are write-only, so deleting it would
   * lose the saved login instead of restoring it.
   */
  const saveLogin = async (): Promise<FormError | null> => {
    const names = loginEntryNames(login.label);
    if (!names) return { message: KEYCHAIN_NAME_RULE, rename: null };
    const usernameExisted = isSaved(scope, names.username);
    const loginDescription = login.siteUrl.trim() ? `Login for ${login.siteUrl.trim()}` : null;
    const readable = { description: loginDescription, sealed: false, sealedHost: null, sealedHeader: null };
    const first = await onSave(scope, names.username, { ...readable, value: login.username.trim() });
    try {
      await onSave(scope, names.password, { ...readable, value: login.password });
    } catch (caught) {
      if (!usernameExisted) await onDiscard(first).catch(() => undefined);
      throw caught;
    }
    toast.success(`${names.username} and ${names.password} saved`);
    return null;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const invalid = await (mode === "login" ? saveLogin() : saveKey());
      if (invalid) setError(invalid);
      else onOpenChange(false);
    } catch (caught) {
      saveFailed(caught);
    } finally {
      setSaving(false);
    }
  };

  const applyRename = (renamed: string) => {
    setName(renamed);
    setNameLocked(true);
    setNameReason(null);
    setError(null);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="top-auto bottom-0 left-0 max-h-[92dvh] max-w-full translate-x-0 translate-y-0 overflow-y-auto rounded-b-none text-sm sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-b-xl">
        <DialogHeader>
          <DialogTitle className="text-base font-semibold">
            {replacing ? `Replace ${replacing.name}` : mode === "login" ? "Add a login" : "Add a key"}
          </DialogTitle>
          <DialogDescription>
            {mode === "login"
              ? "The agent signs in with a script that reads these; it can see them while working."
              : "Paste the key first — Studio fills in the rest."}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-5" onSubmit={(event) => void submit(event)}>
          {mode === "login" ? (
            <KeychainLoginFields draft={login} disabled={saving} onChange={setLogin} />
          ) : (
            <>
              <Field>
                <FieldLabel htmlFor={ids.value}>Value</FieldLabel>
                <Input
                  id={ids.value}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  value={value}
                  disabled={saving}
                  {...textHandlers(handleValue)}
                />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor={ids.name}>Name</FieldLabel>
                  <Input
                    id={ids.name}
                    className="font-mono"
                    value={name}
                    disabled={saving || Boolean(replacing)}
                    placeholder="STRIPE_KEY"
                    {...textHandlers((next) => {
                      setName(next.toUpperCase());
                      setNameLocked(true);
                      setNameReason(null);
                    })}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={ids.host}>API host</FieldLabel>
                  <Input
                    id={ids.host}
                    value={host}
                    disabled={saving}
                    placeholder="api.example.com"
                    autoComplete="off"
                    {...textHandlers((next) => {
                      setHost(next);
                      setHostEdited(true);
                    })}
                  />
                </Field>
              </div>
              {liveNameProblem ? <FieldError>{liveNameProblem}</FieldError> : null}
              {nameReason ? <p className="text-xs text-muted-foreground">{nameReason}</p> : null}
            </>
          )}

          {writableScopes.length > 1 && !replacing ? (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">Who it's for</legend>
              <ToggleGroup
                type="single"
                variant="outline"
                spacing={0}
                value={scope}
                onValueChange={(next) => {
                  if (!next) return;
                  setScope(next as KeychainScopeType);
                  setError(null);
                }}
                aria-label="Key scope"
              >
                {writableScopes.map((option) => (
                  <ToggleGroupItem key={option.scope} value={option.scope} disabled={saving}>
                    {KEYCHAIN_SCOPE_LABELS[option.scope]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </fieldset>
          ) : null}

          {mode === "key" ? (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">How the agent uses it</legend>
              <RadioGroup
                value={access}
                onValueChange={(next) => setAccessChoice(next as Access)}
                aria-label="How the agent uses it"
              >
                <div className="flex items-start gap-2">
                  <RadioGroupItem
                    id={`${ids.value}-sealed`}
                    value="sealed"
                    disabled={saving || Boolean(readableReason)}
                  />
                  <Label htmlFor={`${ids.value}-sealed`}>Agent uses it without seeing it (recommended)</Label>
                </div>
                <div className="flex items-start gap-2">
                  <RadioGroupItem id={`${ids.value}-readable`} value="readable" disabled={saving} />
                  <Label htmlFor={`${ids.value}-readable`}>Agent can read it</Label>
                </div>
              </RadioGroup>
              {readableReason ? <p className="text-xs text-muted-foreground">{readableReason}</p> : null}
              <p className="text-xs text-muted-foreground">
                {access === "sealed" ? sealedHint(trimmedHost) : KEYCHAIN_COPY.readableHint}
              </p>
              {access === "sealed" && sealedInUse >= KEYCHAIN_SEALED_WARN_AT && !replacing?.sealed ? (
                <p className="text-xs text-muted-foreground">{Math.max(sealedLeft, 0)} left</p>
              ) : null}
            </fieldset>
          ) : null}

          {mode === "key" ? (
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="-ml-2 gap-1">
                  Advanced
                  <ChevronDown />
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-4 pt-2">
                {access === "sealed" ? (
                  <Field>
                    <FieldLabel htmlFor={ids.header}>Header</FieldLabel>
                    <RadioGroup
                      value={headerMode}
                      onValueChange={(next) => setHeaderMode(next as HeaderMode)}
                      aria-label="Header"
                    >
                      <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${ids.header}-bearer`} value="bearer" disabled={saving} />
                        <Label htmlFor={`${ids.header}-bearer`}>Authorization: Bearer</Label>
                      </div>
                      <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${ids.header}-custom`} value="custom" disabled={saving} />
                        <Label htmlFor={`${ids.header}-custom`}>Custom header</Label>
                      </div>
                    </RadioGroup>
                    {headerMode === "custom" ? (
                      <Input
                        id={ids.header}
                        aria-label="Custom header name"
                        value={customHeader}
                        placeholder="x-api-key"
                        disabled={saving}
                        {...textHandlers(setCustomHeader)}
                      />
                    ) : null}
                  </Field>
                ) : null}
                <Field>
                  <FieldLabel htmlFor={ids.description}>Description</FieldLabel>
                  <Input id={ids.description} value={description} disabled={saving} {...textHandlers(setDescription)} />
                  <FieldDescription>Optional — what this key is for.</FieldDescription>
                </Field>
              </CollapsibleContent>
            </Collapsible>
          ) : null}

          {bannerError ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span>{bannerError.message}</span>
                {bannerError.rename ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => applyRename(bannerError.rename ?? "")}
                  >
                    Use {bannerError.rename}
                  </Button>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
            {replacing ? (
              <span />
            ) : (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="px-0"
                disabled={saving}
                onClick={() => {
                  setMode(mode === "key" ? "login" : "key");
                  setError(null);
                }}
              >
                {mode === "key" ? "Add a login instead" : "Add a key instead"}
              </Button>
            )}
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function accessOf(entry: KeychainEntry): Access {
  return entry.sealed ? "sealed" : "readable";
}
