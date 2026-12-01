/** Page-level helpers the agent's ops use: snapshot redaction and screenshots. */
import type { CdpClient } from "./cdp.ts";
import { CdpCommandError, HostError } from "./errors.ts";
import { parseSensitiveFields, redactSnapshot, SENSITIVE_FIELDS_SCRIPT, type SensitiveField } from "./redact.ts";

const SCREENSHOT_MAX_WIDTH = 1280;
const SCREENSHOT_QUALITY = 60;

/**
 * Frames (same-process and out-of-process, each counted once) read per
 * redaction. A page with more is refused rather than read in part: the text of
 * a frame left unread would go out unredacted.
 */
const MAX_REDACT_FRAMES = 100;
/** Out-of-process iframes nest; each level is one more round of target discovery. */
const MAX_OOPIF_DEPTH = 8;

/**
 * What Chrome answers when the frame, target, session or execution context
 * asked about no longer exists: it closed or navigated away, so it has nothing
 * left to show. Any other failure (a timeout, an internal error, a closed
 * pipe) leaves a frame unread, so the read fails instead.
 */
const GONE_MESSAGES = [
  "no frame for given id found",
  "no target with given id found",
  "session with given id not found",
  "session not found",
  "cannot find context with specified id",
  "execution context was destroyed",
  "inspected target navigated or closed",
];

/** Whether a CDP failure means the thing read went away (and not that the read itself broke). */
export function isGoneError(error: unknown): boolean {
  if (!(error instanceof CdpCommandError) || error.cdpCode === -1) return false;
  const message = error.message.toLowerCase();
  return GONE_MESSAGES.some((gone) => message.includes(gone));
}

function unreadFrames(): HostError {
  return new HostError(
    "browser_action_failed",
    "This page has too many frames for Awesomic to check for private values, so its text was not read.",
  );
}

interface FrameTreeNode {
  frame?: { id?: unknown };
  childFrames?: FrameTreeNode[];
}

/** Every frame id of a CDP frame tree, the main frame first. */
export function frameIds(tree: FrameTreeNode | undefined): string[] {
  const ids: string[] = [];
  const queue = tree ? [tree] : [];
  for (let node = queue.shift(); node; node = queue.shift()) {
    if (typeof node.frame?.id === "string") ids.push(node.frame.id);
    if (Array.isArray(node.childFrames)) queue.push(...node.childFrames);
  }
  return ids;
}

/** Ids of every out-of-process iframe target (an iframe target's id is its frame's id). */
export function iframeTargetIds(targetInfos: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(targetInfos)) return ids;
  for (const info of targetInfos) {
    if (typeof info !== "object" || info === null) continue;
    const { type, targetId } = info as Record<string, unknown>;
    if (type === "iframe" && typeof targetId === "string") ids.add(targetId);
  }
  return ids;
}

/**
 * Out-of-process iframe targets (`Target.getTargets`) to read next: those whose
 * parent frame is one already read. A target that names no parent frame is
 * read too: at worst its fields redact a value from another tab, never leak one.
 */
export function childFrameTargets(
  targetInfos: unknown,
  known: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(targetInfos)) return [];
  const out: string[] = [];
  for (const info of targetInfos) {
    if (typeof info !== "object" || info === null) continue;
    const { type, targetId, parentFrameId } = info as Record<string, unknown>;
    if (type !== "iframe" || typeof targetId !== "string" || seen.has(targetId)) continue;
    if (typeof parentFrameId === "string" && !known.has(parentFrameId)) continue;
    out.push(targetId);
  }
  return out;
}

/**
 * The sensitive fields of every frame of one CDP session, each read in its own
 * isolated world (page scripts cannot see or change the read). Frames that are
 * out-of-process iframes (`oopif`) are left to their own session, so each is
 * read and counted once. When `required`, the main frame must be readable;
 * other frames may only be skipped when they went away mid-read.
 */
