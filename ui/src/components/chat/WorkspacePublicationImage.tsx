import { type ImgHTMLAttributes, type ReactElement, useEffect, useRef, useState } from "react";
import { cn } from "@/components/ui";
import {
  CwdFileRequestError,
  isCwdFileAccessDenied,
  isCwdFileAuthorizationFailure,
  probeFileExists,
  readFile,
} from "../../api/cwd-files";
import type { WorkspaceFailureKind } from "../../lib/workspace-failure";
import {
  createWorkspaceImagePublicationController,
  IMAGE_PUBLICATION_NOT_FOUND_AT_MS,
  type WorkspaceImagePublicationController,
  type WorkspaceImagePublicationPhase,
} from "../../lib/workspace-image-publication-controller";
import { recordWorkspaceImagePublicationFailure } from "../../lib/workspace-image-publication-metrics";
import { ImageLoadingPlaceholder } from "../shared/image-loading-placeholder";
import {
  isRasterImageType,
  registerPublicationObjectUrl,
  releasePublicationObjectUrl,
} from "../shared/publication-object-urls";
import type { WorkspaceImagePublicationRenderPhase } from "./workspace-image-lightbox-status";
import {
  useWorkspaceImagePublicationReady,
  useWorkspaceImagePublicationTurn,
} from "./workspace-image-publication-ready";

export const IMAGE_PUBLICATION_RETRY_AT_MS = IMAGE_PUBLICATION_NOT_FOUND_AT_MS;
export const IMAGE_PUBLICATION_RETRY_QUERY_PARAM = "image_publication_retry";

/**
 * How many times a turn-ending event may restart a file that ended as not
 * found. A real recovery takes at most two: the first not-found ending comes
 * after an early question or Stop event, then a Stop's early event and the
 * settlement (or the end of a turn a quick answer resumed) each restart it.
 * One more allows a stray event (a Stop pressed again on a stopped chat writes
 * another); beyond that it would only ask the same question again.
 */
const IMAGE_PUBLICATION_TURN_END_RESTARTS = 3;

/**
 * How many times one publication may ask for the image's bytes.
 *
 * The probe proves the file is readable; the native request is a second,
 * separate attempt. When the bytes never arrive, the second attempt asks the
 * same question again — and a project-file-ready hint would keep reviving the
 * publication, so the attempt counter had no ceiling and the request URL grew
 * a cache-busting parameter on every round.
 */
const IMAGE_PUBLICATION_MAX_ATTEMPTS = 3;

/**
 * A source number says which attempt at the bytes a surface is on, and which
 * surface it is.
 *
 * The attempt comes first, so the newest attempt at a file wins across
 * surfaces: a grid that had to retry outranks a featured copy that just
 * mounted. The surface comes second, so two surfaces showing the same file at
 * the same attempt never claim the same source.
 */
const SOURCE_ATTEMPT_STRIDE = 1_000_000;
let sourceSequence = 0;

type RenderPhase = WorkspaceImagePublicationRenderPhase;

interface PublicationState {
  key: string;
  phase: RenderPhase;
  /** The cache-busting version of the image URL. It only ever grows. */
  source: number;
  /** Why the publication gave up, when it gave up. */
  failure: WorkspaceFailureKind | null;
}

export interface WorkspacePublicationImageProps
  extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "onError" | "onLoad" | "alt"> {
  sessionId: string;
  path: string;
  src: string;
  alt: string;
  placeholderClassName?: string | undefined;
  /** Classes for the box that holds the placeholder and the image, e.g. `size-full` for a grid tile. */
  wrapperClassName?: string | undefined;
  /**
   * Bumped by the surface to start a new publication: a new deadline, a new
   * attempt, and a fresh request for the bytes.
   */
  retryToken?: number | undefined;
  onPublicationStateChange?: ((phase: RenderPhase, failure?: WorkspaceFailureKind) => void) | undefined;
  /** Called once per effective source URL (initial request, then each cache-busted retry). */
  onPublicationSourceChange?: ((src: string, source: number) => void) | undefined;
}

