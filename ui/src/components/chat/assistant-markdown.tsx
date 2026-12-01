import {
  createContext,
  createElement,
  type MouseEvent,
  memo,
  type ReactElement,
  type ReactNode,
  useContext,
  useMemo,
} from "react";
import { buildFileDownloadUrl, buildFileUrl } from "../../api/cwd-files";
import type { ChatFileOpenOptions, PendingFileOpenState } from "../../hooks/use-trusted-preview-selection";
import {
  type GeneratedImagePreview,
  getGeneratedImagePreviewWorkspacePaths,
  resolveGeneratedImageWorkspacePath,
} from "../../lib/agent-image-previews";
import { type AssistantFileLinkReadiness, assistantFileLinkReadiness } from "../../lib/chat-file-link-readiness";
import { ruleEnclosedCopyTexts } from "../../lib/copy-ready-sections";
import { displayPaths } from "../../lib/display-paths";
import { resolveDocCitation } from "../../lib/docs-links";
import { linkifyBareUrls, MARKDOWN_TABLE_SCROLL_CLASS, renderMarkdown } from "../../lib/markdown";
import { previewTypeForPath } from "../../lib/preview-type";
import { parseShowcaseParagraph } from "../../lib/showcase-citations";
import { workspaceFailurePhrase } from "../../lib/workspace-failure";
import {
  replyFolders,
  resolveWorkspaceFileLink,
  resolveWorkspaceFolderTarget,
  workspacePathCandidates,
} from "../../lib/workspace-link";
import { useChatSessionStore } from "../../stores/chat-session-store";
import { inlineMarkdownImagePath, renderMarkdownImageParagraph } from "./assistant-markdown-image-set";
import { renderBrowserTabLink } from "./browser-tab-link";
import { ChatImageGrid, ChatVideo, chatImageLayoutFor, isChatVideo } from "./chat-image";
import { CopyReadyBlock, CornerCopyButton } from "./copy-ready-block";
import { DocCitationLink } from "./DocCitationLink";
import { FaviconLink } from "./FaviconLink";
import { splitMentions } from "./message/mention-segments";
import { ShowcaseExampleRow } from "./ShowcaseExampleRow";
import { InstalledAppNamesContext } from "./ToolUseCard";
import { WorkspaceImagePreviewCard } from "./WorkspaceImagePreviewCard";