async function sessionFields(
  cdp: CdpClient,
  sessionId: string,
  required: boolean,
  budget: { frames: number },
  oopif: ReadonlySet<string>,
): Promise<{ fields: SensitiveField[]; frames: string[] }> {
  let tree: { frameTree?: FrameTreeNode };
  try {
    tree = (await cdp.send("Page.getFrameTree", {}, sessionId)) as { frameTree?: FrameTreeNode };
  } catch (error) {
    if (!required && isGoneError(error)) return { fields: [], frames: [] };
    throw error;
  }
  const frames = frameIds(tree.frameTree);
  if (required && frames.length === 0) throw new Error("page has no main frame to redact against");
  const toRead = frames.filter((frameId, index) => index === 0 || !oopif.has(frameId));
  if (toRead.length > budget.frames) throw unreadFrames();
  budget.frames -= toRead.length;
  const fields: SensitiveField[] = [];
  for (const [index, frameId] of toRead.entries()) {
    try {
      const world = (await cdp.send(
        "Page.createIsolatedWorld",
        { frameId, worldName: "awesomic-redact", grantUniveralAccess: false },
        sessionId,
      )) as { executionContextId: number };
      const evaluated = (await cdp.send(
        "Runtime.evaluate",
        { expression: SENSITIVE_FIELDS_SCRIPT, contextId: world.executionContextId, returnByValue: true },
        sessionId,
      )) as { result?: { value?: unknown } };
      fields.push(...parseSensitiveFields(evaluated.result?.value));
    } catch (error) {
      // The tab's main frame must be read; any other frame only when it is still there.
      if ((required && index === 0) || !isGoneError(error)) throw error;
    }
  }
  return { fields, frames };
}

async function iframeTargets(cdp: CdpClient): Promise<unknown> {
  return ((await cdp.send("Target.getTargets")) as { targetInfos?: unknown }).targetInfos;
}

/**
 * Sensitive fields of the whole page: the tab's own frames, then every
 * out-of-process (cross-site) iframe under them. agent-browser inlines iframe
 * content into its snapshots, cross-site payment frames included, so a card
 * number typed into one must be redacted like one on the page itself. Fails
 * closed: a frame left unread (too many, nested too deep, or a read that broke
 * while the frame is still there) fails the read instead of leaving its text as is.
 */
export async function collectSensitiveFields(cdp: CdpClient, sessionId: string): Promise<SensitiveField[]> {
  const budget = { frames: MAX_REDACT_FRAMES };
  let targetInfos = await iframeTargets(cdp);
  const main = await sessionFields(cdp, sessionId, true, budget, iframeTargetIds(targetInfos));
  const fields = [...main.fields];
  const known = new Set(main.frames);
  const seen = new Set<string>();
  for (let depth = 0; ; depth += 1) {
    const next = childFrameTargets(targetInfos, known, seen);
    if (next.length === 0) break;
    if (depth >= MAX_OOPIF_DEPTH) throw unreadFrames();
    const oopif = iframeTargetIds(targetInfos);
    for (const targetId of next) {
      seen.add(targetId);
      let child: string | null = null;
      try {
        ({ sessionId: child } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as {
          sessionId: string;
        });
        const read = await sessionFields(cdp, child, false, budget, oopif);
        fields.push(...read.fields);
        for (const frame of read.frames) known.add(frame);
      } catch (error) {
        // An iframe that closed or navigated away before it could be read has nothing left to show.
        if (!isGoneError(error)) throw error;
      } finally {
        if (child) await cdp.send("Target.detachFromTarget", { sessionId: child }).catch(() => undefined);
      }
    }
    targetInfos = await iframeTargets(cdp);
  }
  return fields;
}

/** Redacts sensitive field values from page text, reading the fields of every frame in isolated worlds. */
export async function redactPageText(cdp: CdpClient, sessionId: string, text: string): Promise<string> {
  if (!text) return text;
  return redactSnapshot(text, await collectSensitiveFields(cdp, sessionId));
}

/** JPEG of the visible viewport, at most 1280 px wide. */
export async function captureViewport(cdp: CdpClient, sessionId: string): Promise<Uint8Array> {
  await cdp.send("Page.bringToFront", {}, sessionId);
  const metrics = (await cdp.send("Page.getLayoutMetrics", {}, sessionId)) as {
    cssVisualViewport?: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
  };
  const ratio = (await cdp.send(
    "Runtime.evaluate",
    { expression: "window.devicePixelRatio", returnByValue: true },
    sessionId,
  )) as { result?: { value?: unknown } };
  const dpr = typeof ratio.result?.value === "number" && ratio.result.value > 0 ? ratio.result.value : 1;
  const viewport = metrics.cssVisualViewport;
  const params: Record<string, unknown> = { format: "jpeg", quality: SCREENSHOT_QUALITY };
  if (viewport && viewport.clientWidth > 0) {
    params.clip = {
      x: viewport.pageX,
      y: viewport.pageY,
      width: viewport.clientWidth,
      height: viewport.clientHeight,
      scale: Math.min(1, SCREENSHOT_MAX_WIDTH / (viewport.clientWidth * dpr)),
    };
  }
  const shot = (await cdp.send("Page.captureScreenshot", params, sessionId)) as { data: string };
  return Buffer.from(shot.data, "base64");
}
