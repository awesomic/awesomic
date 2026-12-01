import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { type ChatNotifySettings, type ChatPushLevel, chatNotificationsApi } from "@/api/chat-notifications";
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";
import { CHAT_NOTIFY_OPTIONS } from "./ChatNotifyMenu";
export function ChatNotificationSettings() {
  const identity = useAuthStore((s) => `${s.user?.id ?? ""}:${s.accessGeneration}`);
  return <IdentityChatNotificationSettings key={identity} />;
}
function IdentityChatNotificationSettings() {
  const enabled = useAuthStore((s) => isChatV1Enabled(s.user));
  const [settings, setSettings] = useState<ChatNotifySettings | null>(null),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setSettings(null);
      return;
    }
    let active = true;
    void chatNotificationsApi
      .settings()
      .then((value) => {
        if (active) setSettings(value);
      })
      .catch(() => {
        if (active) toast.error("Couldn't load chat notification settings.");
      });
    return () => {
      active = false;
    };
  }, [enabled]);
  if (!enabled) return null;
  const change = async (next: ChatPushLevel) => {
    if (!settings || busy) return;
    const before = settings;
    setSettings({ ...settings, chatPushDefault: next });
    setBusy(true);
    try {
      await chatNotificationsApi.setDefault(next);
      window.dispatchEvent(new CustomEvent("studio:chat-notifications-changed"));
    } catch {
      setSettings(before);
      toast.error("Couldn't save notification settings.");
    } finally {
      setBusy(false);
    }
  };
  const reset = async () => {
    if (!settings || busy) return;
    const before = settings;
    setSettings({ ...settings, changedChats: [] });
    setBusy(true);
    try {
      await chatNotificationsApi.reset();
      window.dispatchEvent(new CustomEvent("studio:chat-notifications-changed"));
    } catch {
      setSettings(before);
      toast.error("Couldn't reset notifications.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" className="space-y-3 border-t border-border pt-3" aria-label="Chat notification settings">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Group chats</p>
          <p className="text-xs text-muted-foreground">Default for chats you haven't changed.</p>
        </div>
        <Select
          value={settings?.chatPushDefault ?? "all"}
          disabled={!settings || busy}
          onValueChange={(next) => void change(next as ChatPushLevel)}
        >
          <SelectTrigger className="w-44" aria-label="Group chat notification default">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CHAT_NOTIFY_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="text-xs text-muted-foreground">
        DMs always notify by default. You can turn off notifications for an individual DM.
      </p>
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">Chats you changed</p>
        <Button
          variant="ghost"
          size="sm"
          disabled={!settings?.changedChats.length || busy}
          onClick={() => void reset()}
        >
          Reset all
        </Button>
      </div>
      {settings?.changedChats.length ? (
        <ul className="space-y-2">
          {settings.changedChats.map((chat) => (
            <li key={chat.id} className="flex items-center justify-between gap-3 text-sm">
              <Link
                className="truncate underline"
                to={chat.kind === "agent" ? `/tasks/${chat.id}` : `/chats/${chat.id}`}
              >
                {chat.title || "Untitled chat"}
              </Link>
              <span className="text-muted-foreground">
                {chat.level === "all" ? "All" : chat.level === "mentions" ? "Mentions only" : "Off"}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">Using the default for every chat.</p>
      )}
    </div>
  );
}