const MARKDOWN_TAGS = new Set([
  "a",
  "blockquote",
  "code",
  "em",
  "h1",
  "h2",
  "h3",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "strong",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);
/** Top-level blocks that mark a rule-enclosed section as part of a report rather than a hand-over. */
const REPORT_SECTION_TAGS = new Set(["h1", "h2", "h3", "table"]);
/** A heading or a table; a table arrives wrapped in its scroll region, not as a bare `<table>`. */
function isReportSectionBlock(node: Element): boolean {
  return REPORT_SECTION_TAGS.has(node.tagName.toLowerCase()) || node.classList.contains(MARKDOWN_TABLE_SCROLL_CLASS);
}
/** A mentioned person inside a people-chat message: a quiet blue tint, never a link. */
const MENTION_CHIP_CLASS = "rounded-sm bg-info/10 px-0.5 font-medium text-info";
const MARKDOWN_LANGUAGE_CLASS = /^language-[a-z0-9_-]{1,20}$/i;
const EMPTY_GENERATED_IMAGE_PREVIEWS: readonly GeneratedImagePreview[] = [];
const EMPTY_GENERATED_IMAGE_PATHS: ReadonlySet<string> = new Set();
const EMPTY_FILE_WRITE_SEQS: ReadonlyMap<string, number> = new Map();
const EMPTY_FILE_READINESS: AssistantMarkdownFileReadiness["files"] = new Map();
const MAX_WORKSPACE_IMAGE_PREVIEWS_PER_MESSAGE = 4;

/**
 * What a path in an agent reply names in the project's file list — the same
 * catalog Files shows. `pending` means it is not known yet and resolves when
 * tapped; `unknown` means the chat has no project.
 */
export type WorkspaceTargetKind = "pending" | "folder" | "file" | "missing" | "unknown";

interface FolderTargetActions {
  open: ((path: string) => void) | undefined;
  kind: ((path: string) => WorkspaceTargetKind) | undefined;
}

const EMPTY_FOLDER_TARGET_ACTIONS: FolderTargetActions = { open: undefined, kind: undefined };
const PendingFileOpenContext = createContext<PendingFileOpenState>(null);
const FolderTargetContext = createContext<FolderTargetActions>(EMPTY_FOLDER_TARGET_ACTIONS);
const FirstFileWriteSeqContext = createContext<ReadonlyMap<string, number>>(EMPTY_FILE_WRITE_SEQS);
/**
 * Where the host session's running turn begins (null when none is running).
 * Supplied by the host that already holds the one resolved agent status, so this
 * renderer never reads a second status producer of its own. The default treats
 * every reply as part of a running turn.
 */
const ActiveTurnStartSeqContext = createContext<number | null>(0);

interface AssistantMarkdownProvidersProps {
  firstFileWriteSeqs: ReadonlyMap<string, number>;
  /** Derived from the host's single resolved agent status and its transcript. */
  activeTurnStartSeq: number | null;
  pendingFileOpen: PendingFileOpenState;
  /** Opens a path in Files: a folder, or the folder holding a file with that file selected. */
  onFolderClick: ((path: string) => void) | undefined;
  workspaceTargetKind: ((path: string) => WorkspaceTargetKind) | undefined;
  /** Apps the user attached in this transcript, so tool cards name them. */
  installedAppNames: ReadonlyMap<string, string>;
  children: ReactNode;
}

export function AssistantMarkdownProviders({
  firstFileWriteSeqs,
  activeTurnStartSeq,
  pendingFileOpen,
  onFolderClick,
  workspaceTargetKind,
  installedAppNames,
  children,
}: AssistantMarkdownProvidersProps): ReactElement {
  const folderTargetActions = useMemo(
    () => ({ open: onFolderClick, kind: workspaceTargetKind }),
    [workspaceTargetKind, onFolderClick],
  );

  return (
    <FirstFileWriteSeqContext.Provider value={firstFileWriteSeqs}>
      <ActiveTurnStartSeqContext.Provider value={activeTurnStartSeq}>
        <PendingFileOpenContext.Provider value={pendingFileOpen}>
          <FolderTargetContext.Provider value={folderTargetActions}>
            <InstalledAppNamesContext.Provider value={installedAppNames}>{children}</InstalledAppNamesContext.Provider>
          </FolderTargetContext.Provider>
        </PendingFileOpenContext.Provider>
      </ActiveTurnStartSeqContext.Provider>
    </FirstFileWriteSeqContext.Provider>
  );
}

interface SafeMarkdownContext {
  /** Only agent replies turn `showcase:` paragraphs into gallery examples; people's messages keep them as text. */
  showcaseExamples?: boolean;
  /** People-chat `@Name` mentions to draw as chips; absent in agent replies. */
  mentions?: readonly string[];
  /** Session whose cwd backs workspace file links; null = no in-app open. */
  sessionId: string | null;
  /** Opens a workspace file in the preview pane (FileWriteCard parity). */
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
  /** Undefined for reasoning, null for streaming, seq for a durable assistant message. */
  messageSeq?: number | null;
  files?: ReadonlyMap<string, { seq: number; deletedAt: string | null }>;
  firstFileWriteSeqs?: ReadonlyMap<string, number>;
  activeTurnStartSeq?: number | null;
  pendingFileOpen?: PendingFileOpenState;
  /** Opens a path in Files: a folder, or the folder holding a file with that file selected. */
  onFolderClick?: (path: string) => void;
  workspaceTargetKind?: (path: string) => WorkspaceTargetKind;
  /** Folders this reply names; a click hands them on to break a same-name tie. */
  replyFolders?: readonly string[];
  workspaceImagePaths?: Set<string>;
  /** Exact custom paths proven by successful imagegen results in this session. */
  generatedImageWorkspacePaths?: ReadonlySet<string>;
  /** Images this reply embeds with `![alt](path)`; they already show inline, so no fallback card repeats them. */
  inlineImagePaths?: Set<string>;
  /** Images the reply's own rich imagegen card shows; an embed of one stays a link instead of a second copy. */
  richImagePaths?: ReadonlySet<string>;
}

export interface AssistantMarkdownFileReadiness {
  files: ReadonlyMap<string, { seq: number; deletedAt: string | null }>;
  firstFileWriteSeqs: ReadonlyMap<string, number>;
  activeTurnStartSeq: number | null;
  pendingFileOpen: PendingFileOpenState;
}

/**
 * Memoized assistant-message markdown renderer.
 *
 * Both heavy passes are memoized on their real inputs:
 *   - `renderMarkdown(linkifyBareUrls(text))` (string -> HTML; also module-cached in markdown.ts)
 *   - `renderSafeMarkdownHtml(html, ...)` (DOMParser walk -> ReactNode tree)
 *
 * The ReactNode is keyed on `html` + `sessionId` + `onFileClick` so a changed
 * file-click closure or session is never served a stale tree.
 */
export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  sessionId,
  onFileClick,
  messageSeq,
  fileReadiness,
  onFolderClick,
  workspaceTargetKind,
  generatedImagePreviews = EMPTY_GENERATED_IMAGE_PREVIEWS,
  generatedImageWorkspacePaths = EMPTY_GENERATED_IMAGE_PATHS,
  showWorkspaceImagePreviews = false,
  mentions,
  showcaseExamples = false,
}: {
  text: string;
  sessionId: string | null;
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
  messageSeq?: number | null;
  fileReadiness?: AssistantMarkdownFileReadiness;
  onFolderClick?: (path: string) => void;
  workspaceTargetKind?: (path: string) => WorkspaceTargetKind;
  generatedImagePreviews?: readonly GeneratedImagePreview[];
  generatedImageWorkspacePaths?: ReadonlySet<string>;
  showWorkspaceImagePreviews?: boolean;
  /** Names of the people a chat message mentions; their `@Name` reads as a chip. */
  mentions?: readonly string[];
  /** An agent reply: a paragraph of only `showcase:<category>` tokens renders live gallery examples. */
  showcaseExamples?: boolean;
}): ReactElement {
  // A history row brings its own session's readiness: it must not re-render on every live file write.
  const activeSessionFiles = useChatSessionStore((state) => (fileReadiness ? null : state.files));
  const contextActiveTurnStartSeq = useContext(ActiveTurnStartSeqContext);
  const activePendingFileOpen = useContext(PendingFileOpenContext);
  const contextFolderTargets = useContext(FolderTargetContext);
  const activeFirstFileWriteSeqs = useContext(FirstFileWriteSeqContext);
  const files = fileReadiness?.files ?? activeSessionFiles ?? EMPTY_FILE_READINESS;
  const firstFileWriteSeqs = fileReadiness?.firstFileWriteSeqs ?? activeFirstFileWriteSeqs;
  const activeTurnStartSeq = fileReadiness ? fileReadiness.activeTurnStartSeq : contextActiveTurnStartSeq;
  const pendingFileOpen = fileReadiness ? fileReadiness.pendingFileOpen : activePendingFileOpen;
  const folderTargets = useMemo(
    () =>
      onFolderClick && workspaceTargetKind ? { open: onFolderClick, kind: workspaceTargetKind } : contextFolderTargets,
    [contextFolderTargets, workspaceTargetKind, onFolderClick],
  );
  // One linkified source feeds both the renderer and the copy-ready sections, so their rules line up.
  const source = useMemo(() => linkifyBareUrls(text), [text]);
  const html = useMemo(() => renderMarkdown(source, { images: true }), [source]);
  const copyReadyTexts = useMemo(() => ruleEnclosedCopyTexts(source), [source]);
  const folders = useMemo(() => replyFolders(source), [source]);
  const rendered = useMemo(() => {
    const workspaceImagePaths = new Set<string>();
    const inlineImagePaths = new Set<string>();
    const richPreviewPaths = getGeneratedImagePreviewWorkspacePaths(generatedImagePreviews);
    const node = renderSafeMarkdownHtml(html, copyReadyTexts, {
      sessionId,
      onFileClick,
      ...(folders.length ? { replyFolders: folders } : {}),
      workspaceImagePaths,
      generatedImageWorkspacePaths,
      inlineImagePaths,
      richImagePaths: richPreviewPaths,
      ...(mentions?.length ? { mentions } : {}),
      ...(showcaseExamples ? { showcaseExamples } : {}),
      ...(messageSeq !== undefined
        ? {
            messageSeq,
            files,
            firstFileWriteSeqs,
            activeTurnStartSeq,
            pendingFileOpen,
            ...(folderTargets.open && folderTargets.kind
              ? {
                  onFolderClick: folderTargets.open,
                  workspaceTargetKind: folderTargets.kind,
                }
              : {}),
          }
        : {}),
    });
    return {
      node,
      fallbackImagePaths: [...workspaceImagePaths]
        .filter((path) => !richPreviewPaths.has(path) && !inlineImagePaths.has(path))
        .slice(0, MAX_WORKSPACE_IMAGE_PREVIEWS_PER_MESSAGE),
    };
  }, [
    copyReadyTexts,
    files,
    firstFileWriteSeqs,
    folderTargets,
    folders,
    generatedImageWorkspacePaths,
    generatedImagePreviews,
    html,
    mentions,
    messageSeq,
    onFileClick,
    pendingFileOpen,
    sessionId,
    showcaseExamples,
    activeTurnStartSeq,
  ]);

  return (
    <>
      {rendered.node}
      {showWorkspaceImagePreviews && sessionId && rendered.fallbackImagePaths.length > 0 ? (
        <ChatImageGrid count={rendered.fallbackImagePaths.length} className="mt-3">
          {rendered.fallbackImagePaths.map((path) => (
            <WorkspaceImagePreviewCard
              key={path}
              sessionId={sessionId}
              path={path}
              layout={chatImageLayoutFor(rendered.fallbackImagePaths.length)}
            />
          ))}
        </ChatImageGrid>
      ) : null}
    </>
  );
});

