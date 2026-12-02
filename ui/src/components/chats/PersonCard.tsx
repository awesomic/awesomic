import { type PointerEvent, type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { displayEmail } from "@/lib/display-email";
import { createDm, getChatMembers } from "../../api/chats";
import { useTeamRoster } from "../../hooks/use-teammates";
import { useAuthStore } from "../../stores/auth-store";
import { ChatPersonAvatar } from "../project/generation-byline";
import { useMobileViewport } from "../project/recents-mobile/use-mobile-viewport";
import {
  Badge,
  Button,
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui";

export type PersonCardPerson = { id: string; name: string; avatarUrl: string | null };

/** Desktop hover opens the card after this pause, so passing the pointer over a chat never flashes cards. */
const HOVER_OPEN_MS = 400;
const HOVER_CLOSE_MS = 200;

// `!` because the Mira button sizes are unlayered and would otherwise pin a fixed height, padding and type size.
const PERSON_TRIGGER_CLASS = "h-auto! min-w-0 gap-2! px-1! py-0.5! text-xs! phone:min-h-11 phone:px-1.5!";

/**
 * A person's avatar and name in a people chat, as one trigger for their profile card:
 * a popover on desktop (also on a short hover with a fine pointer), a drawer on a phone.
 */
export function PersonCard({
  person,
  chatId,
  dmPeerId = null,
  children,
}: {
  person: PersonCardPerson;
  /** The chat the card opens in; its roster supplies the job title and chat role. */
  chatId: string;
  /** The other person when the current chat is a DM: the card has no "Message" for them. */
  dmPeerId?: string | null;
  children: ReactNode;
}): ReactElement {
  const mobile = useMobileViewport();
  const [open, setOpen] = useState(false);
  const hoverOpened = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  // A pending hover timer never fires after the message row unmounts.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const change = (next: boolean) => {
    clearTimer();
    hoverOpened.current = false;
    setOpen(next);
  };
  const trigger = (
    <Button
      variant="ghost"
      className={PERSON_TRIGGER_CLASS}
      aria-label={`Open ${person.name}'s profile`}
      data-person-card-trigger=""
    >
      {children}
    </Button>
  );
  const body = <PersonCardBody person={person} chatId={chatId} dmPeerId={dmPeerId} onDone={() => change(false)} />;
  if (mobile)
    return (
      <Drawer open={open} onOpenChange={change}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent className="pb-[var(--app-inset-bottom)]">
          <DrawerTitle className="sr-only">{`${person.name}'s profile`}</DrawerTitle>
          {body}
        </DrawerContent>
      </Drawer>
    );
  const hover = {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || !window.matchMedia?.("(pointer: fine)").matches) return;
      clearTimer();
      if (!open)
        timer.current = setTimeout(() => {
          hoverOpened.current = true;
          setOpen(true);
        }, HOVER_OPEN_MS);
    },
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      clearTimer();
      // Only a hover-opened card closes on leave; a clicked one stays until dismissed.
      if (hoverOpened.current) timer.current = setTimeout(() => change(false), HOVER_CLOSE_MS);
    },
  };
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild {...hover}>
        {trigger}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0" {...hover}>
        {body}
      </PopoverContent>
    </Popover>
  );
}

type Profile = { jobTitle: string | null; role: "owner" | "member" | null };

function PersonCardBody({
  person,
  chatId,
  dmPeerId,
  onDone,
}: {
  person: PersonCardPerson;
  chatId: string;
  dmPeerId: string | null;
  onDone: () => void;
}): ReactElement {
  const navigate = useNavigate();
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const email = displayEmail(useTeamRoster().find((member) => member.id === person.id)?.email);
  const [profile, setProfile] = useState<Profile>({ jobTitle: null, role: null });
  const [busy, setBusy] = useState(false);
  // Loaded when the card opens: the roster is the only place a job title and chat role live.
  useEffect(() => {
    let cancelled = false;
    void getChatMembers(chatId).then(
      ({ members }) => {
        const member = members.find((m) => m.id === person.id);
        if (!cancelled && member) setProfile({ jobTitle: member.jobTitle, role: member.role });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [chatId, person.id]);
  const canMessage = person.id !== viewerId && person.id !== dmPeerId;
  const message = async () => {
    setBusy(true);
    try {
      const { chat } = await createDm(person.id);
      onDone();
      navigate(`/chats/${chat.id}`);
    } catch {
      toast.error(`Could not open a chat with ${person.name}`);
    } finally {
      setBusy(false);
    }
  };
  // A DM has no owner worth naming; a group's role is.
  const role = dmPeerId ? null : profile.role;
  return (
    <div className="flex flex-col items-center gap-3 p-4 text-center" data-person-card={person.id}>
      <ChatPersonAvatar name={person.name} avatarUrl={person.avatarUrl} className="size-16!" />
      <div className="flex w-full min-w-0 flex-col items-center gap-1">
        <p className="w-full truncate text-base font-semibold text-foreground">{person.name}</p>
        {profile.jobTitle ? <p className="w-full truncate text-sm text-muted-foreground">{profile.jobTitle}</p> : null}
        {email ? (
          <a href={`mailto:${email}`} className="w-full truncate text-sm text-muted-foreground hover:underline">
            {email}
          </a>
        ) : null}
        {role ? (
          <Badge variant="secondary" className="mt-1">
            {role === "owner" ? "Owner" : "Member"}
          </Badge>
        ) : null}
      </div>
      {canMessage ? (
        <Button className="w-full phone:h-11" disabled={busy} onClick={() => void message()}>
          Message
        </Button>
      ) : null}
    </div>
  );
}
