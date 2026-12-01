import {
  Bold,
  Bug,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  CircleHelp,
  ExternalLink,
  FileText,
  Italic,
  LinkIcon,
  List,
  Loader2,
  MessageCircle,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  Rocket,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  Triangle,
  X,
} from "lucide-react";
import type { MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import type { ForumAttachment, ForumComment, ForumPost, ForumPostKind, ForumSort } from "@/api/forum";
import {
  createForumComment,
  createForumPost,
  deleteForumComment,
  deleteForumPost,
  listForumPosts,
  removeForumCommentUpvote,
  removeForumUpvote,
  updateForumComment,
  updateForumPost,
  updateForumPostStatus,
  uploadForumAttachment,
  uploadForumCommentAttachment,
  upvoteForumComment,
  upvoteForumPost,
} from "@/api/forum";
import { getClipboardFiles } from "@/components/prompt/ImageAttachmentControl";
import { Avatar, AvatarFallback, AvatarImage, Badge, Button, Card, Input, Textarea } from "@/components/ui";
import {
  extractForumPreviewLinks,
  type ForumPreviewLink,
  inferForumPostKind,
  titleFromSharedForumLink,
} from "@/lib/forum-link-previews";
import { linkifyBareUrls, renderMarkdown } from "@/lib/markdown";
import { relativeTimeVerbose } from "@/lib/relative-time";
import { TABLET_TOUCH_REVEAL } from "@/lib/tablet-touch";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { uuid } from "@/utils/uuid";

const EMPTY_FORM = { title: "", body: "" };
const MAX_ATTACHMENTS_PER_POST = 5;
const MAX_ATTACHMENT_BYTES = 10_000_000;
const MAIN_COMMENT_COUNT = 3;
const EXPANDED_COMMENT_COUNT = 5;
const ALLOWED_ATTACHMENT_TYPES = new Set([
  "application/json",
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/markdown",
  "text/plain",
]);
const ATTACHMENT_ACCEPT = Array.from(ALLOWED_ATTACHMENT_TYPES).join(",");
const EMPTY_ATTACHMENT_DRAFTS: ForumAttachmentDraft[] = [];

interface ForumAttachmentDraft {
  id: string;
  file: File;
  previewUrl: string | null;
}

interface ForumEditDraft {
  title: string;
  body: string;
}

function initialsFor(value: string | null): string {
  const source = value?.trim() || "User";
  return source
    .split(/\s+|@/)
    .map((word) => word[0] ?? "")
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

function kindLabel(kind: ForumPostKind): string {
  switch (kind) {
    case "issue":
      return "Issue";
    case "showcase":
      return "Showcase";
    case "question":
      return "Question";
    case "request":
      return "Request";
  }
}

function ForumKindBadge({ kind }: { kind: ForumPostKind }) {
  const Icon = iconForKind(kind);
  return (
    <Badge variant={kind === "issue" ? "destructive" : "secondary"} className="inline-flex items-center gap-1.5">
      <Icon className="size-3" aria-hidden />
      {kindLabel(kind)}
    </Badge>
  );
}

function replacePost(posts: ForumPost[], updated: ForumPost): ForumPost[] {
  const next = posts.map((post) => (post.id === updated.id ? updated : post));
  return next.some((post) => post.id === updated.id) ? next : [updated, ...next];
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  const kib = sizeBytes / 1024;
  if (kib < 1024) return `${Math.round(kib)} KB`;
  return `${(kib / 1024).toFixed(1)} MB`;
}

function makeAttachmentDraft(file: File): ForumAttachmentDraft {
  return {
    id: uuid(),
    file,
    previewUrl: isImageMimeType(file.type) ? URL.createObjectURL(file) : null,
  };
}

function ForumBody({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(linkifyBareUrls(text)), [text]);
  return (
    <div
      className={cn("prose-chat-markdown max-w-none text-foreground", className)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: markdown.ts escapes input first and only emits its own tags
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function sortBestComments(comments: ForumComment[]): ForumComment[] {
  return [...comments].sort((a, b) => {
    if (b.upvoteCount !== a.upvoteCount) return b.upvoteCount - a.upvoteCount;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });
}

export function ForumPage() {
  const { postId } = useParams<{ postId?: string }>();
  const navigate = useNavigate();
  const currentUser = useAuthStore((s) => s.user);
  const [posts, setPosts] = useState<ForumPost[]>([]);
  const [feedSort, setFeedSort] = useState<ForumSort>("popular");
  const [expandedCommentPosts, setExpandedCommentPosts] = useState<Record<string, boolean>>({});
  const [editDrafts, setEditDrafts] = useState<Record<string, ForumEditDraft>>({});
  const [commentEditDrafts, setCommentEditDrafts] = useState<Record<string, string>>({});
  const [form, setForm] = useState(EMPTY_FORM);
  const [attachmentDrafts, setAttachmentDrafts] = useState<ForumAttachmentDraft[]>([]);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [commentAttachmentDrafts, setCommentAttachmentDrafts] = useState<Record<string, ForumAttachmentDraft[]>>({});
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [busyPostId, setBusyPostId] = useState<string | null>(null);
  const [busyCommentId, setBusyCommentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentDraftsRef = useRef<ForumAttachmentDraft[]>([]);

  const selectedPost = postId ? posts.find((post) => post.id === postId) : null;
  const composerLinks = useMemo(() => extractForumPreviewLinks(form.body), [form.body]);
  const inferredKind = useMemo(
    () => inferForumPostKind({ ...form, attachmentCount: attachmentDrafts.length }),
    [attachmentDrafts.length, form],
  );

  const filteredPosts = useMemo(() => {
    if (postId) return selectedPost ? [selectedPost] : [];
    // Mirror the backend sink (ORDER BY status='done' ASC): resolved posts drop to
    // the very bottom immediately on toggle, keeping the server order otherwise
    // (Array.prototype.sort is stable).
    return [...posts].sort((a, b) => Number(a.status === "done") - Number(b.status === "done"));
  }, [postId, posts, selectedPost]);

  const stats = useMemo(
    () => ({
      posts: posts.length,
      upvotes: posts.reduce((sum, post) => sum + post.upvoteCount, 0),
      comments: posts.reduce((sum, post) => sum + post.commentCount, 0),
    }),
    [posts],
  );

  const refresh = useCallback(async (nextSort: ForumSort) => {
    setLoading(true);
    setError(null);
    try {
      const result = await listForumPosts({ sort: nextSort });
      setPosts(result.posts);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load forum";
      setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh(feedSort);
  }, [feedSort, refresh]);

  useEffect(() => {
    attachmentDraftsRef.current = attachmentDrafts;
  }, [attachmentDrafts]);

  useEffect(() => {
    return () => {
      for (const draft of attachmentDraftsRef.current) {
        if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      }
    };
  }, []);

  const clearAttachmentDrafts = useCallback(() => {
    setAttachmentDrafts((current) => {
      for (const draft of current) {
        if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      }
      return [];
    });
  }, []);

  const removeAttachmentDraft = useCallback((draftId: string) => {
    setAttachmentDrafts((current) => {
      const removed = current.find((draft) => draft.id === draftId);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return current.filter((draft) => draft.id !== draftId);
    });
  }, []);

  const addAttachmentFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    setAttachmentDrafts((current) => {
      const next = [...current];
      let rejected = 0;
      for (const file of files) {
        if (
          next.length >= MAX_ATTACHMENTS_PER_POST ||
          !ALLOWED_ATTACHMENT_TYPES.has(file.type) ||
          file.size > MAX_ATTACHMENT_BYTES
        ) {
          rejected += 1;
          continue;
        }
        next.push(makeAttachmentDraft(file));
      }
      if (rejected > 0) {
        toast.error("Some files were not attached. Use images, PDF, JSON, Markdown, or text under 10 MB.");
      }
      return next;
    });
  }, []);

  const submitPost = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    let createdPost: ForumPost | null = null;
    try {
      createdPost = await createForumPost({ ...form, kind: inferredKind });
      let postWithAttachments = createdPost;
      for (const draft of attachmentDrafts) {
        postWithAttachments = await uploadForumAttachment(postWithAttachments.id, draft.file);
      }
      setPosts((current) => [postWithAttachments, ...current.filter((post) => post.id !== postWithAttachments.id)]);
      setForm(EMPTY_FORM);
      clearAttachmentDrafts();
      toast.success(`${kindLabel(postWithAttachments.kind)} posted`);
    } catch (err) {
      if (createdPost) {
        const fallbackPost = createdPost;
        setPosts((current) => [fallbackPost, ...current.filter((post) => post.id !== fallbackPost.id)]);
      }
      toast.error(`Could not post: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setSubmitting(false);
    }
  }, [attachmentDrafts, clearAttachmentDrafts, form, inferredKind, submitting]);

  const togglePostVote = useCallback(async (post: ForumPost) => {
    setBusyPostId(post.id);
    try {
      const updated = post.upvotedByMe ? await removeForumUpvote(post.id) : await upvoteForumPost(post.id);
      setPosts((current) => replacePost(current, updated));
    } catch (err) {
      toast.error(`Could not update vote: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusyPostId(null);
    }
  }, []);

  const toggleCommentVote = useCallback(async (comment: ForumComment) => {
    setBusyCommentId(comment.id);
    try {
      const updated = comment.upvotedByMe
        ? await removeForumCommentUpvote(comment.id)
        : await upvoteForumComment(comment.id);
      setPosts((current) => replacePost(current, updated));
    } catch (err) {
      toast.error(`Could not update comment vote: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusyCommentId(null);
    }
  }, []);

  const addCommentAttachmentFiles = useCallback((targetPostId: string, files: File[]) => {
    if (files.length === 0) return;
    setCommentAttachmentDrafts((current) => {
      const existing = current[targetPostId] ?? [];
      const next = [...existing];
      let rejected = 0;
      for (const file of files) {
        if (
          next.length >= MAX_ATTACHMENTS_PER_POST ||
          !ALLOWED_ATTACHMENT_TYPES.has(file.type) ||
          file.size > MAX_ATTACHMENT_BYTES
        ) {
          rejected += 1;
          continue;
        }
        next.push(makeAttachmentDraft(file));
      }
      if (rejected > 0) {
        toast.error("Some files were not attached. Use images, PDF, JSON, Markdown, or text under 10 MB.");
      }
      return { ...current, [targetPostId]: next };
    });
  }, []);

  const removeCommentAttachmentDraft = useCallback((targetPostId: string, draftId: string) => {
    setCommentAttachmentDrafts((current) => {
      const existing = current[targetPostId] ?? [];
      const removed = existing.find((draft) => draft.id === draftId);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return { ...current, [targetPostId]: existing.filter((draft) => draft.id !== draftId) };
    });
  }, []);

  const clearCommentAttachmentDrafts = useCallback((targetPostId: string) => {
    setCommentAttachmentDrafts((current) => {
      for (const draft of current[targetPostId] ?? []) {
        if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      }
      const { [targetPostId]: _removed, ...rest } = current;
      return rest;
    });
  }, []);

  const submitComment = useCallback(
    async (targetPostId: string) => {
      const body = commentDrafts[targetPostId]?.trim();
      if (!body) return;
      const drafts = commentAttachmentDrafts[targetPostId] ?? [];
      const beforeIds = new Set(
        (posts.find((post) => post.id === targetPostId)?.comments ?? []).map((comment) => comment.id),
      );
      setBusyPostId(targetPostId);
      try {
        let updated = await createForumComment(targetPostId, { body });
        if (drafts.length > 0) {
          const newComment = updated.comments.find(
            (comment) => !beforeIds.has(comment.id) && comment.createdBy === currentUser?.id,
          );
          if (newComment) {
            for (const draft of drafts) {
              updated = await uploadForumCommentAttachment(newComment.id, draft.file);
            }
          }
        }
        setPosts((current) => replacePost(current, updated));
        setCommentDrafts((current) => ({ ...current, [targetPostId]: "" }));
        clearCommentAttachmentDrafts(targetPostId);
      } catch (err) {
        toast.error(`Could not comment: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusyPostId(null);
      }
    },
    [clearCommentAttachmentDrafts, commentAttachmentDrafts, commentDrafts, currentUser?.id, posts],
  );

  const setPostResolved = useCallback(async (post: ForumPost, resolved: boolean) => {
    setBusyPostId(post.id);
    try {
      const updated = await updateForumPostStatus(post.id, resolved ? "done" : "open");
      setPosts((current) => replacePost(current, updated));
      toast.success(resolved ? "Marked as resolved" : "Reopened");
    } catch (err) {
      toast.error(`Could not update status: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusyPostId(null);
    }
  }, []);

  const startEditPost = useCallback((post: ForumPost) => {
    setEditDrafts((current) => ({ ...current, [post.id]: { title: post.title, body: post.body } }));
  }, []);

  const cancelEditPost = useCallback((targetPostId: string) => {
    setEditDrafts((current) => {
      const { [targetPostId]: _removed, ...rest } = current;
      return rest;
    });
  }, []);

  const updateEditDraft = useCallback((targetPostId: string, draft: ForumEditDraft) => {
    setEditDrafts((current) => ({ ...current, [targetPostId]: draft }));
  }, []);

  const saveEditedPost = useCallback(
    async (post: ForumPost) => {
      const draft = editDrafts[post.id];
      if (!draft || busyPostId) return;
      const title = draft.title.trim();
      const body = draft.body.trim();
      if (!title || !body) return;
      setBusyPostId(post.id);
      try {
        const updated = await updateForumPost(post.id, {
          title,
          body,
          kind: inferForumPostKind({ title, body, attachmentCount: post.attachments.length }),
        });
        setPosts((current) => replacePost(current, updated));
        cancelEditPost(post.id);
        toast.success("Post updated");
      } catch (err) {
        toast.error(`Could not update post: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusyPostId(null);
      }
    },
    [busyPostId, cancelEditPost, editDrafts],
  );

  const deletePost = useCallback(
    async (targetPostId: string) => {
      if (busyPostId || !window.confirm("Delete this post?")) return;
      setBusyPostId(targetPostId);
      try {
        await deleteForumPost(targetPostId);
        setPosts((current) => current.filter((post) => post.id !== targetPostId));
        setEditDrafts((current) => {
          const { [targetPostId]: _removed, ...rest } = current;
          return rest;
        });
        if (postId === targetPostId) navigate("/forum");
        toast.success("Post deleted");
      } catch (err) {
        toast.error(`Could not delete post: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusyPostId(null);
      }
    },
    [busyPostId, navigate, postId],
  );

  const startEditComment = useCallback((comment: ForumComment) => {
    setCommentEditDrafts((current) => ({ ...current, [comment.id]: comment.body }));
  }, []);

  const cancelEditComment = useCallback((commentId: string) => {
    setCommentEditDrafts((current) => {
      const { [commentId]: _removed, ...rest } = current;
      return rest;
    });
  }, []);

  const updateCommentEditDraft = useCallback((commentId: string, value: string) => {
    setCommentEditDrafts((current) => ({ ...current, [commentId]: value }));
  }, []);

  const saveEditedComment = useCallback(
    async (comment: ForumComment) => {
      const draft = commentEditDrafts[comment.id];
      if (draft === undefined || busyCommentId) return;
      const body = draft.trim();
      if (!body) return;
      setBusyCommentId(comment.id);
      try {
        const updated = await updateForumComment(comment.id, { body });
        setPosts((current) => replacePost(current, updated));
        cancelEditComment(comment.id);
        toast.success("Comment updated");
      } catch (err) {
        toast.error(`Could not update comment: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusyCommentId(null);
      }
    },
    [busyCommentId, cancelEditComment, commentEditDrafts],
  );

  const deleteComment = useCallback(
    async (comment: ForumComment) => {
      if (busyCommentId || !window.confirm("Delete this comment?")) return;
      setBusyCommentId(comment.id);
      try {
        const updated = await deleteForumComment(comment.id);
        setPosts((current) => replacePost(current, updated));
        cancelEditComment(comment.id);
        toast.success("Comment deleted");
      } catch (err) {
        toast.error(`Could not delete comment: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusyCommentId(null);
      }
    },
    [busyCommentId, cancelEditComment],
  );

  const formReady = form.title.trim().length > 0 && form.body.trim().length > 0 && !submitting;
  const isThreadView = Boolean(postId);

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] pt-[max(1.5rem,var(--app-inset-top))] pb-[max(1.5rem,var(--app-inset-bottom))] text-foreground md:pl-[max(1.5rem,var(--app-inset-left))] md:pr-[max(1.5rem,var(--app-inset-right))] md:pt-[max(2rem,var(--app-inset-top))] md:pb-[max(2rem,var(--app-inset-bottom))]">
      <div className="mx-auto flex w-full max-w-wide flex-col gap-5">
        <header className="flex flex-col gap-4 border-b border-border pb-5 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            {isThreadView ? (
              <Button type="button" size="icon-sm" variant="ghost" onClick={() => navigate("/forum")}>
                <ChevronLeft className="size-4" aria-hidden />
                <span className="sr-only">Back to forum</span>
              </Button>
            ) : (
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
                <MessageSquare className="size-4 text-muted-foreground" aria-hidden />
              </div>
            )}
            <div className="min-w-0">
              <h1 className="font-heading text-2xl font-semibold tracking-tight">
                {isThreadView ? "Forum Thread" : "Forum"}
              </h1>
              <p className="text-sm text-muted-foreground">
                Requests, questions, showcases, issues, comments, and votes.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{stats.posts} posts</Badge>
            <Badge variant="secondary">{stats.upvotes} post upvotes</Badge>
            <Badge variant="secondary">{stats.comments} comments</Badge>
          </div>
        </header>

        {!isThreadView && (
          <ForumComposer
            form={form}
            inferredKind={inferredKind}
            attachmentDrafts={attachmentDrafts}
            previewLinks={composerLinks}
            formReady={formReady}
            submitting={submitting}
            attachmentInputRef={attachmentInputRef}
            onFormChange={setForm}
            onAddAttachmentFiles={addAttachmentFiles}
            onRemoveAttachment={removeAttachmentDraft}
            onSubmit={() => void submitPost()}
          />
        )}

        {!isThreadView && <ForumSortControls sort={feedSort} onChange={setFeedSort} />}

        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium text-foreground">
            {isThreadView ? "All comments" : `${filteredPosts.length} ${filteredPosts.length === 1 ? "post" : "posts"}`}
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={() => void refresh(feedSort)} disabled={loading}>
            {loading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Refresh
          </Button>
        </div>

        {error && (
          <div
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            role="alert"
          >
            {error}
          </div>
        )}

        {loading && posts.length === 0 ? (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Loading forum
          </div>
        ) : isThreadView && !selectedPost ? (
          <div className="rounded-lg border border-dashed border-border bg-card px-4 py-8 text-sm text-muted-foreground">
            Thread not found.
          </div>
        ) : filteredPosts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border bg-card px-4 py-8 text-sm text-muted-foreground">
            No posts in this category yet.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-card">
            {filteredPosts.map((post) => (
              <ForumPostCard
                key={post.id}
                post={post}
                isThreadView={isThreadView}
                canManage={currentUser?.role === "admin" || post.createdBy === currentUser?.id}
                currentUserId={currentUser?.id ?? null}
                isAdmin={currentUser?.role === "admin"}
                editDraft={editDrafts[post.id] ?? null}
                commentEditDrafts={commentEditDrafts}
                commentsExpanded={expandedCommentPosts[post.id] === true}
                busyPost={busyPostId === post.id}
                busyCommentId={busyCommentId}
                commentDraft={commentDrafts[post.id] ?? ""}
                commentAttachmentDrafts={commentAttachmentDrafts[post.id] ?? EMPTY_ATTACHMENT_DRAFTS}
                onSetResolved={(resolved) => void setPostResolved(post, resolved)}
                onAddCommentAttachments={(files) => addCommentAttachmentFiles(post.id, files)}
                onRemoveCommentAttachment={(draftId) => removeCommentAttachmentDraft(post.id, draftId)}
                onStartEdit={() => startEditPost(post)}
                onCancelEdit={() => cancelEditPost(post.id)}
                onEditDraft={(draft) => updateEditDraft(post.id, draft)}
                onSaveEdit={() => void saveEditedPost(post)}
                onDeletePost={() => void deletePost(post.id)}
                onTogglePostVote={() => void togglePostVote(post)}
                onToggleCommentVote={(comment) => void toggleCommentVote(comment)}
                onStartEditComment={(comment) => startEditComment(comment)}
                onCancelEditComment={(commentId) => cancelEditComment(commentId)}
                onEditCommentDraft={(commentId, value) => updateCommentEditDraft(commentId, value)}
                onSaveEditComment={(comment) => void saveEditedComment(comment)}
                onDeleteComment={(comment) => void deleteComment(comment)}
                onExpandComments={() => setExpandedCommentPosts((current) => ({ ...current, [post.id]: true }))}
                onCommentDraft={(value) => setCommentDrafts((current) => ({ ...current, [post.id]: value }))}
                onSubmitComment={() => void submitComment(post.id)}
              />
            ))}
          </div>
        )}
      </div>
    </main>
  );
}

function ForumComposer({
  form,
  inferredKind,
  attachmentDrafts,
  previewLinks,
  formReady,
  submitting,
  attachmentInputRef,
  onFormChange,
  onAddAttachmentFiles,
  onRemoveAttachment,
  onSubmit,
}: {
  form: typeof EMPTY_FORM;
  inferredKind: ForumPostKind;
  attachmentDrafts: ForumAttachmentDraft[];
  previewLinks: ForumPreviewLink[];
  formReady: boolean;
  submitting: boolean;
  attachmentInputRef: MutableRefObject<HTMLInputElement | null>;
  onFormChange: (form: typeof EMPTY_FORM) => void;
  onAddAttachmentFiles: (files: File[]) => void;
  onRemoveAttachment: (draftId: string) => void;
  onSubmit: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [autoTitle, setAutoTitle] = useState<string | null>(null);
  const wasSubmittingRef = useRef(false);
  const hasDraft =
    form.title.trim().length > 0 ||
    form.body.trim().length > 0 ||
    attachmentDrafts.length > 0 ||
    previewLinks.length > 0;

  useEffect(() => {
    if (wasSubmittingRef.current && !submitting && !hasDraft) {
      setExpanded(false);
    }
    wasSubmittingRef.current = submitting;
  }, [hasDraft, submitting]);

  useEffect(() => {
    if (!form.title && !form.body) setAutoTitle(null);
  }, [form.body, form.title]);

  const updateTitle = (title: string) => {
    if (title !== autoTitle) setAutoTitle(null);
    onFormChange({ ...form, title });
  };

  const updateBody = (body: string) => {
    const suggestedTitle = titleFromSharedForumLink(body);
    const shouldApplyTitle = Boolean(suggestedTitle && (!form.title.trim() || form.title === autoTitle));
    if (shouldApplyTitle) setAutoTitle(suggestedTitle);
    onFormChange({ ...form, body, title: shouldApplyTitle ? (suggestedTitle ?? form.title) : form.title });
  };

  if (!expanded && !hasDraft) {
    return (
      <Card className="gap-0 overflow-hidden" padding="none">
        <button
          type="button"
          className="flex w-full items-center gap-3 p-3 text-left transition-colors hover:bg-muted md:p-4"
          onClick={() => setExpanded(true)}
        >
          <ForumKindBadge kind={inferredKind} />
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">Write a post...</span>
          <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </Card>
    );
  }

  return (
    <Card className="gap-0 overflow-hidden" padding="none">
      <div className="flex flex-col gap-4 p-4 md:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ForumKindBadge kind={inferredKind} />
        </div>
        <div className="grid gap-3">
          <Input
            value={form.title}
            maxLength={160}
            onChange={(event) => updateTitle(event.target.value)}
            placeholder="Write a title..."
          />
          <Textarea
            value={form.body}
            maxLength={5000}
            rows={4}
            onChange={(event) => updateBody(event.target.value)}
            onPaste={(event) => {
              const files = getClipboardFiles(event.clipboardData);
              if (files.length > 0) {
                event.preventDefault();
                onAddAttachmentFiles(files);
              }
            }}
            placeholder="Write a post or paste an Awesomic generation link..."
            className="min-h-32"
          />
        </div>
        {(previewLinks.length > 0 || attachmentDrafts.length > 0) && (
          <div className="grid gap-3 lg:grid-cols-2">
            {previewLinks.map((link) => (
              <ForumLinkPreview key={link.url} link={link} />
            ))}
            {attachmentDrafts.map((draft) => (
              <AttachmentDraftRow key={draft.id} draft={draft} onRemove={() => onRemoveAttachment(draft.id)} />
            ))}
          </div>
        )}
        <input
          ref={attachmentInputRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          aria-label="Attach forum files"
          className="hidden"
          onChange={(event) => {
            onAddAttachmentFiles(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting || attachmentDrafts.length >= MAX_ATTACHMENTS_PER_POST}
            onClick={() => attachmentInputRef.current?.click()}
          >
            <Paperclip className="size-3.5" aria-hidden />
            Attach
          </Button>
          <Button type="button" onClick={onSubmit} disabled={!formReady}>
            {submitting ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Send className="size-4" aria-hidden />
            )}
            {submitting && attachmentDrafts.length > 0 ? "Uploading..." : "Post"}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function ForumSortControls({ sort, onChange }: { sort: ForumSort; onChange: (sort: ForumSort) => void }) {
  return (
    <nav aria-label="Forum sort" className="overflow-x-auto border-b border-border">
      <div className="flex min-w-max items-center gap-2 pb-3">
        <Button
          type="button"
          size="sm"
          variant={sort === "popular" ? "default" : "outline"}
          onClick={() => onChange("popular")}
        >
          <Triangle className="size-3.5" aria-hidden />
          Top
        </Button>
        <Button
          type="button"
          size="sm"
          variant={sort === "new" ? "default" : "outline"}
          onClick={() => onChange("new")}
        >
          <CalendarDays className="size-3.5" aria-hidden />
          Recent
        </Button>
      </div>
    </nav>
  );
}

function ForumPostCard({
  post,
  isThreadView,
  canManage,
  currentUserId,
  isAdmin,
  editDraft,
  commentEditDrafts,
  commentsExpanded,
  busyPost,
  busyCommentId,
  commentDraft,
  commentAttachmentDrafts,
  onSetResolved,
  onAddCommentAttachments,
  onRemoveCommentAttachment,
  onStartEdit,
  onCancelEdit,
  onEditDraft,
  onSaveEdit,
  onDeletePost,
  onTogglePostVote,
  onToggleCommentVote,
  onStartEditComment,
  onCancelEditComment,
  onEditCommentDraft,
  onSaveEditComment,
  onDeleteComment,
  onExpandComments,
  onCommentDraft,
  onSubmitComment,
}: {
  post: ForumPost;
  isThreadView: boolean;
  canManage: boolean;
  currentUserId: string | null;
  isAdmin: boolean;
  editDraft: ForumEditDraft | null;
  commentEditDrafts: Record<string, string>;
  commentsExpanded: boolean;
  busyPost: boolean;
  busyCommentId: string | null;
  commentDraft: string;
  commentAttachmentDrafts: ForumAttachmentDraft[];
  onSetResolved: (resolved: boolean) => void;
  onAddCommentAttachments: (files: File[]) => void;
  onRemoveCommentAttachment: (draftId: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onEditDraft: (draft: ForumEditDraft) => void;
  onSaveEdit: () => void;
  onDeletePost: () => void;
  onTogglePostVote: () => void;
  onToggleCommentVote: (comment: ForumComment) => void;
  onStartEditComment: (comment: ForumComment) => void;
  onCancelEditComment: (commentId: string) => void;
  onEditCommentDraft: (commentId: string, value: string) => void;
  onSaveEditComment: (comment: ForumComment) => void;
  onDeleteComment: (comment: ForumComment) => void;
  onExpandComments: () => void;
  onCommentDraft: (value: string) => void;
  onSubmitComment: () => void;
}) {
  const editing = editDraft !== null;
  const visibleTitle = editDraft?.title ?? post.title;
  const visibleBody = editDraft?.body ?? post.body;
  const previewLinks = extractForumPreviewLinks(visibleBody);
  const editKind = editDraft
    ? inferForumPostKind({ title: editDraft.title, body: editDraft.body, attachmentCount: post.attachments.length })
    : post.kind;
  const editReady = Boolean(editDraft?.title.trim() && editDraft.body.trim()) && !busyPost;
  const bestComments = sortBestComments(post.comments);
  const comments = isThreadView
    ? post.comments
    : bestComments.slice(0, commentsExpanded ? EXPANDED_COMMENT_COUNT : MAIN_COMMENT_COUNT);
  const hiddenMainComments = Math.max(0, Math.min(EXPANDED_COMMENT_COUNT, bestComments.length) - comments.length);

  return (
    <article className="flex flex-col gap-4 p-4 md:p-5">
      <div className="flex gap-3">
        <ForumAvatar name={post.authorName} avatarUrl={post.authorAvatarUrl} size="md" />
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
            <ForumAuthorName userId={post.createdBy} name={post.authorName} />
            <span>·</span>
            <span>{relativeTimeVerbose(post.createdAt)}</span>
            <ForumKindBadge kind={editKind} />
            <Badge
              variant={post.status === "done" ? "success" : "outline"}
              className="inline-flex items-center gap-1.5"
            >
              {post.status === "done" && <CheckCircle2 className="size-3" aria-hidden />}
              {post.status === "done" ? "Resolved" : post.status}
            </Badge>
          </div>
          {editing ? (
            <Input
              value={visibleTitle}
              maxLength={160}
              disabled={busyPost}
              onChange={(event) => onEditDraft({ title: event.target.value, body: visibleBody })}
              aria-label="Post title"
            />
          ) : (
            <Link
              to={`/forum/${post.id}`}
              className="font-heading text-lg font-semibold leading-tight underline-offset-4 hover:underline"
            >
              {post.title}
            </Link>
          )}
        </div>
        <div className="flex shrink-0 items-start gap-2">
          {isAdmin && !editing && (
            <Button
              type="button"
              size="sm"
              variant={post.status === "done" ? "outline" : "secondary"}
              disabled={busyPost}
              onClick={() => onSetResolved(post.status !== "done")}
            >
              {busyPost ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : post.status === "done" ? (
                <RotateCcw className="size-3.5" aria-hidden />
              ) : (
                <CheckCircle2 className="size-3.5" aria-hidden />
              )}
              {post.status === "done" ? "Reopen" : "Mark resolved"}
            </Button>
          )}
          {canManage && !editing && (
            <div className="flex items-center gap-1">
              <Button type="button" size="icon-sm" variant="ghost" onClick={onStartEdit}>
                <Pencil className="size-3.5" aria-hidden />
                <span className="sr-only">Edit post</span>
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" disabled={busyPost} onClick={onDeletePost}>
                {busyPost ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <Trash2 className="size-3.5" aria-hidden />
                )}
                <span className="sr-only">Delete post</span>
              </Button>
            </div>
          )}
          {!editing && (
            <PostVoteButton
              count={post.upvoteCount}
              active={post.upvotedByMe}
              busy={busyPost}
              onClick={onTogglePostVote}
            />
          )}
        </div>
      </div>

      {editing ? (
        <div className="grid gap-3">
          <Textarea
            value={visibleBody}
            maxLength={5000}
            rows={5}
            disabled={busyPost}
            onChange={(event) => onEditDraft({ title: visibleTitle, body: event.target.value })}
            aria-label="Post body"
            className="min-h-32"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busyPost} onClick={onCancelEdit}>
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={!editReady} onClick={onSaveEdit}>
              {busyPost && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Save
            </Button>
          </div>
        </div>
      ) : (
        <ForumBody text={post.body} className={cn(!isThreadView && "max-h-48 overflow-hidden")} />
      )}

      {previewLinks.length > 0 && <ForumLinkPreviewList links={previewLinks} />}
      {post.attachments.length > 0 && <ForumAttachmentList attachments={post.attachments} />}

      <div className="flex flex-wrap items-center gap-4 text-sm text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <MessageCircle className="size-4" aria-hidden />
          {post.commentCount} comments
        </span>
        {!isThreadView && (
          <Link to={`/forum/${post.id}`} className="font-medium text-foreground underline-offset-4 hover:underline">
            Open thread
          </Link>
        )}
      </div>

      <div className="flex flex-col gap-3 border-t border-border pt-4">
        {comments.length > 0 && (
          <div className="flex flex-col gap-3">
            {comments.map((comment) => (
              <ForumCommentRow
                key={comment.id}
                comment={comment}
                busy={busyCommentId === comment.id}
                canManage={isAdmin || comment.createdBy === currentUserId}
                editingBody={commentEditDrafts[comment.id] ?? null}
                onToggleVote={() => onToggleCommentVote(comment)}
                onStartEdit={() => onStartEditComment(comment)}
                onCancelEdit={() => onCancelEditComment(comment.id)}
                onEditDraft={(value) => onEditCommentDraft(comment.id, value)}
                onSaveEdit={() => onSaveEditComment(comment)}
                onDelete={() => onDeleteComment(comment)}
              />
            ))}
          </div>
        )}
        {!isThreadView && hiddenMainComments > 0 && (
          <Button type="button" size="sm" variant="ghost" className="self-start" onClick={onExpandComments}>
            <Plus className="size-3.5" aria-hidden />
            Show {hiddenMainComments} more top comments
          </Button>
        )}
        {!isThreadView && post.commentCount > comments.length && (
          <Button asChild size="sm" variant="link" className="self-start">
            <Link to={`/forum/${post.id}`}>View all {post.commentCount} comments</Link>
          </Button>
        )}
        <ForumCommentComposer
          value={commentDraft}
          attachmentDrafts={commentAttachmentDrafts}
          busy={busyPost}
          onChange={onCommentDraft}
          onAddAttachments={onAddCommentAttachments}
          onRemoveAttachment={onRemoveCommentAttachment}
          onSubmit={onSubmitComment}
        />
      </div>
    </article>
  );
}

function MarkdownToolbar({
  textareaRef,
  value,
  onChange,
  disabled,
}: {
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const wrapSelection = (markers: string, placeholder: string) => {
    const ta = textareaRef.current;
    const start = ta?.selectionStart ?? value.length;
    const end = ta?.selectionEnd ?? value.length;
    const selected = value.slice(start, end) || placeholder;
    onChange(value.slice(0, start) + markers + selected + markers + value.slice(end));
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      const caret = start + markers.length;
      node.focus();
      node.setSelectionRange(caret, caret + selected.length);
    });
  };

  const prefixLines = () => {
    const ta = textareaRef.current;
    const start = ta?.selectionStart ?? value.length;
    const end = ta?.selectionEnd ?? value.length;
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const block = value.slice(lineStart, end) || "List item";
    const prefixed = block
      .split("\n")
      .map((line) => (line.startsWith("- ") ? line : `- ${line}`))
      .join("\n");
    onChange(value.slice(0, lineStart) + prefixed + value.slice(end));
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(lineStart, lineStart + prefixed.length);
    });
  };

  return (
    <div className="flex items-center gap-0.5">
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => wrapSelection("**", "bold text")}
      >
        <Bold className="size-3.5" aria-hidden />
        <span className="sr-only">Bold</span>
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => wrapSelection("*", "italic text")}
      >
        <Italic className="size-3.5" aria-hidden />
        <span className="sr-only">Italic</span>
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={prefixLines}
      >
        <List className="size-3.5" aria-hidden />
        <span className="sr-only">Bullet list</span>
      </Button>
    </div>
  );
}

function ForumCommentComposer({
  value,
  attachmentDrafts,
  busy,
  onChange,
  onAddAttachments,
  onRemoveAttachment,
  onSubmit,
}: {
  value: string;
  attachmentDrafts: ForumAttachmentDraft[];
  busy: boolean;
  onChange: (value: string) => void;
  onAddAttachments: (files: File[]) => void;
  onRemoveAttachment: (draftId: string) => void;
  onSubmit: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const canSubmit = value.trim().length > 0 && !busy;

  return (
    <div className="flex flex-col gap-2">
      {attachmentDrafts.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {attachmentDrafts.map((draft) => (
            <AttachmentDraftRow key={draft.id} draft={draft} onRemove={() => onRemoveAttachment(draft.id)} />
          ))}
        </div>
      )}
      <MarkdownToolbar textareaRef={textareaRef} value={value} onChange={onChange} disabled={busy} />
      <div className="flex items-end gap-2">
        <Textarea
          ref={textareaRef}
          value={value}
          maxLength={3000}
          rows={1}
          placeholder="Write a comment... (Cmd/Ctrl+Enter to send)"
          className="max-h-40 min-h-7 !py-0.5 leading-5"
          onChange={(event) => onChange(event.target.value)}
          onPaste={(event) => {
            const files = getClipboardFiles(event.clipboardData);
            if (files.length > 0) {
              event.preventDefault();
              onAddAttachments(files);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              if (canSubmit) onSubmit();
            }
          }}
        />
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          aria-label="Attach comment files"
          className="hidden"
          onChange={(event) => {
            onAddAttachments(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="outline"
          disabled={busy || attachmentDrafts.length >= MAX_ATTACHMENTS_PER_POST}
          onClick={() => inputRef.current?.click()}
        >
          <Paperclip className="size-4" aria-hidden />
          <span className="sr-only">Attach files</span>
        </Button>
        <Button type="button" size="icon" disabled={!canSubmit} onClick={onSubmit}>
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Send className="size-4" aria-hidden />}
          <span className="sr-only">Add comment</span>
        </Button>
      </div>
    </div>
  );
}

function ForumCommentRow({
  comment,
  busy,
  canManage,
  editingBody,
  onToggleVote,
  onStartEdit,
  onCancelEdit,
  onEditDraft,
  onSaveEdit,
  onDelete,
}: {
  comment: ForumComment;
  busy: boolean;
  canManage: boolean;
  editingBody: string | null;
  onToggleVote: () => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onEditDraft: (value: string) => void;
  onSaveEdit: () => void;
  onDelete: () => void;
}) {
  const editing = editingBody !== null;
  const editReady = Boolean(editingBody?.trim()) && !busy;
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  return (
    <div className="group flex gap-3">
      <ForumAvatar name={comment.authorName} avatarUrl={comment.authorAvatarUrl} size="sm" />
      <div className="min-w-0 flex-1 rounded-lg bg-muted px-3 py-2">
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <ForumAuthorName userId={comment.createdBy} name={comment.authorName} />
          <span>·</span>
          <span>{relativeTimeVerbose(comment.createdAt)}</span>
          {canManage && !editing && (
            <span
              className={cn(
                "ml-auto flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100",
                TABLET_TOUCH_REVEAL,
              )}
            >
              <Button type="button" size="icon-sm" variant="ghost" onClick={onStartEdit}>
                <Pencil className="size-3.5" aria-hidden />
                <span className="sr-only">Edit comment</span>
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" disabled={busy} onClick={onDelete}>
                {busy ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <Trash2 className="size-3.5" aria-hidden />
                )}
                <span className="sr-only">Delete comment</span>
              </Button>
            </span>
          )}
        </div>
        {editing ? (
          <div className="grid gap-2">
            <MarkdownToolbar
              textareaRef={editTextareaRef}
              value={editingBody ?? ""}
              onChange={onEditDraft}
              disabled={busy}
            />
            <Textarea
              ref={editTextareaRef}
              value={editingBody ?? ""}
              maxLength={3000}
              rows={3}
              disabled={busy}
              onChange={(event) => onEditDraft(event.target.value)}
              aria-label="Comment body"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancelEdit}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={!editReady} onClick={onSaveEdit}>
                {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                Save
              </Button>
            </div>
          </div>
        ) : (
          <>
            <ForumBody text={comment.body} />
            {comment.attachments.length > 0 && (
              <div className="mt-2">
                <ForumAttachmentList attachments={comment.attachments} />
              </div>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onToggleVote}
              aria-pressed={comment.upvotedByMe}
              className={cn(
                "mt-2 inline-flex items-center gap-1 text-xs font-medium transition-colors disabled:opacity-50",
                comment.upvotedByMe ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {busy ? (
                <Loader2 className="size-3 animate-spin" aria-hidden />
              ) : (
                <Triangle className="size-3" aria-hidden />
              )}
              Upvote ({comment.upvoteCount})
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function PostVoteButton({
  count,
  active,
  busy,
  onClick,
}: {
  count: number;
  active: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? "default" : "outline"}
      disabled={busy}
      onClick={onClick}
      aria-pressed={active}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Triangle className="size-3.5" aria-hidden />}
      {count}
    </Button>
  );
}

function ForumLinkPreviewList({ links }: { links: ForumPreviewLink[] }) {
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      {links.map((link) => (
        <ForumLinkPreview key={link.url} link={link} />
      ))}
    </div>
  );
}

function ForumLinkPreview({ link }: { link: ForumPreviewLink }) {
  const hasGenerationPreview = Boolean(link.previewUrl);
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "group overflow-hidden rounded-lg border border-border bg-background transition-colors hover:bg-muted",
        hasGenerationPreview ? "flex min-h-96 flex-col lg:col-span-2" : "flex min-h-32",
        link.isStudio && !hasGenerationPreview && "min-h-40 lg:col-span-2",
      )}
    >
      {hasGenerationPreview ? (
        <div className="h-72 overflow-hidden border-b border-border bg-muted">
          <iframe
            src={link.previewUrl ?? undefined}
            title={link.title}
            loading="lazy"
            sandbox="allow-scripts allow-same-origin"
            referrerPolicy="no-referrer"
            className="pointer-events-none h-full w-full bg-background"
          />
        </div>
      ) : (
        <div className="flex w-24 shrink-0 items-center justify-center border-r border-border bg-muted md:w-36">
          {link.isStudio ? (
            <Sparkles className="size-8 text-foreground" aria-hidden />
          ) : (
            <LinkIcon className="size-7 text-muted-foreground" aria-hidden />
          )}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-2 p-4">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className="truncate">{link.host}</span>
          <ExternalLink className="size-3.5 shrink-0" aria-hidden />
        </div>
        <p className="font-heading text-base font-semibold leading-tight text-foreground">{link.title}</p>
        <p className="text-sm leading-5 text-muted-foreground">{link.description}</p>
        <p className="truncate text-xs font-medium text-muted-foreground">{link.pathLabel}</p>
      </div>
    </a>
  );
}

function AttachmentDraftRow({ draft, onRemove }: { draft: ForumAttachmentDraft; onRemove: () => void }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-background p-2">
      {draft.previewUrl ? (
        <img src={draft.previewUrl} alt="" className="size-16 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="flex size-16 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <FileText className="size-5" aria-hidden />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">{draft.file.name || "Attachment"}</p>
        <p className="text-xs text-muted-foreground">{formatAttachmentSize(draft.file.size)}</p>
      </div>
      <Button type="button" variant="ghost" size="icon-sm" onClick={onRemove}>
        <X className="size-3.5" aria-hidden />
        <span className="sr-only">Remove attachment</span>
      </Button>
    </div>
  );
}

function ForumAttachmentList({ attachments }: { attachments: ForumAttachment[] }) {
  const imageAttachments = attachments.filter((attachment) => isImageMimeType(attachment.mimeType));
  const fileAttachments = attachments.filter((attachment) => !isImageMimeType(attachment.mimeType));

  return (
    <div className="flex flex-col gap-3">
      {imageAttachments.length > 0 && (
        <div className="grid gap-3 md:grid-cols-2">
          {imageAttachments.map((attachment) => (
            <a
              key={attachment.id}
              href={attachment.url}
              target="_blank"
              rel="noreferrer"
              className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-background"
            >
              <img
                src={attachment.url}
                alt={attachment.fileName}
                className="h-56 w-full object-cover transition-opacity group-hover:opacity-90"
              />
              <span className="flex min-w-0 items-center gap-1.5 border-t border-border px-3 py-2 text-xs font-medium text-foreground">
                <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{attachment.fileName}</span>
              </span>
            </a>
          ))}
        </div>
      )}
      {fileAttachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {fileAttachments.map((attachment) => (
            <a
              key={attachment.id}
              href={attachment.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex max-w-full items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{attachment.fileName}</span>
              <span className="shrink-0 text-muted-foreground">{formatAttachmentSize(attachment.sizeBytes)}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function iconForKind(kind: ForumPostKind) {
  switch (kind) {
    case "issue":
      return Bug;
    case "showcase":
      return Rocket;
    case "question":
      return CircleHelp;
    case "request":
      return MessageCircle;
  }
}

function ForumAvatar({ name, avatarUrl, size }: { name: string | null; avatarUrl: string | null; size: "sm" | "md" }) {
  return (
    <Avatar size="sm" className={cn("rounded-full", size === "md" ? "size-10" : "size-7")}>
      {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
      <AvatarFallback>{initialsFor(name)}</AvatarFallback>
    </Avatar>
  );
}

function ForumAuthorName({ userId, name }: { userId: string | null; name: string | null }) {
  const label = name ?? "Someone";
  if (!userId) return <span className="font-medium text-foreground">{label}</span>;
  return (
    <Link to={`/u/${userId}`} className="font-medium text-foreground underline-offset-2 hover:underline">
      {label}
    </Link>
  );
}