function renderSafeMarkdownHtml(html: string, copyReadyTexts: readonly string[], ctx: SafeMarkdownContext): ReactNode {
  if (html.trim() === "") return null;
  if (typeof DOMParser === "undefined") return html;

  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const nodes = Array.from(doc.body.childNodes);
  if (nodes.length > 0) return renderTopLevelNodes(nodes, copyReadyTexts, ctx);

  const template = document.createElement("template");
  template.innerHTML = html;
  return renderTopLevelNodes(Array.from(template.content.childNodes), copyReadyTexts, ctx);
}

/**
 * Render a reply's top-level blocks, drawing each section enclosed by two
 * horizontal rules as a copy-ready card that replaces its rules. Section `i`
 * copies `copyReadyTexts[i]`, its plain text taken from the reply's source;
 * when the source and the rendered rules disagree, the reply renders as plain
 * prose rather than attach a copy to the wrong section.
 */
function renderTopLevelNodes(
  nodes: readonly ChildNode[],
  copyReadyTexts: readonly string[],
  ctx: SafeMarkdownContext,
): ReactNode[] {
  const isRule = (node: ChildNode) => node instanceof Element && node.tagName.toLowerCase() === "hr";
  const render = (node: ChildNode, index: number) => renderSafeMarkdownNode(node, `md-${index}`, ctx);
  const ruleCount = nodes.filter(isRule).length;
  if (ruleCount < 2 || copyReadyTexts.length !== ruleCount - 1) return nodes.map(render);

  // segments[0] precedes the first rule; segments[i] follows rule i - 1.
  const segments: { index: number; node: ChildNode }[][] = [[]];
  const rules: number[] = [];
  nodes.forEach((node, index) => {
    if (isRule(node)) {
      rules.push(index);
      segments.push([]);
    } else {
      segments[segments.length - 1]?.push({ index, node });
    }
  });
  // A hand-over is message text. A section with its own heading or table is a
  // report divided by rules, not something to paste elsewhere, so it stays prose.
  const isCard = (segment: number) => {
    const blocks = segments[segment] ?? [];
    return (
      segment > 0 &&
      segment < segments.length - 1 &&
      (copyReadyTexts[segment - 1] ?? "").trim() !== "" &&
      blocks.some(({ node }) => node instanceof Element || (node.textContent ?? "").trim() !== "") &&
      !blocks.some(({ node }) => node instanceof Element && isReportSectionBlock(node))
    );
  };

  const out: ReactNode[] = [];
  segments.forEach((segment, segmentIndex) => {
    const rendered = segment.map(({ node, index }) => render(node, index));
    if (isCard(segmentIndex)) {
      out.push(
        <CopyReadyBlock key={`md-copy-${rules[segmentIndex - 1]}`} copyText={copyReadyTexts[segmentIndex - 1] ?? ""}>
          {rendered}
        </CopyReadyBlock>,
      );
    } else {
      out.push(...rendered);
    }
    const ruleIndex = rules[segmentIndex];
    if (ruleIndex === undefined) return;
    // A rule that bounds a card is drawn by the card itself.
    if (!isCard(segmentIndex) && !isCard(segmentIndex + 1)) out.push(render(nodes[ruleIndex] as ChildNode, ruleIndex));
  });
  return out;
}

