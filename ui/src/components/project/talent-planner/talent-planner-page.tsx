import { ArrowLeft } from "lucide-react";
import { type ReactElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TalentTaskType } from "@/api/talent-task-types";
import { ChatComposerFooter } from "@/components/prompt/composer-mobile/ChatComposerFooter";
import { MobileSurfaceHeader } from "@/components/shell/nav-mobile/MobileSurfaceHeader";
import { PANE_ID_ATTR } from "@/components/tabs/pane-attrs";
import { ChatTaskBreadcrumb } from "@/components/task/chat-task-breadcrumb";
import { Badge, Button, useIsMobile } from "@/components/ui";
import type { PlannerSendNext, PlannerTrialOffer } from "./lead-trial";
import { PlannerNotSentNotice, plannerNotSentReason, plannerNotSentShown } from "./planner-not-sent-notice";
import { TalentPlannerQuestion, TalentPlannerThread } from "./talent-planner-thread";
import type { TalentPlanner, TalentPlannerState } from "./use-talent-planner";

const PAGE_TITLE = "New talent task";

/**
 * The Planner page (#5162): once the client sends, the Planner leaves the composer and takes the
 * whole page, laid out like the task page it becomes: the header, the thread that scrolls, and the
 * open question docked where the message box sits. It covers the pane the composer lives in (the
 * whole window outside the tab workspace) and stays owned by that composer, so the request, its
 * files and the create are the composer's own; the address marks it (`useTalentPlannerRoute`).
 * The composer renders it beside its own surface, so the page's focus and taps never reach the
 * composer's handlers.
 */
export function TalentPlannerPage({
  project,
  planner,
  state,
  catalog,
  preferredTalentName,
  files,
  sending,
  trial,
  startsOnHold,
  onAddFiles,
  onSend,
  onLeave,
  onDropFiles,
}: {
  project: { id: string; name: string } | null;
  planner: TalentPlanner;
  state: TalentPlannerState;
  catalog: readonly TalentTaskType[];
  /** The talent picked in the composer's "Assign to", sent first; null for the regular matching. */
  preferredTalentName: string | null;
  files: readonly { id: string; name: string }[];
  sending: boolean;
  trial: PlannerTrialOffer;
  startsOnHold: boolean;
  onAddFiles: () => void;
  onSend: (next: PlannerSendNext) => void;
  /** Back to the composer with the request as written: the page's history entry is left. */
  onLeave: () => void;
  onDropFiles: (files: File[]) => void;
}): ReactElement {
  const mobile = useIsMobile();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<Element | null>(null);
  // Any send that ended with the page still open hides the line for good, on purpose: a lost response
  // may have reached matching anyway, and a successful send leaves the page. Set before paint, so the
  // line never flashes back for a frame.
  const [sendFailed, setSendFailed] = useState(false);
  const wasSending = useRef(sending);
  useLayoutEffect(() => {
    if (wasSending.current && !sending) setSendFailed(true);
    wasSending.current = sending;
  }, [sending]);
  const type = catalog.find((candidate) => candidate.id === state.typeId) ?? null;
  useLayoutEffect(() => {
    const pane = anchorRef.current?.closest(`[${PANE_ID_ATTR}]`);
    setHost(pane?.firstElementChild ?? document.body);
  }, []);
  // The question's own first Back leaves the page the same way the header's does.
  const pagePlanner = useMemo(() => ({ ...planner, cancel: onLeave }), [planner, onLeave]);
  const pageRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // The page takes focus from the composer's field (a phone's keyboard closes with it), and the page
  // it covers in the pane leaves the tab order and the reading order until the Planner closes.
  // Outside the tab workspace (host `document.body`, where Radix portals live too) nothing is made
  // inert: the page covers the window there and the composer under it is not reachable by pointer.
  useEffect(() => {
    const page = pageRef.current;
    if (!host || !page) return;
    page.focus({ preventScroll: true });
    if (host === document.body) return;
    const covered = Array.from(host.children).filter(
      (child): child is HTMLElement => child instanceof HTMLElement && child !== page && !child.inert,
    );
    for (const child of covered) child.inert = true;
    return () => {
      for (const child of covered) child.inert = false;
    };
  }, [host]);
  // Every settled answer lands at the end of the thread, next to the question.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (host && state.step && scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [host, state.step]);
  const badge = <Badge variant="neutral">Planner mode</Badge>;
  const showNotSent = plannerNotSentShown({ step: state.step, sending, sendFailed, hasType: type !== null });
  const page = (
    <section
      ref={pageRef}
      tabIndex={-1}
      // A dialog over its pane only: the rest of the window stays usable, so it is not aria-modal.
      role="dialog"
      aria-label="Planner"
      data-testid="talent-planner-page"
      // Files dropped on the page join the request, as they would on the composer.
      onDragOver={(event) => {
        if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!Array.from(event.dataTransfer.types).includes("Files")) return;
        event.preventDefault();
        onDropFiles(Array.from(event.dataTransfer.files ?? []));
      }}
      className="style-mira fixed inset-0 z-50 flex min-h-0 flex-col bg-background px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] text-foreground outline-none not-phone:max-lg:pl-[max(3rem,var(--app-inset-left))]"
    >
      {mobile ? (
        <MobileSurfaceHeader
          title={PAGE_TITLE}
          canEdit={false}
          onRename={() => undefined}
          onBack={onLeave}
          status={badge}
        />
      ) : (
        <header className="relative flex min-h-14 shrink-0 items-center gap-3 px-4 py-2">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Back" onClick={onLeave}>
            <ArrowLeft />
          </Button>
          <ChatTaskBreadcrumb
            project={project ? { kind: "project", id: project.id, name: project.name } : { kind: "none" }}
          >
            <span className="block max-w-72 truncate">{PAGE_TITLE}</span>
          </ChatTaskBreadcrumb>
          {badge}
        </header>
      )}
      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full px-4 py-4 not-phone:max-w-3xl">
          <TalentPlannerThread state={state} catalog={catalog} />
        </div>
      </div>
      <ChatComposerFooter mobile={mobile} showPreviewNotice={false} liftOnKeyboard>
        {showNotSent ? (
          <PlannerNotSentNotice reason={plannerNotSentReason({ step: state.step, type, startsOnHold })} />
        ) : null}
        {/* A tall question scrolls inside its dock; its buttons stay stuck to the dock's bottom. */}
        <div className="max-h-[60dvh] overflow-y-auto overscroll-contain rounded-2xl">
          <TalentPlannerQuestion
            planner={pagePlanner}
            state={state}
            catalog={catalog}
            preferredTalentName={preferredTalentName}
            files={files}
            sending={sending}
            trial={trial}
            startsOnHold={startsOnHold}
            onAddFiles={onAddFiles}
            onSend={onSend}
          />
        </div>
      </ChatComposerFooter>
    </section>
  );
  return (
    <>
      <span ref={anchorRef} hidden />
      {host ? createPortal(page, host) : null}
    </>
  );
}
