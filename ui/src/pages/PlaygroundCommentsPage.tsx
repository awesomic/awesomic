import { useEffect, useRef } from "react";
import type { Comment } from "@/api/types";
import { CommentOverlay } from "@/components/comments/CommentOverlay";
import { useCanvasTransform } from "@/hooks/use-canvas-transform";
import { useCommentStore } from "@/stores/comment-store";
import { usePreviewStore } from "@/stores/preview-store";

const RUN_ID = "playground-mock-run";

const MOCK_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Mock</title>
<style>
  *{box-sizing:border-box}
  body{font-family:Inter,system-ui,-apple-system,sans-serif;margin:0;background:#fff;color:#0f172a}
  header{padding:64px 80px;background:linear-gradient(135deg,#0ea5e9,#6366f1);color:#fff}
  header h1{font-size:56px;margin:0 0 16px;font-weight:800;letter-spacing:-0.02em}
  header p{font-size:20px;line-height:1.5;margin:0;opacity:0.92;max-width:560px}
  header .cta{display:inline-block;margin-top:24px;padding:14px 28px;background:#fff;color:#0f172a;border-radius:10px;font-weight:600;text-decoration:none}
  section{padding:80px;display:grid;grid-template-columns:1fr 1fr;gap:32px}
  .card{padding:32px;border:1px solid #e2e8f0;border-radius:14px;background:#f8fafc}
  .card h2{font-size:24px;margin:0 0 12px;font-weight:700}
  .card p{font-size:15px;line-height:1.6;margin:0 0 20px;color:#334155}
  .card button{padding:10px 20px;border-radius:8px;background:#0f172a;color:#fff;border:0;font-size:14px;font-weight:500}
  footer{padding:48px 80px;background:#0f172a;color:#94a3b8;text-align:center;font-size:14px}
</style></head><body>
  <header>
    <h1>Headline copy for testing</h1>
    <p>Click any text element to drop a comment pin. Comment field should open empty by default.</p>
    <span class="cta">Primary CTA</span>
  </header>
  <section>
    <div class="card"><h2>Card title 1</h2><p>Body copy for the first card. Try clicking on this paragraph in comment mode.</p><button>Action one</button></div>
    <div class="card"><h2>Card title 2</h2><p>Second card paragraph. Useful for testing pin positions across the artboard.</p><button>Action two</button></div>
    <div class="card"><h2>Card title 3</h2><p>Third card.</p><button>Action three</button></div>
    <div class="card"><h2>Card title 4</h2><p>Fourth card body.</p><button>Action four</button></div>
  </section>
  <footer>Mock artboard for the comments playground.</footer>
</body></html>`;

function makeMockComment(overrides: Partial<Comment> & Pick<Comment, "id" | "text" | "x" | "y">): Comment {
  const now = new Date().toISOString();
  return {
    runId: RUN_ID,
    stepId: "ui_design",
    status: "open",
    nodeId: null,
    viewport: "desktop",
    artifactVersion: null,
    author: null,
    createdAt: now,
    updatedAt: now,
    targetArtifactRunId: null,
    targetArtifactPhase: null,
    ...overrides,
  };
}

const SEED_COMMENTS: Comment[] = [
  makeMockComment({ id: "mock-c1", text: "Make this headline punchier", x: 16, y: 12 }),
  makeMockComment({ id: "mock-c2", text: "Try a different button color", x: 24, y: 60, status: "in_progress" }),
];

export function PlaygroundCommentsPage() {
  const containerRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const isCommentMode = useCommentStore((s) => s.isCommentMode);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const zoom = usePreviewStore((s) => s.zoom);
  const setCanvasTransform = usePreviewStore((s) => s.setCanvasTransform);

  const { transformRef, handlePointerDown, handlePointerMove, handlePointerUp, handleDoubleClick } = useCanvasTransform(
    {
      containerRef,
      surfaceRef,
      isCommentMode,
    },
  );

  useEffect(() => {
    // Seed mock comments and override CRUD actions to be local-only so the
    // playground doesn't need a backend.
    const previous = {
      addComment: useCommentStore.getState().addComment,
      updateComment: useCommentStore.getState().updateComment,
      removeComment: useCommentStore.getState().removeComment,
      fetchComments: useCommentStore.getState().fetchComments,
      comments: useCommentStore.getState().comments,
    };

    useCommentStore.setState({
      comments: { [RUN_ID]: [...SEED_COMMENTS] },
      isCommentMode: false,
      commentModeTaskId: null,
      selectedCommentId: null,
      fetchComments: async () => {},
      addComment: async (runId, data) => {
        const created = makeMockComment({
          id: `mock-${Math.random().toString(36).slice(2, 9)}`,
          text: data.text,
          x: data.x ?? 0,
          y: data.y ?? 0,
          stepId: data.stepId ?? "index",
          nodeId: data.nodeId ?? null,
          viewport: data.viewport ?? "desktop",
          targetArtifactRunId: data.targetArtifactRunId ?? null,
          targetArtifactPhase: data.targetArtifactPhase ?? null,
        });
        useCommentStore.setState((s) => ({
          comments: { ...s.comments, [runId]: [...(s.comments[runId] ?? []), created] },
        }));
        return created;
      },
      updateComment: async (id, runId, data) => {
        useCommentStore.setState((s) => ({
          comments: {
            ...s.comments,
            [runId]: (s.comments[runId] ?? []).map((c) =>
              c.id === id ? { ...c, ...data, updatedAt: new Date().toISOString() } : c,
            ),
          },
        }));
      },
      removeComment: async (id, runId) => {
        useCommentStore.setState((s) => ({
          comments: { ...s.comments, [runId]: (s.comments[runId] ?? []).filter((c) => c.id !== id) },
          selectedCommentId: s.selectedCommentId === id ? null : s.selectedCommentId,
        }));
      },
    });

    return () => {
      useCommentStore.setState({ ...previous, isCommentMode: false, commentModeTaskId: null, selectedCommentId: null });
    };
  }, []);

  useEffect(() => {
    setCanvasTransform(80, 60, 1);
  }, [setCanvasTransform]);

  const handleCanvasPointerDown = (e: React.PointerEvent) => {
    if (isCommentMode && e.button === 0) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-comment-overlay="true"]')) {
        setCommentMode(false);
      }
    }
    handlePointerDown(e);
  };

  return (
    <div className="fixed inset-0 flex flex-col bg-[#0a0a0c] text-white">
      <div className="flex items-center gap-3 border-b border-white/10 bg-black/40 px-4 py-3 text-xs backdrop-blur">
        <span className="font-mono text-muted-foreground">Comments playground</span>
        <button
          type="button"
          onClick={() => setCommentMode(!isCommentMode)}
          className={`rounded px-3 py-1.5 transition-colors ${isCommentMode ? "bg-foreground text-white" : "bg-white/10 text-muted-foreground hover:bg-white/20"}`}
        >
          {isCommentMode ? "Comment mode: ON" : "Comment mode: OFF"}
        </button>
        <div className="ml-2 flex gap-1">
          {[0.5, 1, 1.5, 2].map((z) => (
            <button
              key={z}
              type="button"
              onClick={() => setCanvasTransform(80, 60, z)}
              className={`rounded px-2.5 py-1 transition-colors ${Math.abs(zoom - z) < 0.01 ? "bg-foreground text-white" : "bg-white/10 text-muted-foreground hover:bg-white/20"}`}
            >
              {Math.round(z * 100)}%
            </button>
          ))}
        </div>
        <span className="ml-auto font-mono text-muted-foreground">zoom = {zoom.toFixed(2)}</span>
      </div>

      <div
        ref={containerRef}
        className="relative flex-1 overflow-hidden"
        style={{ touchAction: "none" }}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
      >
        <div
          ref={surfaceRef}
          className="absolute top-0 left-0"
          style={{
            transformOrigin: "0 0",
            transform: `translate(${transformRef.current.x}px, ${transformRef.current.y}px) scale(${transformRef.current.zoom})`,
          }}
        >
          <div
            className="relative overflow-hidden rounded-2xl"
            style={{
              width: "1280px",
              height: "900px",
              boxShadow: "0 25px 50px -12px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.05)",
            }}
          >
            <iframe
              title="Mock artboard"
              srcDoc={MOCK_HTML}
              sandbox="allow-scripts"
              className="h-full w-full border-0"
              style={{ pointerEvents: "none" }}
            />
            <CommentOverlay runId={RUN_ID} interactive={isCommentMode} canSendToChat />
          </div>
        </div>
      </div>
    </div>
  );
}