export function renderSafeMarkdownNode(node: ChildNode, key: string, ctx: SafeMarkdownContext): ReactNode {
  return renderSafeMarkdownNodeInternal(node, key, ctx, true, false);
}

/** Code the agent wrote keeps every path's length; only the workspace root and sandbox folders read plainly. */
const CODE_DISPLAY = { shorten: false } as const;

function renderSafeMarkdownNodeInternal(
  node: ChildNode,
  key: string,
  ctx: SafeMarkdownContext,
  linkDocCitations: boolean,
  inCode: boolean,
): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    if (ctx.mentions?.length && !inCode && linkDocCitations && text.includes("@"))
      return splitMentions(text, ctx.mentions).map((segment, index) =>
        segment.kind === "mention"
          ? createElement("span", { key: `${key}-m${index}`, className: MENTION_CHIP_CLASS }, segment.text)
          : renderDocCitationText(segment.text, `${key}-t${index}`, (part, partKey) =>
              renderBareFilePathText(part, partKey, ctx),
            ),
      );
    // Shown text reads machine paths plainly (`displayPaths`); links, copy buttons and file targets read the raw nodes.
    if (!linkDocCitations) return displayPaths(text, inCode ? CODE_DISPLAY : undefined);
    // A citation owns its span; the prose around it stays eligible for file paths.
    return renderDocCitationText(text, key, (segment, segmentKey) => renderBareFilePathText(segment, segmentKey, ctx));
  }
  if (!(node instanceof Element)) return null;

  const tagName = node.tagName.toLowerCase();
  if (tagName === "img") return renderMarkdownImage(node, key, ctx);
  const isTableScroll = tagName === "div" && node.classList.contains(MARKDOWN_TABLE_SCROLL_CLASS);
  if (!isTableScroll && !MARKDOWN_TAGS.has(tagName))
    return displayPaths(node.textContent ?? "", inCode ? CODE_DISPLAY : undefined);

  const childInCode = inCode || tagName === "code" || tagName === "pre";
  const childDocCitations = linkDocCitations && tagName !== "a" && !childInCode;
  const children = Array.from(node.childNodes).map((child, index) =>
    renderSafeMarkdownNodeInternal(child, `${key}-${index}`, ctx, childDocCitations, childInCode),
  );

  if (tagName === "hr") return createElement("hr", { key });

  if (tagName === "p") {
    const gallery = renderMarkdownImageParagraph(node, key, ctx);
    if (gallery) return gallery;
    // A paragraph of only `showcase:<category>` tokens is a row of live gallery examples.
    const showcase = ctx.showcaseExamples ? parseShowcaseParagraph(node.textContent ?? "") : null;
    if (showcase) return createElement(ShowcaseExampleRow, { key, categories: showcase });
  }

  if (isTableScroll) {
    return createElement(
      "div",
      { key, className: MARKDOWN_TABLE_SCROLL_CLASS, tabIndex: 0, role: "region", "aria-label": "Table" },
      children,
    );
  }

  if (tagName === "a") {
    const href = node.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) {
      return createElement(FaviconLink, { key, href, children });
    }
    const browserTabChip = renderBrowserTabLink(href, children, key);
    if (browserTabChip) return browserTabChip;
    const generatedImagePath = resolveGeneratedImageWorkspacePath(href, ctx.generatedImageWorkspacePaths);
    if (generatedImagePath) collectReadyWorkspaceImagePath(generatedImagePath, ctx);
    return (
      renderWorkspaceTarget(resolveAssistantWorkspaceTarget(href, ctx, "formatted"), children, key, ctx) ?? children
    );
  }

  if (tagName === "ol") {
    const start = parseListOrdinal(node.getAttribute("start"));
    return createElement("ol", { key, ...(start !== undefined ? { start } : {}) }, children);
  }

  if (tagName === "li") {
    const value = parseListOrdinal(node.getAttribute("value"));
    return createElement("li", { key, ...(value !== undefined ? { value } : {}) }, children);
  }

  if (tagName === "code") {
    const className = node.getAttribute("class") ?? "";
    const parentTag = node.parentElement?.tagName.toLowerCase();
    // Agents often wrap the citation in backticks; a code span that is exactly one known citation is still that citation.
    const codeCitation = parentTag !== "pre" && parentTag !== "a" ? resolveDocCitation(node.textContent ?? "") : null;
    if (codeCitation) return createElement(DocCitationLink, { key, citation: codeCitation });
    if (parentTag !== "pre" && parentTag !== "a" && !className) {
      const target = resolveAssistantWorkspaceTarget(node.textContent ?? "", ctx, "formatted");
      const generatedImagePath =
        target?.kind === "file"
          ? resolveGeneratedImageWorkspacePath(target.path, ctx.generatedImageWorkspacePaths)
          : null;
      if (generatedImagePath) collectReadyWorkspaceImagePath(generatedImagePath, ctx);
      const link = renderWorkspaceTarget(target, createElement("code", null, children), key, ctx, {
        describe: true,
        wrapPendingLabel: (label) => createElement("code", null, label),
      });
      if (link) return link;
    }
    return createElement("code", { key, ...(MARKDOWN_LANGUAGE_CLASS.test(className) ? { className } : {}) }, children);
  }

  if (tagName === "pre") {
    const codeText = node.textContent ?? "";
    return createElement(CodeBlockWithCopy, { key, codeText, children });
  }

  return createElement(tagName, { key }, children);
}

