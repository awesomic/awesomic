import { KeyRound } from "lucide-react";
import { type FormEvent, type ReactElement, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import {
  modelKeyErrorCode,
  modelKeyErrorCopy,
  removeServerProviderKey,
  SERVER_KEY_LABELS,
  SERVER_KEY_PROVIDERS,
  type ServerKey,
  type ServerKeyProvider,
  saveServerProviderKey,
} from "@/api/model-access";
import { Badge, Button, Input, Label, Skeleton } from "@/components/ui";
import { normalizePastedKey } from "@/lib/provider-key-detect";
import { useModelAccessStore } from "@/stores/model-access-store";
import { SettingsSectionHeading } from "./SettingsSectionHeading";

/** What each key powers, in a few words. */
const KEY_PURPOSE: Record<ServerKeyProvider, string> = {
  anthropic: "Claude models for everyone on this Studio",
  openai: "GPT and Codex models for everyone on this Studio",
  openrouter: "For images & video",
};

/**
 * Settings → Models, "Server keys": the Anthropic, OpenAI and OpenRouter keys this Studio runs
 * on. Admin only: a member sees one read-only line. Keys never come back from the server — a
 * row shows only whether it's set, where from, and the last four characters.
 */
export function ServerKeysSection(): ReactElement {
  const access = useModelAccessStore((state) => state.access);
  const refresh = useModelAccessStore((state) => state.refresh);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section id="server-keys" className="scroll-mt-4 space-y-3">
      <SettingsSectionHeading
        icon={KeyRound}
        title="Server keys"
        description="API keys this Studio runs on. Stored encrypted on this server; nobody can read them back."
      />
      {!access ? (
        <Skeleton className="h-24 w-full" />
      ) : !access.canManage ? (
        <p className="text-sm text-muted-foreground">An admin manages this Studio's AI keys.</p>
      ) : (
        <div className="divide-y rounded-lg border">
          {SERVER_KEY_PROVIDERS.map((provider) => (
            <ServerKeyRow
              key={provider}
              provider={provider}
              row={access.keys?.find((key) => key.provider === provider) ?? null}
              onChanged={() => void refresh()}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ServerKeyRow({
  provider,
  row,
  onChanged,
}: {
  provider: ServerKeyProvider;
  row: ServerKey | null;
  onChanged: () => void;
}): ReactElement {
  const inputId = useId();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const label = SERVER_KEY_LABELS[provider];
  const fromEnv = row?.source === "env";

  async function save(event: FormEvent) {
    event.preventDefault();
    const key = normalizePastedKey(value) ?? value.trim();
    if (!key) return;
    setBusy("save");
    setError(null);
    try {
      await saveServerProviderKey(provider, key);
      setValue("");
      toast.success(`${label} key saved`);
      onChanged();
    } catch (failure) {
      setError(modelKeyErrorCopy(modelKeyErrorCode(failure), provider));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("remove");
    setError(null);
    try {
      await removeServerProviderKey(provider);
      toast.success(`${label} key removed`);
      onChanged();
    } catch {
      setError("That didn't remove. Try again in a moment.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <form className="grid gap-2 p-3" onSubmit={save} aria-label={`${label} key`}>
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={inputId}>{label}</Label>
        <span className="text-xs text-muted-foreground">{KEY_PURPOSE[provider]}</span>
        <span className="ml-auto">
          {row?.configured ? (
            <Badge variant="success">Connected{row.maskedTail ? ` · ••••${row.maskedTail}` : ""}</Badge>
          ) : (
            <Badge variant="outline">Not set</Badge>
          )}
        </span>
      </div>
      {fromEnv ? <p className="text-xs text-muted-foreground">Set on the server.</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={row?.configured ? `Paste a new ${label} key` : `Paste your ${label} key`}
          aria-invalid={error ? true : undefined}
          value={value}
          disabled={busy !== null}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy !== null || !value.trim()}>
            {busy === "save" ? "Checking…" : "Save"}
          </Button>
          {row?.configured ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null || fromEnv}
              title={fromEnv ? "Set on the server" : undefined}
              onClick={() => void remove()}
            >
              {busy === "remove" ? "Removing…" : "Remove"}
            </Button>
          ) : null}
        </div>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
