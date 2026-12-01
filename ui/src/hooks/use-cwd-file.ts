import { useCallback, useEffect, useRef, useState } from "react";
import { CwdFileRequestError, isCwdFileAuthorizationFailure, readFile, writeFile } from "../api/cwd-files";
import type { TaskConversationAccessLossHandler } from "../lib/task-conversation-access-loss";

export type CwdFileState =
  | { kind: "idle"; content: "" }
  | { kind: "loading"; content: string }
  | { kind: "ready"; content: string; mimeType: string }
  | { kind: "error"; content: string; message: string; status: number | null; code: string | null };

export function normalizeCwdPath(path: string): string {
  return path
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== ".")
    .join("/");
}

export function isEditableTextMime(mimeType: string): boolean {
  return mimeType.startsWith("text/") || mimeType === "application/json" || mimeType === "application/x-ndjson";
}

export interface CwdFileRequestGuard {
  setScope: (scope: string) => void;
  capture: () => number;
  isCurrent: (generation: number) => boolean;
}

/**
 * Invalidates async file work synchronously when the rendered session/path
 * changes. React effect cleanup happens after render, so it is too late to
 * prevent an A.md save resolving during the first B.md render.
 */
export function createCwdFileRequestGuard(initialScope: string): CwdFileRequestGuard {
  let scope = initialScope;
  let generation = 0;
  return {
    setScope(nextScope) {
      if (nextScope === scope) return;
      scope = nextScope;
      generation += 1;
    },
    capture: () => generation,
    isCurrent: (candidate) => candidate === generation,
  };
}

export function useCwdFile(
  sessionId: string | null,
  path: string,
  options: { accessScopeKey?: string | null; onAccessLoss?: TaskConversationAccessLossHandler } = {},
) {
  const relPath = normalizeCwdPath(path);
  const scope = `${options.accessScopeKey ?? ""}\u0000${sessionId ?? ""}\u0000${relPath}`;
  const [state, setState] = useState<CwdFileState>({ kind: "idle", content: "" });
  const loadIdRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
  const onAccessLossRef = useRef(options.onAccessLoss);
  onAccessLossRef.current = options.onAccessLoss;
  const accessScopeKeyRef = useRef(options.accessScopeKey ?? null);
  accessScopeKeyRef.current = options.accessScopeKey ?? null;
  const requestGuardRef = useRef<CwdFileRequestGuard | null>(null);
  const requestGuard = requestGuardRef.current ?? createCwdFileRequestGuard(scope);
  requestGuardRef.current = requestGuard;
  requestGuard.setScope(scope);

  const load = useCallback(async () => {
    const loadId = ++loadIdRef.current;
    const generation = requestGuard.capture();
    const requestAccessScopeKey = options.accessScopeKey ?? null;
    loadControllerRef.current?.abort();
    if (!sessionId || !relPath) {
      setState({ kind: "idle", content: "" });
      return null;
    }
    const controller = new AbortController();
    loadControllerRef.current = controller;
    setState((prev) => ({ kind: "loading", content: prev.content }));
    try {
      const result = await readFile(sessionId, relPath, { signal: controller.signal });
      if (loadIdRef.current !== loadId || !requestGuard.isCurrent(generation)) return null;
      if (!isEditableTextMime(result.mimeType)) {
        setState({
          kind: "error",
          content: "",
          message: `${relPath} is not a text file`,
          status: null,
          code: null,
        });
        return null;
      }
      const content = await result.blob.text();
      if (loadIdRef.current !== loadId || !requestGuard.isCurrent(generation)) return null;
      setState({ kind: "ready", content, mimeType: result.mimeType });
      return { content, mimeType: result.mimeType };
    } catch (err) {
      if (controller.signal.aborted || loadIdRef.current !== loadId || !requestGuard.isCurrent(generation)) {
        return null;
      }
      if (
        requestAccessScopeKey !== null &&
        accessScopeKeyRef.current === requestAccessScopeKey &&
        isCwdFileAuthorizationFailure(err)
      ) {
        onAccessLossRef.current?.(err);
      }
      setState({
        kind: "error",
        content: "",
        message: err instanceof Error ? err.message : "Failed to load file",
        status: err instanceof CwdFileRequestError ? err.status : null,
        code: err instanceof CwdFileRequestError ? err.code : null,
      });
      return null;
    }
  }, [sessionId, relPath, requestGuard, options.accessScopeKey]);

  const save = useCallback(
    async (content: string) => {
      if (!sessionId || !relPath) return null;
      const generation = requestGuard.capture();
      const requestAccessScopeKey = options.accessScopeKey ?? null;
      try {
        const result = await writeFile(sessionId, relPath, content);
        if (!requestGuard.isCurrent(generation)) return null;
        setState({ kind: "ready", content, mimeType: result.path.endsWith(".md") ? "text/markdown" : "text/plain" });
        return result;
      } catch (error) {
        if (
          requestGuard.isCurrent(generation) &&
          requestAccessScopeKey !== null &&
          accessScopeKeyRef.current === requestAccessScopeKey &&
          isCwdFileAuthorizationFailure(error)
        ) {
          onAccessLossRef.current?.(error);
        }
        throw error;
      }
    },
    [sessionId, relPath, requestGuard, options.accessScopeKey],
  );

  useEffect(() => {
    void load();
    return () => {
      loadIdRef.current += 1;
      loadControllerRef.current?.abort();
    };
  }, [load]);

  return { state, load, save, path: relPath };
}