/**
 * `![alt](target)` from the reply: a project image shows inline and opens full
 * screen on tap. A web image stays a link — loading it unasked would let a reply
 * send data to any host the moment it renders. Without a session there are no
 * file bytes to show, so a project image stays its alt text (or path) as a link.
 */
function renderMarkdownImage(node: Element, key: string, ctx: SafeMarkdownContext): ReactNode {
  const src = node.getAttribute("src") ?? "";
  const alt = node.getAttribute("alt") ?? "";
  // Shown text only: the link, the file target and the viewer read the raw `src`.
  const label = displayPaths(alt || src);
  // An image used as a link's label stays its text; a viewer button cannot sit inside a link.
  if (node.parentElement?.closest("a")) return label;
  if (/^https?:\/\//i.test(src)) {
    const children: ReactNode = label;
    return createElement(FaviconLink, { key, href: src, children });
  }
  const path = inlineMarkdownImagePath(node, ctx);
  if (!path || !ctx.sessionId) {
    const candidate = workspacePathCandidates(src)[0];
    const target = candidate ? resolveAssistantWorkspaceTarget(src, ctx, "formatted") : null;
    return renderWorkspaceTarget(target, label, key, ctx) ?? label;
  }
  ctx.inlineImagePaths?.add(path);
  if (isChatVideo(path)) {
    const fileName = path.split("/").pop() || path;
    return createElement(ChatVideo, {
      key,
      src: buildFileUrl(ctx.sessionId, path),
      openUrl: buildFileDownloadUrl(ctx.sessionId, path),
      label: alt || fileName,
      className: "my-3",
    });
  }
  return createElement(WorkspaceImagePreviewCard, { key, sessionId: ctx.sessionId, path, alt });
}

