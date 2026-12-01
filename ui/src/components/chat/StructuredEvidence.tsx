import { type KeyboardEvent, type ReactElement, useId, useMemo, useRef, useState } from "react";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { copyText } from "@/lib/clipboard";
import { displayPaths } from "../../lib/display-paths";
import { projectToolPayload, type ToolPayloadFormat, type ToolPayloadPreview } from "../../lib/tool-payload-preview";
import { renderToolPayloadHighlight } from "../../lib/tool-payload-preview-highlight";
import { CheckIcon, CopyIcon } from "../icons";

const INITIAL_VISIBLE_LINES = 24;
const VISIBLE_LINE_STEP = 24;

type EvidenceTab = "result" | "input";

export interface StructuredEvidenceProps {
  toolName: string;
  input: unknown;
  result?: unknown;
}

function formatLabel(format: ToolPayloadFormat): string {
  if (format === "html") return "HTML";
  if (format === "shell") return "Shell";
  if (format === "json") return "JSON";
  return "Text";
}

function visibleProjection(preview: ToolPayloadPreview, lineCount: number): ToolPayloadPreview {
  const lines = preview.text.split("\n");
  if (lines.length <= lineCount) return preview;
  const visibleContentLines = Math.max(0, lineCount - 1);
  const omittedLines = lines.length - visibleContentLines;
  return {
    ...preview,
    text: [...lines.slice(0, visibleContentLines), `[… ${omittedLines} more lines]`].join("\n"),
  };
}

export function StructuredEvidence({ toolName, input, result }: StructuredEvidenceProps): ReactElement {
  const hasResult = result !== undefined;
  const [activeTab, setActiveTab] = useState<EvidenceTab>(hasResult ? "result" : "input");
  const [visibleLines, setVisibleLines] = useState(INITIAL_VISIBLE_LINES);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resultTabRef = useRef<HTMLButtonElement>(null);
  const inputTabRef = useRef<HTMLButtonElement>(null);
  const evidenceId = useId();

  const source = activeTab === "result" ? result : input;
  const preview = useMemo(
    () => projectToolPayload(source, { toolName, section: activeTab }),
    [activeTab, source, toolName],
  );
  const allLines = useMemo(() => preview.text.split("\n"), [preview.text]);
  const mountedPreview = useMemo(() => visibleProjection(preview, visibleLines), [preview, visibleLines]);
  // The panel shows readable paths (one line per line, so counts hold); Copy takes the raw text.
  const highlighted = useMemo(
    () => renderToolPayloadHighlight({ ...mountedPreview, text: displayPaths(mountedPreview.text) }),
    [mountedPreview],
  );
  const canShowMore = visibleLines < allLines.length;

  const selectTab = (tab: EvidenceTab): void => {
    setActiveTab(tab);
    setVisibleLines(INITIAL_VISIBLE_LINES);
    setCopyState("idle");
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!hasResult || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    const next = activeTab === "result" ? "input" : "result";
    selectTab(next);
    (next === "result" ? resultTabRef : inputTabRef).current?.focus();
  };

  const copyVisible = async (): Promise<void> => {
    const outcome = await copyText(mountedPreview.text);
    setCopyState(outcome);
    // The evidence is on screen, so the toast only says how to copy it by hand.
    if (outcome === "failed") showManualCopyToast(null);
  };

  const tabClass = (tab: EvidenceTab): string =>
    [
      "min-h-11 border-b-2 px-3 text-xs font-medium transition-colors sm:min-h-8",
      tab === activeTab
        ? "border-foreground text-foreground"
        : "border-transparent text-muted-foreground hover:text-foreground",
    ].join(" ");

  return (
    <section className="min-w-0 max-w-full overflow-hidden rounded-md border border-border bg-muted/30">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border px-2">
        <div role="tablist" aria-label="Tool evidence" className="flex items-center">
          {hasResult ? (
            <button
              ref={resultTabRef}
              type="button"
              role="tab"
              data-evidence-tab="result"
              id={`${evidenceId}-result-tab`}
              aria-controls={`${evidenceId}-panel`}
              aria-selected={activeTab === "result"}
              tabIndex={activeTab === "result" ? 0 : -1}
              className={tabClass("result")}
              onClick={() => selectTab("result")}
              onKeyDown={handleTabKeyDown}
            >
              Result
            </button>
          ) : null}
          <button
            ref={inputTabRef}
            type="button"
            role="tab"
            data-evidence-tab="input"
            id={`${evidenceId}-input-tab`}
            aria-controls={`${evidenceId}-panel`}
            aria-selected={activeTab === "input"}
            tabIndex={activeTab === "input" ? 0 : -1}
            className={tabClass("input")}
            onClick={() => selectTab("input")}
            onKeyDown={handleTabKeyDown}
          >
            Input
          </button>
        </div>
        <div className="flex min-w-0 items-center gap-2 py-1">
          <span className="shrink-0 text-studio-chat-meta font-medium text-muted-foreground">
            {formatLabel(preview.format)}
          </span>
          {preview.redacted ? <span className="text-studio-chat-meta text-warning">Redacted</span> : null}
          {preview.truncated ? <span className="text-studio-chat-meta text-muted-foreground">Truncated</span> : null}
          <button
            type="button"
            className="inline-flex min-h-11 items-center gap-1 rounded-sm px-2 text-studio-chat-meta font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
            aria-label={`Copy visible ${activeTab}`}
            onClick={() => void copyVisible()}
          >
            {copyState === "copied" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy"}
          </button>
        </div>
      </div>
      <div
        data-evidence-scroll
        id={`${evidenceId}-panel`}
        role="tabpanel"
        aria-labelledby={`${evidenceId}-${activeTab}-tab`}
        className="max-h-72 min-w-0 max-w-full overflow-auto overscroll-contain"
      >
        <pre className="m-0 min-w-0 max-w-full whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed text-foreground">
          <code>{highlighted.content}</code>
        </pre>
      </div>
      {canShowMore ? (
        <div className="border-t border-border px-2 py-1">
          <button
            type="button"
            className="min-h-11 rounded-sm px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
            onClick={() => setVisibleLines((current) => Math.min(current + VISIBLE_LINE_STEP, allLines.length))}
          >
            Show more
          </button>
        </div>
      ) : null}
    </section>
  );
}
