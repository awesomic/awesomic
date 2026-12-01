import { AtSign, Loader2, Paperclip, Plus } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { AgentProvider } from "../../../api/agent-session";
import type { MentionCandidate } from "../../../api/chat-v1-types";
import { insertPromptTranscript } from "../../../lib/prompt-transcript";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from "../../ui";
import { ChatSendButton } from "../chat-send-button";
import type { PromptDocumentSelection } from "../prompt-document";
import { VoicePromptControl } from "../VoicePromptControl";
import { AgentChip, type ChipEffort, type SelectedAgent } from "./AgentChip";
import { ChatMentionMenu, candidateDisabledReason, orderedMentionCandidates } from "./ChatMentionMenu";
import { textareaEditorHandle } from "./textarea-editor-handle";
import { type ChatAttachTarget, useChatComposerAttachments } from "./use-chat-composer-attachments";

export interface ComposerMention {
  id: string;
  name: string;
}

export interface ComposerDraft {
  text: string;
  /** The people @-mentioned and still named in the text. */
  mentions: ComposerMention[];
  /** The @agent chip, when one is picked. */
  agent: { provider: AgentProvider; model: string; effort: ChipEffort } | null;
  /** Waits for the draft's uploads; resolves their project file ids. */
  attachments: () => Promise<string[]>;
}

/** Where a composer's messages go: a people chat, or a person's task. */
export interface MessageComposerSource {
  /** Changing it resets the draft. */
  key: string;
  placeholder: string;
  projectName: string;
  /** A DM: people only, no agent chip. */
  peopleOnly: boolean;
  candidates: (query: string) => Promise<MentionCandidate[]>;
  /** Where files upload (a project, or privately into a DM); null hides the attach button. */
  attachTarget: ChatAttachTarget | null;
  voiceProjectId: string | null;
  /** Takes an @agent pick somewhere else instead of showing the chip; gets the draft without the @query. */
  onAgentPicked?: (agent: SelectedAgent, text: string, mentions: ComposerMention[]) => void;
  /** Resolves true once sent (the draft clears); false keeps it. A thrown error is shown. */
  submit: (draft: ComposerDraft) => Promise<boolean>;
}

/** The agent a group made with one opens with; until it is on the chip, sending waits for it, a pick, or "Send without agent". */
type OpeningAgent = { status: "none" } | { status: "loading" } | { status: "failed"; message: string };
const NO_OPENING_AGENT: OpeningAgent = { status: "none" };
const OPENING_AGENT_LOADING: OpeningAgent = { status: "loading" };
/** A lookup slower than this fails, so a stuck request never leaves Send locked. */
const OPENING_AGENT_TIMEOUT_MS = 10_000;