const DOC_CITATION_PATTERN = /doc:[a-z0-9]+(?:-[a-z0-9]+)*/g;

/**
 * A path-shaped run in prose: `index.html`, `src/app.tsx`, `./styles.css`.
 * Shape alone never authorizes a link — every candidate must also name a file
 * the project has or this session wrote, so ordinary prose naming a file that
 * does not exist here stays plain text. A run must start a path: the suffix of
 * `my site/index.html` is not the root `index.html`, and starting mid-word
 * would rescan a long token at every offset.
 */
const BARE_FILE_PATH_PATTERN = /(?<![\w./-])(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\.[a-z0-9]{1,10}\b/gi;

/**
 * A folder-shaped run in prose: `images/`, `delivery/screens`, or the absolute
 * container path of a folder. Segments end on a word character so a closing
 * sentence dot stays outside, and a run without a `/` is never a candidate.
 * As with files, shape never authorizes: only a folder the project's Files
 * list names links.
 */
const BARE_FOLDER_PATH_PATTERN = /(?<![\w./-])(?:\.\/|\/)?[\w-](?:[\w.-]*[\w-])?(?:\/[\w-](?:[\w.-]*[\w-])?)*\/?/g;

/**
 * Link a bare workspace path the agent wrote as plain prose.
 *
 * The renderer already linked Markdown links and inline code, but a model that
 * writes `Файл: index.html` without either left the client a dead string and no
 * way into the preview. Recovering that case in the renderer keeps the entry
 * point independent of how faithfully a model formats its final answer.
 *
 * Authorization is unchanged: a candidate resolves through the same
 * `resolveAssistantWorkspaceTarget` as a formatted path, and must name a file
 * the project lists or this session wrote. Bare text therefore never reaches a
 * path that a formatted link could not.
 */
function renderBareFilePathText(text: string, key: string, ctx: SafeMarkdownContext): ReactNode {
  if (!ctx.sessionId || !ctx.onFileClick) return renderBareFolderPathText(text, key, ctx);

  const rendered: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(BARE_FILE_PATH_PATTERN)) {
    const start = match.index;
    const value = match[0];
    const target = resolveAssistantWorkspaceTarget(value, ctx, "prose");
    if (target?.kind !== "file") continue;
    const link = renderWorkspaceTarget(target, value, `${key}-file-${start}`, ctx, { describe: true });
    if (!link) continue;

    if (start > cursor) rendered.push(renderBareFolderPathText(text.slice(cursor, start), `${key}-${cursor}`, ctx));
    rendered.push(link);
    cursor = start + value.length;
  }

  if (cursor === 0) return renderBareFolderPathText(text, key, ctx);
  if (cursor < text.length) rendered.push(renderBareFolderPathText(text.slice(cursor), `${key}-${cursor}`, ctx));
  return rendered;
}

/**
 * Link a folder the agent named in plain prose ("saved to delivery/screens/").
 * Unlike a formatted path, prose links only once Files has loaded and lists the
 * folder, so a path-shaped phrase such as "and/or" never becomes a button.
 */
function renderBareFolderPathText(text: string, key: string, ctx: SafeMarkdownContext): ReactNode {
  if (typeof ctx.messageSeq !== "number" || !ctx.onFolderClick || !ctx.workspaceTargetKind) return displayPaths(text);
  if (!text.includes("/")) return text;

  const rendered: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(BARE_FOLDER_PATH_PATTERN)) {
    const start = match.index;
    const value = match[0];
    if (!value.includes("/")) continue;
    const path = resolveWorkspaceFolderTarget(value) ?? resolveWorkspaceFileLink(value);
    if (!path || ctx.workspaceTargetKind(path) !== "folder") continue;
    const button = renderFolderTargetButton(path, displayPaths(value), `${key}-folder-${start}`, ctx);
    if (!button) continue;

    if (start > cursor) rendered.push(displayPaths(text.slice(cursor, start)));
    rendered.push(button);
    cursor = start + value.length;
  }

  if (cursor === 0) return displayPaths(text);
  if (cursor < text.length) rendered.push(displayPaths(text.slice(cursor)));
  return rendered;
}

