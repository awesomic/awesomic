import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { type DesignMdResolution, getProjectDesignMd, isDesignMdConflict, putProjectDesignMd } from "@/api/design-md";
import { cn } from "@/components/ui/cn";
import { useAppUpdateBlocker } from "@/hooks/use-app-update-safety";
import { renderMarkdown } from "@/lib/markdown";

/**
 * Plain Textarea editor for DESIGN.md (design-2 §6 red flag #1 — no
 * Monaco). Loads the resolved chain from `GET /projects/:id/design-md`,
 * writes with If-Match; on 409 reloads and toasts "Concurrent edit
 * detected" so the user can re-paste.
 *
 * FINAL-PLAN §4.2.1 + T1.A.6.
 */

export interface DesignMdEditorProps {
  projectId: string;
  className?: string;
  /** When false the editor renders read-only (preview always available,
   *  textarea read-only, Save button hidden). Backend rejects the PUT for
   *  viewers anyway; the flag stops the UI offering capability we don't
   *  grant (Codex /review round-6 — 2026-04-23). */
  canEdit?: boolean;
}

interface EditorState {
  kind: "loading" | "ready" | "error";
  message?: string;
}

function findProjectSource(resolution: DesignMdResolution) {
  return resolution.chain.find((s) => s.level === "project") ?? null;
}

export function DesignMdEditor({ projectId, className, canEdit = true }: DesignMdEditorProps) {
  const [state, setState] = useState<EditorState>({ kind: "loading" });
  const [content, setContent] = useState("");
  const [etag, setEtag] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  useAppUpdateBlocker(dirty || saving);
  // Default to Preview so the inspector shows the rendered doc first
  // (user feedback 2026-04-22). Switch to Edit via the tab.
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewHtml = useMemo(() => renderMarkdown(content), [content]);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const resolution = await getProjectDesignMd(projectId);
      const project = findProjectSource(resolution);
      setContent(project?.content ?? resolution.effective ?? "");
      setEtag(project?.etag ?? null);
      setDirty(false);
      setState({ kind: "ready" });
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : "Failed to load" });
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = useCallback(async () => {
    if (!canEdit || !dirty || saving) return;
    setSaving(true);
    try {
      const res = await putProjectDesignMd(projectId, content, etag);
      setEtag(res.versionId);
      setDirty(false);
      toast.success("DESIGN.md saved");
    } catch (err) {
      if (isDesignMdConflict(err)) {
        // Another writer beat us — reload, toast, keep user's draft in a
        // clipboard-y way by just showing the remote value. User re-edits
        // against the fresh baseline.
        await load();
        toast.error("Concurrent edit detected. Editor reloaded.");
      } else {
        toast.error(`Save failed: ${err instanceof Error ? err.message : "unknown"}`);
      }
    } finally {
      setSaving(false);
    }
  }, [canEdit, dirty, saving, projectId, content, etag, load]);

  // Cmd/Ctrl+S saves.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        // Only when focus is inside the editor.
        if (document.activeElement === textareaRef.current) {
          e.preventDefault();
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleSave]);

  if (state.kind === "loading") {
    return (
      <div className={cn("flex h-64 items-center justify-center text-xs text-muted-foreground", className)}>
        Loading DESIGN.md…
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className={cn("flex h-64 flex-col items-center justify-center gap-2 text-sm", className)}>
        <p className="text-destructive">{state.message}</p>
        <button type="button" onClick={() => void load()} className="text-xs text-foreground hover:underline">
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className={cn("flex h-full flex-col gap-2", className)}>
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-md border border-border bg-muted p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("preview")}
            className={cn(
              "rounded px-2 py-0.5 font-medium transition-colors",
              mode === "preview" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            Preview
          </button>
          {canEdit && (
            <button
              type="button"
              onClick={() => setMode("edit")}
              className={cn(
                "rounded px-2 py-0.5 font-medium transition-colors",
                mode === "edit" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Edit
            </button>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {canEdit && (dirty ? <span className="text-foreground">Unsaved</span> : <span>Saved</span>)}
          {canEdit && (
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={!dirty || saving}
              className="rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              Save
            </button>
          )}
        </div>
      </header>
      {mode === "preview" ? (
        <div
          // biome-ignore lint/security/noDangerouslySetInnerHtml: content is rendered by our own escape-first markdown parser; no user HTML pass-through.
          dangerouslySetInnerHTML={{ __html: previewHtml }}
          className="prose-design-md min-h-[320px] flex-1 overflow-y-auto rounded-md border border-border bg-background p-3 text-sm text-foreground"
        />
      ) : (
        <textarea
          ref={textareaRef}
          value={content}
          spellCheck={false}
          readOnly={!canEdit}
          onChange={(e) => {
            if (!canEdit) return;
            setContent(e.target.value);
            setDirty(true);
          }}
          placeholder={"# Brand\n\nDefine colors, typography, voice…"}
          className="min-h-[320px] flex-1 resize-y rounded-md border border-border bg-background p-3 font-mono text-sm text-foreground focus:border-border-accent focus:outline-none"
        />
      )}
    </div>
  );
}