/** The chat v1 composer: @mentions, the @agent chip, voice and files, sending through its source. */
export function MessageComposer({
  source,
  disabled = false,
  footer,
  initialDraft,
  initialAgent,
  prefill,
  stopAction,
  header,
  focusRequest,
  onEscape,
}: {
  source: MessageComposerSource;
  disabled?: boolean;
  footer?: ReactNode;
  /** Words (and their @mentions) the composer opens with, e.g. a draft handed back from the agent composer. */
  initialDraft?: { text: string; mentions: ComposerMention[] } | undefined;
  /** Text put into an empty draft each time `id` changes, e.g. "Hi 👋" from the empty chat's "Say hi". */
  prefill?: { id: number; text: string } | undefined;
  /** Picks this agent model (and effort) on open, e.g. in a group just made with an agent. */
  initialAgent?: { model: string; effort: ChipEffort } | undefined;
  /** Shown beside Send, e.g. the control that pauses a running agent. */
  stopAction?: ReactNode;
  /** Shown inside the box above the text, e.g. the "Replying to" bar. */
  header?: ReactNode;
  /** Focuses the text each time it changes, e.g. when a reply starts. */
  focusRequest?: string | number | null;
  /** Escape outside the mention menu; returns true when it handled the key (e.g. cancelled a reply). */
  onEscape?: () => boolean;
}): ReactElement {
  const listboxId = useId();
  const [draft, setDraft] = useState(initialDraft?.text ?? "");
  const [agent, setAgent] = useState<SelectedAgent | null>(null);
  const [effort, setEffort] = useState<ChipEffort>("high");
  const [query, setQuery] = useState<{ start: number; end: number; text: string } | null>(null);
  const [candidates, setCandidates] = useState<MentionCandidate[]>([]);
  const [active, setActive] = useState(0);
  const [mentions, setMentions] = useState<ComposerMention[]>(initialDraft?.mentions ?? []);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [candidateError, setCandidateError] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  /** Which opening agent (chat, model, effort) the composer must wait for; null when none. */
  const openingKey =
    initialAgent && !source.peopleOnly ? JSON.stringify([source.key, initialAgent.model, initialAgent.effort]) : null;
  const openingKeyRef = useRef(openingKey);
  openingKeyRef.current = openingKey;
  const [openingState, setOpeningState] = useState<{ key: string | null; agent: OpeningAgent }>({
    key: null,
    agent: NO_OPENING_AGENT,
  });
  // Every new opening key (back to the same chat included) waits for its own lookup again.
  const [seenOpeningKey, setSeenOpeningKey] = useState(openingKey);
  if (seenOpeningKey !== openingKey) {
    setSeenOpeningKey(openingKey);
    setOpeningState({ key: null, agent: NO_OPENING_AGENT });
  }
  // Derived while rendering, so the render that brings a new opening agent already holds Send,
  // before its lookup effect runs.
  const openingAgent =
    openingKey === null
      ? NO_OPENING_AGENT
      : openingState.key === openingKey
        ? openingState.agent
        : OPENING_AGENT_LOADING;
  const openingLookup = useRef<{ settled: boolean } | null>(null);
  const editor = useRef<HTMLTextAreaElement | null>(null);
  const menuActionOwnsFocus = useRef(false);
  const voiceHandle = useRef(textareaEditorHandle(() => editor.current));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const currentKey = useRef(source.key);
  currentKey.current = source.key;
  const showError = useCallback((message: string) => setError(message), []);
  const inputDisabled = disabled || sending;
  const files = useChatComposerAttachments({
    target: source.attachTarget,
    draftKey: `people-chat:${source.key}`,
    disabled: inputDisabled || voiceBusy,
    onError: showError,
  });
  const showChip = agent !== null && !source.peopleOnly;
  const resetKey = useRef(source.key);
  // A new source key resets its draft; the first render keeps `initialDraft`.
  useEffect(() => {
    if (resetKey.current === source.key) return;
    resetKey.current = source.key;
    setDraft("");
    setAgent(null);
    setMentions([]);
    setQuery(null);
    setCandidates([]);
    setError(null);
  }, [source.key]);
  /** The person decided (picked an agent, or chose to send without one): a late lookup must not override that. */
  const settleOpeningAgent = useCallback(() => {
    if (openingLookup.current) openingLookup.current.settled = true;
    setOpeningState({ key: openingKeyRef.current, agent: NO_OPENING_AGENT });
  }, []);
  // Runs after the reset above, so a new source keeps the agent it opens with.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the opening key names the chat, model and effort it looks up.
  useEffect(() => {
    const key = openingKey;
    if (!initialAgent || key === null) return;
    const lookup = { settled: false };
    openingLookup.current = lookup;
    // Say so and hold the draft rather than letting the first message quietly go out without the agent.
    const fail = (message: string) => {
      if (lookup.settled) return;
      lookup.settled = true;
      setOpeningState({ key, agent: { status: "failed", message } });
    };
    const timer = setTimeout(
      () => fail("Loading the agent for this group is taking too long."),
      OPENING_AGENT_TIMEOUT_MS,
    );
    void sourceRef.current.candidates("").then(
      (rows) => {
        const pick = rows.find(
          (row): row is SelectedAgent => row.kind === "agent" && row.model === initialAgent.model && row.allowed,
        );
        if (!pick) return fail("The agent picked for this group is not available.");
        if (lookup.settled) return;
        lookup.settled = true;
        setAgent(pick);
        setEffort(initialAgent.effort);
        setOpeningState({ key, agent: NO_OPENING_AGENT });
      },
      () => fail("Could not load the agent for this group."),
    );
    return () => {
      lookup.settled = true;
      clearTimeout(timer);
    };
  }, [openingKey]);
  const prefillId = prefill?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new prefill request writes the draft.
  useEffect(() => {
    const text = prefill?.text;
    if (prefillId === undefined || !text || sending || draftRef.current.trim()) return;
    setDraft(text);
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(text.length, text.length);
    });
  }, [prefillId]);
  useEffect(() => {
    if (focusRequest === undefined || focusRequest === null) return;
    requestAnimationFrame(() => editor.current?.focus());
  }, [focusRequest]);
  useEffect(() => {
    let cancelled = false;
    if (!query) {
      setCandidates([]);
      return;
    }
    setCandidateError(false);
    const timer = setTimeout(() => {
      void sourceRef.current.candidates(query.text).then(
        (rows) => {
          if (!cancelled) {
            setCandidates(orderedMentionCandidates(rows));
            setActive(0);
          }
        },
        () => {
          if (!cancelled) {
            setCandidates([]);
            setCandidateError(true);
          }
        },
      );
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [source.key, query]);
  const update = (text: string, cursor: number) => {
    setDraft(text);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, cursor));
    setQuery(match ? { start: cursor - (match[1]?.length ?? 0) - 1, end: cursor, text: match[1] ?? "" } : null);
  };
  const select = (candidate: MentionCandidate) => {
    if (!query || candidateDisabledReason(candidate, source.projectName)) return;
    if (candidate.kind === "agent" && source.onAgentPicked) {
      const rest = draft.slice(0, query.start) + draft.slice(query.end);
      source.onAgentPicked(
        candidate,
        rest,
        mentions.filter((person) => rest.includes(`@${person.name}`)),
      );
      setDraft("");
      setMentions([]);
      setQuery(null);
      return;
    }
    const inserted = candidate.kind === "person" ? `@${candidate.name} ` : "";
    setDraft((value) => value.slice(0, query.start) + inserted + value.slice(query.end));
    if (candidate.kind === "agent") {
      setAgent(candidate);
      settleOpeningAgent();
      setError(null);
    } else
      setMentions((value) => [
        ...value.filter((row) => row.id !== candidate.id),
        { id: candidate.id, name: candidate.name },
      ]);
    setQuery(null);
    const cursor = query.start + inserted.length;
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(cursor, cursor);
    });
  };
  /** The "@" button: types "@" at the caret (after a space when needed) so the mention menu opens. */
  const startMention = () => {
    const element = editor.current;
    const start = element?.selectionStart ?? draft.length;
    const end = element?.selectionEnd ?? draft.length;
    const before = draft.slice(0, start);
    const inserted = before.length === 0 || /\s$/.test(before) ? "@" : " @";
    const text = before + inserted + draft.slice(end);
    const cursor = start + inserted.length;
    update(text, cursor);
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(cursor, cursor);
    });
  };
  const handleVoiceTranscript = useCallback((transcript: string, selection: PromptDocumentSelection) => {
    const next = insertPromptTranscript(draftRef.current, transcript, selection.start, selection.end);
    setDraft(next.value);
    setQuery(null);
    requestAnimationFrame(() => voiceHandle.current.focus({ start: next.cursor, end: next.cursor }));
  }, []);
  const hasContent = !inputDisabled && !voiceBusy && (draft.trim().length > 0 || files.hasFiles);
  const canSubmit = hasContent && openingAgent.status === "none";
  /** `withoutAgent` is the explicit "Send without agent" after the group's agent failed to load. */
  const send = async (withoutAgent = false) => {
    if (withoutAgent ? !hasContent || openingAgent.status !== "failed" : !canSubmit) return;
    if (withoutAgent) settleOpeningAgent();
    const text = draft,
      key = source.key;
    setSending(true);
    setError(null);
    try {
      const sent = await source.submit({
        text,
        mentions: mentions.filter((person) => text.includes(`@${person.name}`)),
        agent: showChip && agent ? { provider: agent.provider as AgentProvider, model: agent.model, effort } : null,
        attachments: files.prepare,
      });
      if (currentKey.current !== key || !sent) return;
      setDraft("");
      setAgent(null);
      setMentions([]);
      files.clear();
    } catch (cause) {
      if (currentKey.current === key)
        setError(cause instanceof Error ? cause.message : "Message could not be sent. Try again.");
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (query) {
      if (event.key === "Escape") {
        event.preventDefault();
        setQuery(null);
        return;
      }
      if (candidates.length && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        setActive((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
        return;
      }
      if (candidates.length && (event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        event.preventDefault();
        const candidate = candidates[active];
        if (candidate) select(candidate);
        return;
      }
    }
    if (event.key === "Escape" && onEscape?.()) {
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && window.matchMedia("(pointer:fine)").matches) {
      event.preventDefault();
      void send();
    }
  };
  return (
    <form
      className="relative flex flex-col gap-2"
      data-chat-composer
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {query && candidates.length ? (
        <ChatMentionMenu
          listboxId={listboxId}
          candidates={candidates}
          active={active}
          onSelect={select}
          projectName={source.projectName}
          dm={source.peopleOnly}
        />
      ) : null}
      {showChip ? (
        <AgentChip agent={agent} effort={effort} onEffortChange={setEffort} onRemove={() => setAgent(null)} />
      ) : openingAgent.status === "loading" ? (
        <div role="status" className="flex min-w-0 items-center" data-agent-chip-loading>
          <Badge variant="secondary">
            <Loader2 className="size-3 animate-spin" />
            Loading agent
          </Badge>
        </div>
      ) : null}
      <InputGroup>
        {header ? (
          <InputGroupAddon align="block-start" className="px-3.5! pt-2.5! pb-0!">
            {header}
          </InputGroupAddon>
        ) : null}
        {files.atoms ? <InputGroupAddon align="block-start">{files.atoms}</InputGroupAddon> : null}
        <InputGroupTextarea
          ref={editor}
          // The same 14px type and inset as the Recents prompt box; phones keep 16px so iOS does not zoom.
          className="px-3.5! pt-3.5! text-sm! leading-relaxed! phone:text-base!"
          value={draft}
          aria-label="Message"
          placeholder={source.placeholder}
          disabled={inputDisabled || voiceBusy}
          onPaste={files.onPaste}
          onChange={(event) => update(event.target.value, event.target.selectionStart)}
          onSelect={(event) => {
            const element = event.currentTarget;
            if (query) update(element.value, element.selectionStart);
          }}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={query !== null && candidates.length > 0}
          aria-controls={query && candidates.length ? listboxId : undefined}
          aria-activedescendant={query && candidates.length ? `${listboxId}-option-${active}` : undefined}
        />
        <InputGroupAddon align="block-end" className="p-2.5! text-foreground!">
          {files.fileInput}
          {voiceBusy ? null : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon" aria-label="Add" disabled={inputDisabled}>
                  <Plus />
                </Button>
              </DropdownMenuTrigger>
              {/* A picked action owns the caret, so its close must not pull focus back to "+"; Escape still does. */}
              <DropdownMenuContent
                align="start"
                side="top"
                className="w-auto! min-w-52! whitespace-nowrap"
                onCloseAutoFocus={(event) => {
                  if (!menuActionOwnsFocus.current) return;
                  menuActionOwnsFocus.current = false;
                  event.preventDefault();
                }}
              >
                <DropdownMenuItem
                  onSelect={() => {
                    menuActionOwnsFocus.current = true;
                    startMention();
                  }}
                >
                  <AtSign />
                  Mention
                  <DropdownMenuShortcut>@</DropdownMenuShortcut>
                </DropdownMenuItem>
                {files.enabled ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      menuActionOwnsFocus.current = true;
                      files.openFilePicker();
                    }}
                  >
                    <Paperclip />
                    Attach files
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <div className="ml-auto flex items-center gap-1">
            <VoicePromptControl
              composerRef={voiceHandle}
              projectId={source.voiceProjectId}
              onTranscriptAtSelection={handleVoiceTranscript}
              onBusyChange={setVoiceBusy}
              onError={showError}
              disabled={inputDisabled}
            />
            {stopAction}
            {voiceBusy ? null : <ChatSendButton disabled={!canSubmit} label="Send" />}
          </div>
        </InputGroupAddon>
      </InputGroup>
      {footer}
      {openingAgent.status === "failed" ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-2 text-sm text-destructive">
          <span>{openingAgent.message}</span>
          <Button type="button" variant="link-inline" disabled={inputDisabled || voiceBusy} onClick={startMention}>
            Pick agent
          </Button>
          <Button
            type="button"
            variant="link-inline"
            disabled={!hasContent}
            onClick={() => {
              void send(true);
            }}
          >
            Send without agent
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {candidateError && query ? (
        <p role="status" className="text-xs text-muted-foreground">
          Could not load mentions. Type @ again to retry.
        </p>
      ) : null}
    </form>
  );
}