function renderDocCitationText(
  text: string,
  key: string,
  renderProse: (segment: string, segmentKey: string) => ReactNode,
): ReactNode {
  const rendered: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(DOC_CITATION_PATTERN)) {
    const start = match.index;
    const value = match[0];
    if (start > cursor) rendered.push(renderProse(text.slice(cursor, start), `${key}-text-${cursor}`));
    const citation = resolveDocCitation(value);
    rendered.push(citation ? createElement(DocCitationLink, { key: `${key}-doc-${start}`, citation }) : value);
    cursor = start + value.length;
  }

  if (cursor === 0) return renderProse(text, key);
  if (cursor < text.length) rendered.push(renderProse(text.slice(cursor), `${key}-text-${cursor}`));
  return rendered;
}

function parseListOrdinal(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Render one authorized workspace file link. The anchor, the modifier-key
 * passthrough and the pending open label are identical for a Markdown link, an
 * inline-code path and a bare path in prose, so all three reach the preview
 * through this one helper rather than three copies of the same click contract.
 */
function renderWorkspaceFileLink(
  relPath: string,
  sessionId: string,
  open: (path: string, options?: ChatFileOpenOptions) => void,
  readiness: Exclude<AssistantFileLinkReadiness, "inert">,
  children: ReactNode,
  key: string,
  ctx: SafeMarkdownContext,
  ariaLabelFallback?: string,
  /** Keeps a pending label inside the caller's own wrapper, e.g. inline code. */
  wrapPendingLabel?: (label: string) => ReactNode,
): ReactElement {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (readiness === "post-write") open(relPath, { waitForReady: true });
    else if (ctx.replyFolders?.length) open(relPath, { replyFolders: ctx.replyFolders });
    else open(relPath);
  };
  const pendingLabel =
    ctx.pendingFileOpen?.path === relPath
      ? ctx.pendingFileOpen.kind === "opening"
        ? `Opening ${relPath}…`
        : `Retry ${relPath}`
      : null;
  // A link that could not be opened says so where the link is. A toast is
  // transient and a phone user never sees it.
  const failure =
    ctx.pendingFileOpen?.kind === "exhausted" && ctx.pendingFileOpen.path === relPath
      ? ctx.pendingFileOpen.failure
      : null;
  const ariaLabel = pendingLabel ?? ariaLabelFallback;
  return createElement(
    "a",
    {
      key,
      href: buildFileUrl(sessionId, relPath),
      target: "_blank",
      rel: "noreferrer noopener",
      onClick,
      ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
    },
    pendingLabel === null ? children : (wrapPendingLabel?.(pendingLabel) ?? pendingLabel),
    failure
      ? createElement(
          "span",
          { key: "workspace-file-failure", className: "ml-1 text-destructive" },
          workspaceFailurePhrase(failure),
        )
      : null,
  );
}

function resolveAssistantFileReadiness(
  path: string,
  ctx: SafeMarkdownContext,
): ReturnType<typeof assistantFileLinkReadiness> {
  if (ctx.messageSeq === undefined) return "probe-only";
  return assistantFileLinkReadiness({
    messageSeq: ctx.messageSeq,
    file: ctx.files?.get(path),
    firstWriteSeq: ctx.firstFileWriteSeqs?.get(path),
    activeTurnStartSeq: ctx.activeTurnStartSeq === undefined ? 0 : ctx.activeTurnStartSeq,
  });
}

function collectReadyWorkspaceImagePath(path: string, ctx: SafeMarkdownContext): void {
  if (resolveAssistantFileReadiness(path, ctx) === "post-write") ctx.workspaceImagePaths?.add(path);
}

type AssistantWorkspaceTarget = { kind: "folder"; path: string } | { kind: "file"; path: string; listed: boolean };

/**
 * Decide what a path in an agent reply names — one rule for a Markdown link,
 * inline code and a bare path in prose.
 *
 * Known chat writes and resolved project paths decide first, not the file extension: the first
 * candidate path (as written, then without a `:line[:col]` suffix) that the
 * candidate known as a folder or a file wins, whatever its type.
 *
 * Files is not everything the workspace can serve: the agent's seeded copies
 * of project files, outputs the project's ignore list keeps out of Files, and
 * an image named only by its basename all live outside it. A formatted unknown
 * path therefore resolves on click (or uses the existing preview probe), while
 * prose still needs a known folder or session write before it links at all.
 */
