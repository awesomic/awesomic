import Editor from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFileText, type ProjectFile, saveFileText } from "@/api/files";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAppUpdateBlocker } from "@/hooks/use-app-update-safety";
import { languageForTextFile } from "@/lib/file-text-preview";

export interface TextFileEditorProps {
  file: ProjectFile;
  canEdit?: boolean;
  onSaved?: (file: ProjectFile) => void;
  className?: string;
}

export function TextFileEditor({ file, canEdit = true, onSaved, className }: TextFileEditorProps) {
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [versionId, setVersionId] = useState(file.currentVersionId);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const saveRef = useRef<() => void>(() => undefined);
  const dirty = content !== savedContent;
  useAppUpdateBlocker(dirty || saving);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setVersionId(file.currentVersionId);
    void fetchFileText(file.id)
      .then((text) => {
        if (cancelled) return;
        setContent(text);
        setSavedContent(text);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Couldn't load text file");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file.id, file.currentVersionId]);

  const handleSave = useCallback(async () => {
    if (!canEdit || !dirty || saving) return;
    if (!versionId) {
      setError("This file has no editable version yet.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await saveFileText(file.id, content, versionId);
      setVersionId(updated.currentVersionId);
      setSavedContent(content);
      onSaved?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save text file");
    } finally {
      setSaving(false);
    }
  }, [canEdit, content, dirty, file.id, onSaved, saving, versionId]);

  useEffect(() => {
    saveRef.current = () => {
      void handleSave();
    };
  }, [handleSave]);

  const handleMount = useCallback((editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco) => {
    editorRef.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      saveRef.current();
    });
    monaco.editor.defineTheme("somic-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "tag", foreground: "D97757" },
        { token: "attribute.name", foreground: "C2C0B6" },
        { token: "attribute.value", foreground: "98C379" },
        { token: "string", foreground: "98C379" },
        { token: "comment", foreground: "6B6963" },
        { token: "number", foreground: "61AFEF" },
        { token: "keyword", foreground: "D97757" },
      ],
      colors: {
        "editor.background": "#1C1C1A",
        "editor.foreground": "#FAF9F5",
        "editor.lineHighlightBackground": "#262624",
        "editor.selectionBackground": "#D9775740",
        "editorCursor.foreground": "#D97757",
        "editorGutter.background": "#1C1C1A",
        "editorLineNumber.foreground": "#6B6963",
        "editorLineNumber.activeForeground": "#C2C0B6",
      },
    });
    monaco.editor.setTheme("somic-dark");
  }, []);

  return (
    <section className={cn("flex h-96 min-h-0 flex-col overflow-hidden rounded-md border border-border", className)}>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted px-2">
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{file.name}</span>
        <div className="flex items-center gap-2">
          {dirty && <span className="size-2 rounded-full bg-foreground" title="Unsaved changes" />}
          <Button size="sm" variant="ghost" onClick={() => void handleSave()} disabled={!canEdit || !dirty || saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1 bg-background">
        {loading ? (
          <div className="p-3 text-xs text-muted-foreground">Loading text file...</div>
        ) : error ? (
          <div className="p-3 text-xs text-destructive">{error}</div>
        ) : (
          <Editor
            height="100%"
            language={languageForTextFile(file)}
            value={content}
            onChange={(value) => setContent(value ?? "")}
            onMount={handleMount}
            theme="somic-dark"
            options={{
              readOnly: !canEdit,
              fontSize: 12,
              lineHeight: 18,
              wordWrap: "on",
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              padding: { top: 10, bottom: 10 },
              fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              tabSize: 2,
            }}
          />
        )}
      </div>
    </section>
  );
}
