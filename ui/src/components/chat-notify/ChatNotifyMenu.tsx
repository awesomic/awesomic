import { Bell, BellOff, Check } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { type ChatNotify, type ChatPushLevel, chatNotificationsApi } from "@/api/chat-notifications";
import { ResponsiveCommandPicker } from "@/components/shared/responsive-command-picker";
import { Button, CommandGroup, CommandItem, useIsMobile } from "@/components/ui";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";
export const CHAT_NOTIFY_OPTIONS = [
  { value: "all", title: "All new messages", description: "Every new message in this chat" },
  { value: "mentions", title: "Mentions only", description: "Only @mentions and questions for you" },
  { value: "off", title: "Off", description: "No push notifications, including @mentions" },
] as const;
type ChatNotifyMenuProps = {
  chatId: string;
  kind: "agent" | "group_chat" | "dm" | "thread";
  /**
   * Opened from somewhere else (a chat's More menu): the picker is controlled and its own bell is not
   * drawn. A desktop popover anchors to the zero-size mark left where the bell would have been.
   */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
};
export function ChatNotifyMenu(props: ChatNotifyMenuProps) {
  const identity = useAuthStore((s) => `${s.user?.id ?? ""}:${s.accessGeneration}:${props.chatId}`);
  return <IdentityChatNotifyMenu key={identity} {...props} />;
}
function IdentityChatNotifyMenu({ chatId, kind, controlled }: ChatNotifyMenuProps) {
  const enabled = useAuthStore((s) => isChatV1Enabled(s.user));
  const mobile = useIsMobile();
  const [ownOpen, setOwnOpen] = useState(false),
    [notify, setNotify] = useState<ChatNotify | null>(null),
    [busy, setBusy] = useState(false),
    [loadError, setLoadError] = useState(false),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    void attempt;
    setNotify(null);
    setLoadError(false);
    if (!enabled) return;
    let active = true;
    void chatNotificationsApi
      .get(chatId)
      .then((next) => {
        if (active) setNotify(next);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [chatId, enabled, attempt]);
  const open = controlled ? controlled.open : ownOpen;
  const setOpen = controlled ? controlled.onOpenChange : setOwnOpen;
  if (!enabled) return null;
  const choose = async (level: ChatPushLevel) => {
    if (!notify || busy) return;
    const before = notify;
    setNotify({ ...notify, level, isDefault: level === notify.defaultLevel });
    setBusy(true);
    try {
      setNotify(await chatNotificationsApi.set(chatId, level));
      setOpen(false);
      window.dispatchEvent(new CustomEvent("studio:chat-notifications-changed"));
    } catch {
      setNotify(before);
      toast.error("Couldn't update notifications. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResponsiveCommandPicker
      mobile={mobile}
      open={open}
      onOpenChange={setOpen}
      title="Chat notifications"
      searchPlaceholder="Find notification level"
      searchable={false}
      align="end"
      // A three-option list needs no search row: drop the picker's section gap and halve its frame.
      popoverClassName="w-80 gap-0! p-1!"
      selectedValue={notify?.level}
      trigger={
        controlled ? (
          <span aria-hidden className="pointer-events-none absolute size-0" />
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="phone:size-11"
            aria-label={`Chat notifications: ${loadError ? "Retry loading" : notify ? CHAT_NOTIFY_OPTIONS.find((option) => option.value === notify.level)?.title : "Loading"}`}
            disabled={(!notify && !loadError) || busy}
            onClick={() => {
              if (loadError) setAttempt((value) => value + 1);
            }}
          >
            {notify?.level === "off" ? <BellOff /> : <Bell />}
          </Button>
        )
      }
    >
      {() => (
        <CommandGroup>
          {CHAT_NOTIFY_OPTIONS.filter((option) => kind !== "dm" || option.value !== "mentions").map((option) => (
            <CommandItem
              key={option.value}
              value={option.value}
              aria-selected={notify?.level === option.value}
              disabled={busy}
              onSelect={() => void choose(option.value)}
            >
              <div className="flex-1">
                <div>{option.title}</div>
                <p className="text-xs text-muted-foreground">{option.description}</p>
              </div>
              {notify?.level === option.value ? <Check className="size-4" /> : null}
            </CommandItem>
          ))}
          {(kind === "group_chat" || kind === "thread") && notify ? (
            <p className="px-2.5 pt-1.5 pb-1 text-xs text-muted-foreground">
              Default for groups:{" "}
              {notify.defaultLevel === "all" ? "All" : notify.defaultLevel === "mentions" ? "Mentions only" : "Off"}
              {notify.isDefault ? " · Using default" : ""}
            </p>
          ) : null}
        </CommandGroup>
      )}
    </ResponsiveCommandPicker>
  );
}