function resolveAssistantWorkspaceTarget(
  raw: string,
  ctx: SafeMarkdownContext,
  source: "formatted" | "prose",
): AssistantWorkspaceTarget | null {
  const folder = resolveWorkspaceFolderTarget(raw);
  if (folder) return { kind: "folder", path: folder };

  const candidates = workspacePathCandidates(raw);
  const resolverCandidate = candidates.at(-1);
  const kindOf = typeof ctx.messageSeq === "number" ? ctx.workspaceTargetKind : undefined;
  let listPending = false;
  for (const path of candidates) {
    const kind = kindOf?.(path);
    if (kind === "folder" && source === "formatted") return { kind: "folder", path };
    if (kind === "file") return { kind: "file", path, listed: true };
    if (ctx.files?.has(path)) return { kind: "file", path, listed: false };
    if (kind === "pending") listPending = true;
  }
  const previewable = candidates.find((path) => previewTypeForPath(path) !== "none");
  if (listPending) {
    if (previewable) return { kind: "file", path: previewable, listed: false };
    const plausibleProjectPath = resolverCandidate?.includes("/") || /\.[a-z0-9]{1,10}$/i.test(resolverCandidate ?? "");
    return source === "formatted" && resolverCandidate && plausibleProjectPath
      ? { kind: "folder", path: resolverCandidate }
      : null;
  }
  if (source === "prose") return null;
  return previewable ? { kind: "file", path: previewable, listed: false } : null;
}

/**
 * Render a resolved target as its link, or null when it is not clickable now
 * (written later in this reply's turn, or deleted). A file the preview can show
 * opens there; any other file the project lists opens in Files with that file
 * selected. A file only this session wrote, of a type the preview cannot show,
 * is a plain link to its bytes until Files lists it — never a preview click that
 * would show some other file instead.
 */
function renderWorkspaceTarget(
  target: AssistantWorkspaceTarget | null,
  children: ReactNode,
  key: string,
  ctx: SafeMarkdownContext,
  options: { describe?: boolean; wrapPendingLabel?: (label: string) => ReactNode } = {},
): ReactElement | null {
  if (!target) return null;
  if (target.kind === "folder") return renderFolderTargetButton(target.path, children, key, ctx);

  const { sessionId, onFileClick, onFolderClick } = ctx;
  if (!sessionId || !onFileClick) return null;
  const readiness =
    target.listed && !ctx.files?.has(target.path) ? "probe-only" : resolveAssistantFileReadiness(target.path, ctx);
  if (readiness === "inert") return null;

  if (previewTypeForPath(target.path) === "none") {
    if (!target.listed || !onFolderClick) {
      return createElement(
        "a",
        { key, href: buildFileUrl(sessionId, target.path), target: "_blank", rel: "noreferrer noopener" },
        children,
      );
    }
    return renderWorkspaceFileLink(
      target.path,
      sessionId,
      (path) => onFolderClick(path),
      readiness,
      children,
      key,
      ctx,
      options.describe ? `Open ${target.path} in Files` : undefined,
      options.wrapPendingLabel,
    );
  }
  return renderWorkspaceFileLink(
    target.path,
    sessionId,
    onFileClick,
    readiness,
    children,
    key,
    ctx,
    options.describe ? `Open ${target.path} in preview` : undefined,
    options.wrapPendingLabel,
  );
}

function renderFolderTargetButton(
  path: string,
  children: ReactNode,
  key: string,
  ctx: SafeMarkdownContext,
): ReactElement | null {
  if (typeof ctx.messageSeq !== "number" || !ctx.onFolderClick || !ctx.workspaceTargetKind) return null;
  const kind = ctx.workspaceTargetKind(path);
  if (kind !== "folder" && kind !== "pending") return null;
  const open = ctx.onFolderClick;
  const opening = ctx.pendingFileOpen?.kind === "opening" && ctx.pendingFileOpen.path === path;
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    open(path);
  };
  return createElement(
    "button",
    {
      key,
      type: "button",
      className: "cursor-pointer text-left",
      // Styled as a link by the chat prose rules: a folder that opens must not
      // look like the plain code or text around it, least of all on a phone.
      "data-chat-folder-link": "",
      onClick,
      "aria-label": opening
        ? `Opening ${path}…`
        : kind === "folder"
          ? `Open ${path}/ in Files`
          : `Open ${path} in Files`,
      "aria-busy": opening || undefined,
    },
    opening ? `Opening ${path}…` : children,
  );
}

function CodeBlockWithCopy({ codeText, children }: { codeText: string; children: ReactNode }): ReactElement {
  return (
    <div className="code-block-with-copy relative">
      <pre>{children}</pre>
      <CornerCopyButton text={codeText} label="Copy code" />
    </div>
  );
}
