import { type FormEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { type ChatPerson, createDm, createGroup } from "../../api/chats";
import type { AgentModelId, AgentReasoningEffort } from "../../lib/agent-models";
import { useAuthStore } from "../../stores/auth-store";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { ClaudeCodeIcon, CodexIcon, GoogleDeepMindIcon } from "../icons";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  ToggleGroup,
  ToggleGroupItem,
  useCloseSidebarForNavigation,
} from "../ui";
import { failureText } from "./failure-text";
import { GroupAgentFields } from "./GroupAgentFields";
import { PeoplePicker } from "./PeoplePicker";
import { useChatPeople } from "./use-chat-people";

const GROUP_TITLE_MAX = 80;

/** Router state a group made with an agent opens with: that agent model is picked in its composer. */
export interface NewGroupLocationState {
  agent?: { model: AgentModelId; effort: AgentReasoningEffort };
}

/** Search the team, pick one person, land in your direct message with them. */
export function NewMessageDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const closeSidebar = useCloseSidebarForNavigation();
  const { people, state, retry } = useChatPeople(open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);
  const start = async (person: ChatPerson) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { chat } = await createDm(person.id);
      onOpenChange(false);
      navigate(`/chats/${chat.id}`);
      closeSidebar();
    } catch (caught) {
      setError(failureText(caught, "Could not open the conversation. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New chat</DialogTitle>
          <DialogDescription>Find a teammate to start a direct conversation.</DialogDescription>
        </DialogHeader>
        <PeoplePicker
          mode="single"
          people={people}
          state={state}
          onRetry={retry}
          disabled={busy}
          onSelect={(person) => void start(person)}
        />
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Name the group and pick people with search and multi-select. "People" makes a group with no
 * project (one is connected when someone first calls an agent); "People + agent" also picks the
 * agent and the project it works in, and the group opens with that agent ready in the composer.
 */
export function NewGroupDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const closeSidebar = useCloseSidebarForNavigation();
  const { people, state, retry } = useChatPeople(open);
  const [title, setTitle] = useState("");
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [withAgent, setWithAgent] = useState(false);
  const favoriteModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const defaultEffort = useUserPreferencesStore((s) => s.agentReasoningEffort);
  const [agentModel, setAgentModel] = useState<AgentModelId>(favoriteModel);
  const [projectId, setProjectId] = useState<string | null>(null);
  const teamId = useAuthStore((s) => s.user?.teamId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setTitle("");
    setMemberIds([]);
    setWithAgent(false);
    setAgentModel(favoriteModel);
    setProjectId(null);
    setError(null);
  }, [open, favoriteModel]);
  const ready = title.trim().length > 0 && memberIds.length > 0 && (!withAgent || projectId !== null);
  const toggle = (person: ChatPerson) =>
    setMemberIds((ids) => (ids.includes(person.id) ? ids.filter((id) => id !== person.id) : [...ids, person.id]));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // The project form inside opens in a portal, but React still bubbles its submit up to here.
    if (event.target !== event.currentTarget || !ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { chat } = await createGroup({
        title: title.trim(),
        memberIds,
        ...(withAgent && projectId ? { projectId } : {}),
      });
      onOpenChange(false);
      const state: NewGroupLocationState = withAgent ? { agent: { model: agentModel, effort: defaultEffort } } : {};
      navigate(`/chats/${chat.id}`, { state });
      closeSidebar();
    } catch (caught) {
      setError(failureText(caught, "Could not create the group. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>New group</DialogTitle>
        </DialogHeader>
        <form className="flex min-h-0 min-w-0 flex-col gap-4" onSubmit={(event) => void submit(event)}>
          <Field>
            <FieldLabel htmlFor="new-group-name">Group name</FieldLabel>
            <Input
              id="new-group-name"
              autoFocus
              autoComplete="off"
              value={title}
              maxLength={GROUP_TITLE_MAX}
              placeholder="e.g. Launch crew"
              onChange={(event) => setTitle(event.target.value)}
            />
          </Field>
          <ToggleGroup
            type="single"
            value={withAgent ? "agent" : "people"}
            onValueChange={(value) => value && setWithAgent(value === "agent")}
            variant="outline"
            spacing={0}
            aria-label="Who is in the group"
            className="w-full"
          >
            <ToggleGroupItem value="people" className="flex-1">
              People
            </ToggleGroupItem>
            <ToggleGroupItem value="agent" className="flex-1 border-l-0!">
              People + agent
              {/* The agents a group can bring in, shown as part of the label. A phone has no room for them. */}
              <span aria-hidden="true" className="flex items-center gap-0.5 phone:hidden">
                {/* Sized so the three marks read the same: Claude's fills its box, the others run small. */}
                <ClaudeCodeIcon className="size-3" />
                <CodexIcon className="size-3.5" />
                <GoogleDeepMindIcon className="size-3.5" />
              </span>
            </ToggleGroupItem>
          </ToggleGroup>
          {withAgent ? (
            <GroupAgentFields
              teamId={teamId}
              model={agentModel}
              onModelChange={setAgentModel}
              projectId={projectId}
              onProjectChange={setProjectId}
              disabled={busy}
            />
          ) : null}
          <Field>
            <FieldLabel>
              People{memberIds.length > 0 ? <span className="text-muted-foreground"> · {memberIds.length}</span> : null}
            </FieldLabel>
            <PeoplePicker
              mode="multiple"
              autoFocus={false}
              people={people}
              state={state}
              onRetry={retry}
              disabled={busy}
              selectedIds={memberIds}
              onSelect={toggle}
              onRemove={(id) => setMemberIds((ids) => ids.filter((value) => value !== id))}
            />
          </Field>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || busy}>
              Create group
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