function retryUrl(src: string, source: number): string {
  if (source === 0) return src;
  const url = new URL(src);
  url.searchParams.set(IMAGE_PUBLICATION_RETRY_QUERY_PARAM, String(source));
  return url.toString();
}

/**
 * Shows a spinner placeholder in the image's footprint until authorized bytes
 * decode, while the native request runs underneath. Exact project-ready events
 * only trigger a fresh probe; they never authorize bytes by themselves.
 */
export function WorkspacePublicationImage({
  sessionId,
  path,
  src,
  alt,
  className,
  placeholderClassName = "min-h-40 min-w-40",
  wrapperClassName,
  retryToken = 0,
  onPublicationStateChange,
  onPublicationSourceChange,
  ...imageProps
}: WorkspacePublicationImageProps): ReactElement {
  const key = `${sessionId}\0${path}`;
  const [state, setState] = useState<PublicationState>({ key, phase: "loading", source: 0, failure: null });
  const controllerRef = useRef<WorkspaceImagePublicationController | null>(null);
  const onStateChangeRef = useRef(onPublicationStateChange);
  onStateChangeRef.current = onPublicationStateChange;
  const onSourceChangeRef = useRef(onPublicationSourceChange);
  onSourceChangeRef.current = onPublicationSourceChange;
  const readySignal = useWorkspaceImagePublicationReady();
  const turn = useWorkspaceImagePublicationTurn(sessionId);
  const turnBusy = turn.busy;
  const turnBusyRef = useRef(turnBusy);
  turnBusyRef.current = turnBusy;
  /**
   * Restarts a publication that ended as not found. A question or a Stop
   * announces its turn end before the turn's files are synced, so that answer
   * may predate the file; a later turn-ending event looks again from scratch.
   */
  const [revival, setRevival] = useState(0);
  /** Whether this publication ended as not found. */
  const endedNotFoundRef = useRef(false);
  /** How many turns this chat has started since the image mounted. */
  const turnGenerationRef = useRef(0);
  /**
   * The turn in which this file first ended as not found, kept across the
   * restarts that answer: the file is looked for again through the end of that
   * turn and the next one, then left alone.
   */
  const notFoundTurnRef = useRef<number | null>(null);
  /** How many times a turn-ending event restarted this file since its first not-found ending. */
  const turnEndRestartsRef = useRef(0);
  /**
   * A lazy image is requested by the browser when it reaches the viewport,
   * not when it is mounted. Its publication starts with that request: a
   * deadline measured from the mount would expire while the person had not
   * even scrolled to the image.
   */
  const isLazy = imageProps.loading === "lazy";
  /** The nonce of the ready hint this publication already consumed. */
  const handledReadyNonceRef = useRef<number | null>(null);
  /** The source callback of the surface that owns the current publication. */
  const ownerSourceRef = useRef(onPublicationSourceChange);
  /** The cache-busting version of the image URL. It only ever grows. */
  const sourceRef = useRef(0);
  /** Which attempt at the bytes this publication is on. */
  const attemptRankRef = useRef(0);
  /** This image's own slice of the shared source sequence. */
  const sourceBaseRef = useRef(0);
  /** The source number this image reports: its attempt, then its own identity. */
  const reportedSource = (): number => attemptRankRef.current * SOURCE_ATTEMPT_STRIDE + sourceBaseRef.current;
  /** The file the component showed last, so a retry is told from a new file. */
  const previousKeyRef = useRef<string | null>(null);
  /** Which publication the component is on. A late answer from an older one is ignored. */
  const publicationRef = useRef(0);
  /** How many times this publication has asked for the image's bytes. */
  const attemptsRef = useRef(0);
  /** Whether the native request has already failed in this publication. */
  const nativeFailedRef = useRef(false);
  /** Whether the probe has confirmed the file is there. */
  const fileIsThereRef = useRef(false);
  /** Whether this publication has already ended (loaded or gave up). */
  const settledRef = useRef(false);
  /** The bytes fetched through the authenticated path, when the native read could not. */
  const [bytesUrl, setBytesUrl] = useState<string | null>(null);
  const bytesUrlRef = useRef<string | null>(null);
  /** Whether this publication already tried the authenticated path. */
  const fallbackUsedRef = useRef(false);
  /** Whether the authenticated byte read already found no file in this publication. */
  const byteReadNotFoundRef = useRef(false);
  /** Whether the authenticated byte read is still in flight. */
  const fallbackPendingRef = useRef(false);
  /** Whether this publication already reported its failure. */
  const failureReportedRef = useRef(false);
  /** Whether the publication is running: the ladder and its deadline. */
  const publicationStartedRef = useRef(false);
  /** Aborts the byte read when the publication ends or the file changes. */
  const byteReadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    // The ready hint is per file: a retry of the same file keeps the nonce it
    // already consumed, so the same event cannot wake the publication twice.
    handledReadyNonceRef.current = null;
    // So is the turn of the first not-found ending: a restart of the same file
    // does not move it, or a missing file would re-check at every turn.
    notFoundTurnRef.current = null;
    turnEndRestartsRef.current = 0;
  }, [key, path, sessionId]);

  /** The failure class is an operational signal: the bug was invisible. */
  const reportFailure = (failure: WorkspaceFailureKind): void => {
    if (failureReportedRef.current) return;
    failureReportedRef.current = true;
    recordWorkspaceImagePublicationFailure(failure);
  };

  /**
   * The probe authorized the read; the native request may not have been
   * authorized at all — it can only send the session cookie, while the probe
   * also sends the bearer token. Where the cookie does not travel, the probe
   * says the file is there and the bytes never arrive.
   *
   * So the bytes are fetched through the probe's own path and rendered from
   * an object URL: the image loads wherever the probe is authorized.
   */
  const fetchBytesThroughAuthenticatedPath = async (publication: number): Promise<void> => {
    const controller = new AbortController();
    byteReadAbortRef.current = controller;
    fallbackPendingRef.current = true;
    try {
      const { blob, mimeType } = await readFile(sessionId, path, { signal: controller.signal });
      if (publicationRef.current !== publication || settledRef.current) return;
      if (!isRasterImageType(mimeType) || !isRasterImageType(blob.type)) {
        // Only a raster image may become a same-origin blob: an SVG there
        // would run its scripts with Studio's origin. Anything else stays on
        // the file route, whose sandbox headers apply, and the image says it
        // could not load.
        controllerRef.current?.cancel();
        settledRef.current = true;
        setState((current) => ({ ...current, key, phase: "exhausted", failure: "load_failed" }));
        onStateChangeRef.current?.("exhausted", "load_failed");
        reportFailure("load_failed");
        return;
      }
      const objectUrl = URL.createObjectURL(blob);
      // A late answer from an older publication, or one that already ended,
      // must not install bytes.
      if (publicationRef.current !== publication || settledRef.current) {
        URL.revokeObjectURL(objectUrl);
        return;
      }
      if (bytesUrlRef.current) releasePublicationObjectUrl(bytesUrlRef.current);
      registerPublicationObjectUrl(objectUrl);
      bytesUrlRef.current = objectUrl;
      setBytesUrl(objectUrl);
      // The bytes that came through the authenticated path are the next
      // attempt: they outrank the native request they replace.
      attemptRankRef.current += 1;
      ownerSourceRef.current?.(objectUrl, reportedSource());
    } catch (error) {
      if (publicationRef.current !== publication) return;
      if (settledRef.current) {
        // The publication already ended — the image loaded, or it gave up.
        // A late rejection must not change that.
        return;
      }
      const failure: WorkspaceFailureKind = isCwdFileAccessDenied(error)
        ? "forbidden"
        : isCwdFileAuthorizationFailure(error)
          ? "unauthorized"
          : error instanceof CwdFileRequestError && error.status === 404
            ? "not_found"
            : error instanceof CwdFileRequestError &&
                error.status >= 400 &&
                error.status < 500 &&
                error.status !== 408 &&
                error.status !== 429
              ? "unavailable"
              : "transient";
      if (failure === "not_found") {
        // The probe's earlier answer no longer holds: the file is not there
        // now — a replacement or a sync may have it in flight. Once it is
        // found again, its bytes are fetched from the start of their ladder,
        // the authenticated path included.
        fileIsThereRef.current = false;
        attemptsRef.current = 1;
        fallbackUsedRef.current = false;
        if (!byteReadNotFoundRef.current) {
          // The first time, the probe ladder looks for the file again with a
          // fresh budget: the answer may come late in the old one.
          byteReadNotFoundRef.current = true;
          controllerRef.current?.begin();
          return;
        }
        // The download missed the file twice; the probe and the download
        // would keep disagreeing. It is a missing file, as a probe's would be:
        // it waits for the running turn, and a turn's end looks again.
        controllerRef.current?.cancel();
        if (turnBusyRef.current) return;
        endedNotFoundRef.current = true;
        notFoundTurnRef.current ??= turnGenerationRef.current;
      }
      controllerRef.current?.cancel();
      settledRef.current = true;
      setState((current) => ({ ...current, key, phase: "exhausted", failure }));
      onStateChangeRef.current?.("exhausted", failure);
      reportFailure(failure);
    } finally {
      fallbackPendingRef.current = false;
      if (byteReadAbortRef.current === controller) byteReadAbortRef.current = null;
    }
  };

  /**
   * The next attempt at the image's bytes.
   *
   * The native request gets one more turn with a fresh URL, and the
   * authenticated path gets the last one: where the cookie does not travel,
   * another native request would be denied the same way.
   */
  const requestBytes = (publication: number): void => {
    const nextAttempt = attemptsRef.current + 1;
    attemptsRef.current = nextAttempt;
    if (nextAttempt >= IMAGE_PUBLICATION_MAX_ATTEMPTS) {
      if (!fallbackUsedRef.current) {
        fallbackUsedRef.current = true;
        void fetchBytesThroughAuthenticatedPath(publication);
        return;
      }
      // The file is readable and its bytes still did not arrive. Another
      // attempt would ask the same question again.
      controllerRef.current?.cancel();
      settledRef.current = true;
      setState((current) => ({
        key,
        phase: "exhausted",
        source: current.key === key ? current.source : sourceRef.current,
        failure: "load_failed",
      }));
      onStateChangeRef.current?.("exhausted", "load_failed");
      reportFailure("load_failed");
      return;
    }
    attemptRankRef.current += 1;
    const nextSource = sourceRef.current + 1;
    sourceRef.current = nextSource;
    setState({ key, phase: "loading", source: nextSource, failure: null });
    ownerSourceRef.current?.(retryUrl(src, nextSource), reportedSource());
    onStateChangeRef.current?.("loading");
  };

  useEffect(() => {
    // The surface that owns this publication: the callback ref may already
    // point at the next file's surface by the time this publication reports or
    // is cleaned up.
    ownerSourceRef.current = onSourceChangeRef.current;
    const publication = publicationRef.current + 1;
    publicationRef.current = publication;
    // A retry of the same file asks for a different URL: the browser may
    // still hold the failed response, and a retry that reuses it is not a
    // retry. A new file starts from the plain URL again.
    const isNewFile = previousKeyRef.current !== key;
    previousKeyRef.current = key;
    if (isNewFile) {
      sourceSequence += 1;
      sourceBaseRef.current = sourceSequence;
      // The attempt rank belongs to the file: the next file starts over, so a
      // later file never carries an earlier file's rank into the registry.
      attemptRankRef.current = 0;
    }
    const source = isNewFile ? 0 : sourceRef.current + 1;
    sourceRef.current = source;
    setState({ key, phase: "loading", source, failure: null });
    // The native request is the first attempt at the bytes.
    attemptsRef.current = 1;
    nativeFailedRef.current = false;
    fileIsThereRef.current = false;
    settledRef.current = false;
    fallbackUsedRef.current = false;
    fallbackPendingRef.current = false;
    byteReadNotFoundRef.current = false;
    failureReportedRef.current = false;
    publicationStartedRef.current = false;
    endedNotFoundRef.current = false;
    setBytesUrl(null);
    onStateChangeRef.current?.("loading");

    const controller = createWorkspaceImagePublicationController({
      probe: async (signal) => {
        try {
          return (await probeFileExists(sessionId, path, { signal })).exists ? "ready" : "not_found";
        } catch (error) {
          // A denied read is an access decision and ends the publication; an
          // expired session is the one failure a fresh session can fix.
          if (isCwdFileAccessDenied(error)) return "forbidden";
          if (isCwdFileAuthorizationFailure(error)) return "unauthorized";
          if (
            error instanceof CwdFileRequestError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
          ) {
            return "unavailable";
          }
          return "transient";
        }
      },
      onPhaseChange: (phase: WorkspaceImagePublicationPhase, failure?: WorkspaceFailureKind) => {
        const renderPhase = phase === "exhausted" || phase === "unauthorized" ? "exhausted" : "loading";
        if (renderPhase === "exhausted" && failure === "not_found" && turnBusyRef.current) {
          // A file the agent writes during its turn reaches the project only
          // when the turn's workspace sync runs. While the turn is open the
          // file is not missing yet: the publication stays unsettled in the
          // loading state, and the turn's end starts a new one. An earlier
          // probe's answer no longer holds: the file is not there now.
          fileIsThereRef.current = false;
          return;
        }
        if (renderPhase === "exhausted") {
          settledRef.current = true;
          endedNotFoundRef.current = failure === "not_found";
          if (failure === "not_found") notFoundTurnRef.current ??= turnGenerationRef.current;
          // The publication is over: a byte read in flight has no reason to
          // continue.
          byteReadAbortRef.current?.abort();
        } else {
          // The publication is running again — a ready hint revived it.
          settledRef.current = false;
        }
        setState((current) => ({
          key,
          phase: renderPhase,
          source: current.key === key ? current.source : source,
          failure: renderPhase === "exhausted" ? (failure ?? null) : null,
        }));
        onStateChangeRef.current?.(renderPhase, failure);
        if (renderPhase === "exhausted" && failure) reportFailure(failure);
      },
      onReady: () => {
        fileIsThereRef.current = true;
        // The authenticated byte read is in flight and owns the outcome, as in
        // `onError`: another attempt would end the publication under it.
        if (fallbackPendingRef.current) return;
        if (!nativeFailedRef.current) {
          // The native request is still on its way; it does not need a new
          // URL, and a second download of the same bytes would be waste.
          return;
        }
        // The probe is authorized and the file is there. The bytes travel a
        // separate request, so this is the next attempt at fetching them.
        requestBytes(publication);
      },
    });
    controllerRef.current = controller;
    ownerSourceRef.current?.(retryUrl(src, source), reportedSource());
    if (!isLazy) {
      // The request goes out now, so the publication starts now: its deadline
      // covers the native request, the probe ladder and the byte read. A
      // byte read that misses the file buys the probe one more budget, once.
      publicationStartedRef.current = true;
      controller.begin();
    }
    return () => {
      controller.cancel();
      byteReadAbortRef.current?.abort();
      publicationRef.current += 1;
      if (bytesUrlRef.current) releasePublicationObjectUrl(bytesUrlRef.current);
      bytesUrlRef.current = null;
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [key, path, sessionId, retryToken, isLazy, revival]);

  useEffect(() => {
    if (!readySignal || readySignal.sessionId !== sessionId || !readySignal.paths.includes(path)) return;
    if (state.key === key && state.phase === "loaded") return;
    // A ready hint is an event, not a phase echo: the same nonce must not wake
    // the publication twice, or every phase change would probe again and the
    // exhausted publication would come back to life in a tight loop.
    if (handledReadyNonceRef.current === readySignal.nonce) return;
    handledReadyNonceRef.current = readySignal.nonce;
    controllerRef.current?.signalReady();
  }, [key, path, readySignal, sessionId, state.key, state.phase]);

  const wasTurnBusyRef = useRef(turnBusy);
  const lastTurnEndSeqRef = useRef(turn.endSeq);
  useEffect(() => {
    // The turn ended: a queued or running turn went idle, or a new lifecycle
    // event ended or paused it. Each such event but the question's own pause
    // is written after the turn's files were handed to the project, and a
    // question turn's settlement writes a second pause after that sync.
    const turnEnded = (wasTurnBusyRef.current && !turnBusy) || turn.endSeq > lastTurnEndSeqRef.current;
    if (!wasTurnBusyRef.current && turnBusy) turnGenerationRef.current += 1;
    wasTurnBusyRef.current = turnBusy;
    lastTurnEndSeqRef.current = Math.max(lastTurnEndSeqRef.current, turn.endSeq);
    if (!turnEnded || !publicationStartedRef.current) return;
    if (settledRef.current) {
      // A not-found ending may predate the sync behind an early question or
      // Stop event, whose settlement follows in the same turn — or, after a
      // quick answer, only at the end of the next one. Look again from scratch
      // through then. A loaded image and every other ending stay as they are.
      const notFoundTurn = notFoundTurnRef.current;
      if (!endedNotFoundRef.current || notFoundTurn === null) return;
      if (turnGenerationRef.current - notFoundTurn > 1) return;
      if (turnEndRestartsRef.current >= IMAGE_PUBLICATION_TURN_END_RESTARTS) return;
      turnEndRestartsRef.current += 1;
      endedNotFoundRef.current = false;
      setRevival((current) => current + 1);
      return;
    }
    // A publication that has not found its file yet — waiting for the turn, or
    // with a probe in flight that may answer from before the sync — looks
    // again, with a fresh budget. One that already found the file is fetching
    // its bytes and owns its outcome.
    if (fileIsThereRef.current) return;
    controllerRef.current?.begin();
  }, [turnBusy, turn.endSeq]);

  const current: PublicationState = state.key === key ? state : { key, phase: "loading", source: 0, failure: null };
  const loaded = current.phase === "loaded";
  const exhausted = current.phase === "exhausted";
  const pending = !loaded && !exhausted;
  const imageSrc = bytesUrl ?? retryUrl(src, current.source);

  return (
    <span
      className={cn("relative block max-w-full", wrapperClassName)}
      data-publication-state={current.phase}
      aria-busy={pending}
    >
      {pending ? (
        <ImageLoadingPlaceholder label={`Loading ${alt || "image"}`} className={placeholderClassName} />
      ) : null}
      <img
        {...imageProps}
        alt={alt}
        src={imageSrc}
        className={loaded ? className : cn(className, "pointer-events-none absolute inset-0 h-full w-full opacity-0")}
        aria-hidden={!loaded || undefined}
        onLoad={() => {
          controllerRef.current?.cancel();
          settledRef.current = true;
          // A loaded image has nothing left to look for.
          endedNotFoundRef.current = false;
          notFoundTurnRef.current = null;
          turnEndRestartsRef.current = 0;
          setState((value) => ({
            key,
            phase: "loaded",
            source: value.key === key ? value.source : sourceRef.current,
            failure: null,
          }));
          onStateChangeRef.current?.("loaded");
        }}
        onError={() => {
          if (settledRef.current) {
            // The publication already ended: a late failure cannot change it.
            return;
          }
          nativeFailedRef.current = true;
          if (!publicationStartedRef.current) {
            // The browser asked for the bytes and they did not arrive: the
            // publication starts now, and its deadline covers the wait.
            publicationStartedRef.current = true;
            controllerRef.current?.begin();
            return;
          }
          if (fallbackPendingRef.current) {
            // The byte read is in flight and owns the outcome.
            return;
          }
          if (!fileIsThereRef.current) {
            // The file may not be there yet: the publication's ladder waits for
            // it, and the deadline ends the wait. The phase does not change.
            return;
          }
          requestBytes(publicationRef.current);
        }}
      />
    </span>
  );
}
