import { blobToDataUrl } from "./blob-to-data-url";

export type AgentPreviewAssetFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PreviewResourceBudget {
  maxOriginalHtmlBytes?: number;
  maxAssetCount?: number;
  maxFetchedBytes?: number;
  maxConcurrentFetches?: number;
  maxSrcDocBytes?: number;
  deadlineMs?: number;
}

export interface InlineAgentPreviewImageAssetsOptions {
  fetchInit?: RequestInit;
  fetcher?: AgentPreviewAssetFetcher;
  assetTimeoutMs?: number;
  maxInlineBytes?: number;
  resourceBudget?: PreviewResourceBudget;
  resolvePrivateAssetUrl?: (reference: string, previewUrl: string) => string | null;
}

export const PREVIEW_ASSET_FETCH_TIMEOUT_MS = 12_000;
/**
 * Per-file cap for anything inlined as a base64 data URL (images, fonts, module
 * dependencies), where a multi-MB blob bloats the frame and repeats per import.
 * Every other text asset (scripts, stylesheets, sprites) is inlined as-is; only
 * the page's `maxFetchedBytes` bounds it.
 */
export const PREVIEW_ASSET_MAX_INLINE_BYTES = 2_000_000;
export const PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS = 30_000;
export const PREVIEW_LAZY_ASSET_MAX_BYTES = 64 * 1024 * 1024;
export const PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES = 6;
export const PREVIEW_RESOURCE_BUDGET: Required<PreviewResourceBudget> = {
  maxOriginalHtmlBytes: 2_000_000,
  maxAssetCount: 64,
  maxFetchedBytes: 12_000_000,
  maxConcurrentFetches: 6,
  maxSrcDocBytes: 14_000_000,
  deadlineMs: 20_000,
};

const SAFE_NAVIGATION_URL = "#";
export const SAFE_EMBED_URL = "about:blank";
const URL_PROTOCOLS = new Set(["http:", "https:"]);
const STUDIO_CREDENTIAL_PARAMETER_ALIASES = new Set([
  "accesstoken",
  "token",
  "capability",
  "bearer",
  "authorization",
  "auth",
  "authtoken",
  "bearertoken",
  "credential",
  "credentials",
]);

export interface AssetInlineConfig {
  fetchInit: RequestInit | undefined;
  fetcher: AgentPreviewAssetFetcher;
  timeoutMs: number;
  maxInlineBytes: number;
  budget: PreviewBudgetState;
  resources: Map<string, Promise<PreviewFetchedResource>>;
  resolvePrivateAssetUrl?: (reference: string, previewUrl: string) => string | null;
  /** The folder a root path (`/x`) means, as the published site serves it; see `findPreviewSiteRoot`. */
  siteRoot?: string;
}

interface PreviewFetchedResource {
  bytes: Uint8Array;
  contentType: string;
}

const previewResourcesByBudget = new WeakMap<PreviewBudgetState, Map<string, Promise<PreviewFetchedResource>>>();

/**
 * Every reason an asset can be unavailable, as a runtime list so consumers can
 * enumerate them. The type is DERIVED from it: adding a reason here is the only
 * way to add one, which keeps classification tests exhaustive by construction
 * instead of by a hand-maintained copy of this list.
 */
export const PREVIEW_ASSET_UNAVAILABLE_REASONS = [
  "access_lost",
  "not_found",
  "timeout",
  "oversized",
  "malformed_or_unsafe",
  "network",
  "unsupported_dependency",
] as const;

export type AgentPreviewAssetUnavailableReason = (typeof PREVIEW_ASSET_UNAVAILABLE_REASONS)[number];

export class AgentPreviewAssetUnavailableError extends Error {
  readonly reason: AgentPreviewAssetUnavailableReason;

  constructor(reason: AgentPreviewAssetUnavailableReason) {
    super("Preview content is unavailable.");
    this.name = "AgentPreviewAssetUnavailableError";
    this.reason = reason;
  }
}

export type AgentPreviewAssetPreparationResult =
  | { status: "ready"; html: string }
  | { status: "unavailable"; error: AgentPreviewAssetUnavailableError };

export class PreviewBudgetState {
  readonly limits: Required<PreviewResourceBudget>;
  readonly controller = new AbortController();
  /**
   * Reference-level degradations recorded where no document is in scope. The
   * CSS and module-graph inliners hold only the budget, so their markers are
   * stamped onto the document once preparation finishes.
   */
  readonly degradations = new Set<string>();
  private readonly deadlineAt: number;
  private activeFetches = 0;
  private queued: Array<{ resolve: () => void; reject: (error: AgentPreviewAssetUnavailableError) => void }> = [];
  private assetCount = 0;
  private fetchedBytes = 0;
  private readonly deadlineTimer: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(overrides?: PreviewResourceBudget) {
    this.limits = { ...PREVIEW_RESOURCE_BUDGET, ...overrides };
    this.deadlineAt = Date.now() + this.limits.deadlineMs;
    this.deadlineTimer = setTimeout(() => this.expire(), Math.max(0, this.limits.deadlineMs));
    if (this.limits.deadlineMs <= 0) this.expire();
  }

  private expire(): void {
    if (!this.controller.signal.aborted) this.controller.abort();
    const error = new AgentPreviewAssetUnavailableError("timeout");
    for (const waiter of this.queued.splice(0)) waiter.reject(error);
  }

  /** Record one reference the preview could not deliver. */
  recordDegradation(reason: string): void {
    this.degradations.add(reason);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.deadlineTimer);
    if (!this.controller.signal.aborted) this.controller.abort();
    const error = new AgentPreviewAssetUnavailableError("network");
    for (const waiter of this.queued.splice(0)) waiter.reject(error);
  }

  checkDeadline(): void {
    if (this.controller.signal.aborted || Date.now() > this.deadlineAt) {
      this.expire();
      throw new AgentPreviewAssetUnavailableError("timeout");
    }
  }

  remainingMs(): number {
    this.checkDeadline();
    return Math.max(0, this.deadlineAt - Date.now());
  }

  claimAsset(): void {
    this.checkDeadline();
    this.assetCount += 1;
    if (this.assetCount > this.limits.maxAssetCount) this.fail("oversized");
  }

  reserveOptionalAsset(): boolean {
    this.checkDeadline();
    if (this.assetCount >= this.limits.maxAssetCount) return false;
    this.assetCount += 1;
    return true;
  }

  consume(bytes: number): void {
    this.checkDeadline();
    this.fetchedBytes += bytes;
    if (this.fetchedBytes > this.limits.maxFetchedBytes) this.fail("oversized");
  }

  checkHtmlBytes(bytes: number): void {
    if (bytes > this.limits.maxOriginalHtmlBytes) this.fail("oversized");
  }

  checkSrcDocBytes(bytes: number): void {
    if (bytes > this.limits.maxSrcDocBytes) this.fail("oversized");
  }

  fail(reason: AgentPreviewAssetUnavailableReason): never {
    this.controller.abort();
    throw new AgentPreviewAssetUnavailableError(reason);
  }

  async withFetchSlot<T>(work: () => Promise<T>): Promise<T> {
    this.checkDeadline();
    if (this.activeFetches >= this.limits.maxConcurrentFetches) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new AgentPreviewAssetUnavailableError("timeout"));
        this.controller.signal.addEventListener("abort", abort, { once: true });
        this.queued.push({
          resolve: () => {
            this.controller.signal.removeEventListener("abort", abort);
            resolve();
          },
          reject,
        });
      });
      this.checkDeadline();
    }
    this.activeFetches += 1;
    try {
      return await work();
    } finally {
      this.activeFetches -= 1;
      this.queued.shift()?.resolve();
    }
  }
}

export function buildAssetInlineConfig(
  options: InlineAgentPreviewImageAssetsOptions,
  budget = new PreviewBudgetState(options.resourceBudget),
): AssetInlineConfig {
  const resources = previewResourcesByBudget.get(budget) ?? new Map<string, Promise<PreviewFetchedResource>>();
  previewResourcesByBudget.set(budget, resources);
  return {
    fetchInit: options.fetchInit,
    // Keep the platform fetch receiver intact. Storing native `window.fetch`
    // directly on cfg makes `cfg.fetcher(...)` call it with cfg as `this`,
    // which Chromium rejects with `TypeError: Illegal invocation`.
    fetcher: options.fetcher ?? ((input, init) => globalThis.fetch(input, init)),
    timeoutMs: options.assetTimeoutMs ?? PREVIEW_ASSET_FETCH_TIMEOUT_MS,
    maxInlineBytes: options.maxInlineBytes ?? PREVIEW_ASSET_MAX_INLINE_BYTES,
    budget,
    resources,
    ...(options.resolvePrivateAssetUrl ? { resolvePrivateAssetUrl: options.resolvePrivateAssetUrl } : {}),
  };
}

export function previewUnavailableMessage(reason: AgentPreviewAssetUnavailableReason): string {
  switch (reason) {
    case "access_lost":
      return "Access to this preview was lost. Sign in again and retry.";
    case "not_found":
      return "This preview is no longer available. Refresh and choose the file again.";
    case "timeout":
      return "Preview loading timed out. Retry when the connection is stable.";
    case "oversized":
      return "This preview is too large to load safely. Open a smaller file or retry.";
    case "network":
      return "The preview could not be reached. Check your connection and retry.";
    case "unsupported_dependency":
    case "malformed_or_unsafe":
      return "This preview contains unsupported or unsafe content. Retry after it is updated.";
    default:
      return "Preview content could not be prepared safely. Retry the preview.";
  }
}

export function buildViewerPreviewFetchInit(token: string | null, signal: AbortSignal): RequestInit {
  return {
    cache: "no-store",
    credentials: "include",
    signal,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  };
}

export function resolvePreviewAssetUrl(
  reference: string | null,
  previewUrl: string,
  cfg?: AssetInlineConfig,
): string | null {
  if (reference && cfg?.resolvePrivateAssetUrl) {
    const adapted = cfg.resolvePrivateAssetUrl(reference, previewUrl);
    if (adapted) return stripUrlCredentials(adapted, previewUrl);
  }
  const candidate = parseSafeUrl(siteRootedReference(reference, cfg?.siteRoot) ?? reference, previewUrl);
  if (!candidate) return null;
  const preview = parseSafeUrl(previewUrl, previewUrl);
  if (!preview || candidate.origin !== preview.origin) return null;
  if (!hasSafePreviewPath(candidate.pathname) || !hasSafePreviewPath(preview.pathname)) return null;
  const filesRoot = agentSessionFilesRoot(preview.pathname);
  const artifactsRoot = legacyArtifactRoot(preview.pathname);
  if (
    (!filesRoot || !candidate.pathname.startsWith(filesRoot)) &&
    (!artifactsRoot || !candidate.pathname.startsWith(artifactsRoot))
  )
    return null;
  stripStudioCredentialParams(candidate);
  return candidate.toString();
}

/**
 * A root path in a page (`/assets/app.css`) means the site's root, not Studio's.
 * The preview has no site, so it finds that root the way the published site
 * defines it: the nearest folder at or above the page that holds the file the
 * page's first root-path stylesheet or image (`src` or `srcset`) names, never above the chat's
 * files. Each folder is an existence check, not an asset, so it costs the page
 * none of its asset budget.
 */
export async function findPreviewSiteRoot(
  doc: Document,
  previewUrl: string,
  cfg: AssetInlineConfig,
): Promise<string | null> {
  const preview = parseSafeUrl(previewUrl, previewUrl);
  if (!preview || !hasSafePreviewPath(preview.pathname)) return null;
  const filesRoot = agentSessionFilesRoot(preview.pathname) ?? legacyArtifactRoot(preview.pathname);
  const reference = firstSiteRootReference(doc);
  if (!filesRoot || !reference) return null;
  let folder = preview.pathname.slice(0, preview.pathname.lastIndexOf("/") + 1);
  while (folder.startsWith(filesRoot)) {
    const siteRoot = `${preview.origin}${folder}`;
    const url = resolvePreviewAssetUrl(reference, previewUrl, { ...cfg, siteRoot });
    if (url) {
      try {
        await probePreviewResource(url, cfg);
        return siteRoot;
      } catch (error) {
        if (!(error instanceof AgentPreviewAssetUnavailableError && error.reason === "not_found")) return null;
      }
    }
    if (folder === filesRoot) return null;
    folder = folder.slice(0, folder.lastIndexOf("/", folder.length - 2) + 1);
  }
  return null;
}

/**
 * Styles and images only — an image's `src` or any `srcset` candidate, so a
 * responsive-only `<picture>` counts too. A root-path script stays unloaded, so
 * it never decides the root.
 */
function firstSiteRootReference(doc: Document): string | null {
  const elements = doc.querySelectorAll('link[rel~="stylesheet"][href], img[src], img[srcset], source[srcset]');
  for (const element of Array.from(elements)) {
    const values = [
      element.getAttribute("href") ?? element.getAttribute("src"),
      ...parseSrcSet(element.getAttribute("srcset")).map(({ reference }) => reference),
    ];
    for (const value of values) if (value && isSiteRootReference(value.trim())) return value.trim();
  }
  return null;
}

/** `/x`, but not a network path (`//host/x`) and not Studio's own API, which a page may call. */
function isSiteRootReference(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/api/");
}

function siteRootedReference(reference: string | null, siteRoot: string | undefined): string | null {
  const value = reference?.trim() ?? "";
  return siteRoot && isSiteRootReference(value) ? `${siteRoot}${value.slice(1)}` : null;
}

export function sanitizePreviewRequestUrl(value: string, baseUrl: string): string {
  const url = parseSafeUrl(value, baseUrl);
  if (!url || !hasSafePreviewPath(url.pathname)) throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
  if (isStudioApiRoute(url)) stripStudioCredentialParams(url);
  return url.toString();
}

/**
 * Map a URL the page fetched at runtime (`fetch("./assets/statue.glb")`) back
 * onto the page's own files. The srcDoc frame has no base of its own, so the
 * browser resolved the reference against the host page (`…/share/agent/<id>/`
 * or `…/tasks/`); strip that folder and re-resolve the remainder against the
 * document's files URL under the same confinement as any other preview asset.
 */
export function resolvePreviewRuntimeFetchUrl(
  requested: string,
  hostPageUrl: string,
  documentUrl: string,
): string | null {
  const host = parseSafeUrl(hostPageUrl, hostPageUrl);
  const target = parseSafeUrl(requested, hostPageUrl);
  if (!host || !target || target.origin !== host.origin) return null;
  const hostFolder = host.pathname.slice(0, host.pathname.lastIndexOf("/") + 1);
  if (!target.pathname.startsWith(hostFolder)) return null;
  const relative = target.pathname.slice(hostFolder.length);
  if (!relative) return null;
  return resolvePreviewAssetUrl(`${relative}${target.search}`, documentUrl);
}

function stripUrlCredentials(value: string, previewUrl: string): string | null {
  const url = parseSafeUrl(value, previewUrl);
  if (!url) return null;
  stripStudioCredentialParams(url);
  return url.toString();
}

export function workspaceFontSheetUrl(previewUrl: string): string | null {
  const preview = parseSafeUrl(previewUrl, previewUrl);
  if (!preview) return null;
  const filesRoot = agentSessionFilesRoot(preview.pathname);
  if (!filesRoot) return null;
  return `${preview.origin}${filesRoot}fonts.css`;
}

function parseSafeUrl(reference: string | null, baseUrl: string): URL | null {
  if (!reference) return null;
  const value = reference.trim();
  if (!value || hasAsciiControl(value)) return null;
  try {
    let resolvedBase: URL;
    try {
      resolvedBase = new URL(baseUrl);
    } catch {
      const browserOrigin = typeof window !== "undefined" ? window.location?.origin : undefined;
      resolvedBase = new URL(
        baseUrl,
        browserOrigin && browserOrigin !== "null" ? browserOrigin : "http://studio.invalid",
      );
    }
    const url = new URL(value, resolvedBase);
    if (!URL_PROTOCOLS.has(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function sanitizeUrlValue(value: string, fallback: string, previewUrl: string, navigation: boolean): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("#") && navigation) return trimmed;
  if (trimmed.startsWith("data:") && !navigation) return trimmed;
  const candidate = parseSafeUrl(trimmed, previewUrl);
  if (!candidate) return fallback;
  if (isStudioApiRoute(candidate)) {
    stripStudioCredentialParams(candidate);
    return fallback;
  }
  if (resolvePreviewAssetUrl(trimmed, previewUrl) || isSameOriginApiUrl(candidate, previewUrl)) return fallback;
  return candidate.toString();
}

function isSameOriginApiUrl(candidate: URL, previewUrl: string): boolean {
  const preview = parseSafeUrl(previewUrl, previewUrl);
  return Boolean(preview && candidate.origin === preview.origin && candidate.pathname.startsWith("/api/"));
}

function isStudioApiRoute(url: URL): boolean {
  return /\/api\/(?:agent-sessions|artifacts|files|projects)(?:\/|$)/i.test(url.pathname);
}

export function isRequiredPrivateReference(reference: string | null, previewUrl: string): boolean {
  if (!reference) return false;
  const value = reference.trim();
  if (!value || value.startsWith("#") || /^(?:data|blob):/i.test(value) || value.startsWith("//")) return false;
  const candidate = parseSafeUrl(value, previewUrl);
  const preview = parseSafeUrl(previewUrl, previewUrl);
  return Boolean(candidate && preview && candidate.origin === preview.origin && candidate.pathname.startsWith("/api/"));
}

export function sanitizeNetworkUrlAttributes(doc: Document, previewUrl: string): void {
  const matrix: Array<{ selector: string; attribute: string; fallback: string; navigation?: boolean }> = [
    { selector: "a[href], area[href]", attribute: "href", fallback: SAFE_NAVIGATION_URL, navigation: true },
    { selector: "form[action], button[formaction], input[formaction]", attribute: "action", fallback: SAFE_EMBED_URL },
    { selector: "button[formaction], input[formaction]", attribute: "formaction", fallback: SAFE_EMBED_URL },
    {
      selector: "iframe[src], object[data], embed[src], link[href], script[src]",
      attribute: "src",
      fallback: SAFE_EMBED_URL,
    },
    { selector: "iframe[src], script[src], embed[src]", attribute: "src", fallback: SAFE_EMBED_URL },
    { selector: "object[data]", attribute: "data", fallback: SAFE_EMBED_URL },
    { selector: "link[href]", attribute: "href", fallback: SAFE_EMBED_URL },
    {
      selector: "img[src], source[src], video[src], audio[src], track[src], input[type='image'][src]",
      attribute: "src",
      fallback: SAFE_EMBED_URL,
    },
    { selector: "video[poster]", attribute: "poster", fallback: SAFE_EMBED_URL },
    { selector: "svg image[href]", attribute: "href", fallback: SAFE_EMBED_URL },
    { selector: "svg use[href]", attribute: "href", fallback: SAFE_EMBED_URL, navigation: true },
  ];
  for (const row of matrix)
    for (const element of Array.from(doc.querySelectorAll<HTMLElement>(row.selector))) {
      const attribute = element.hasAttribute(row.attribute)
        ? row.attribute
        : row.attribute === "action" && element.hasAttribute("formaction")
          ? "formaction"
          : row.attribute;
      const value = element.getAttribute(attribute);
      if (value !== null)
        element.setAttribute(attribute, sanitizeUrlValue(value, row.fallback, previewUrl, Boolean(row.navigation)));
    }
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("svg image, svg feImage, svg use"))) {
    const value = element.getAttribute("xlink:href");
    if (value !== null)
      element.setAttribute(
        "xlink:href",
        sanitizeUrlValue(value, SAFE_EMBED_URL, previewUrl, element.tagName.toLowerCase() === "use"),
      );
  }
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("*")))
    for (const attribute of Array.from(element.attributes))
      if (/^on/i.test(attribute.name)) element.removeAttribute(attribute.name);
  for (const meta of Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[http-equiv="refresh"]'))) meta.remove();
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("iframe[srcdoc]")))
    element.removeAttribute("srcdoc");
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("img[srcset], source[srcset]")))
    element.setAttribute("srcset", sanitizeSrcSet(element.getAttribute("srcset"), previewUrl));
}

function sanitizeSrcSet(value: string | null, previewUrl: string): string {
  return parseSrcSet(value)
    .map(({ reference, descriptor }) => {
      const next = sanitizeUrlValue(reference, SAFE_EMBED_URL, previewUrl, false);
      return descriptor ? `${next} ${descriptor}` : next;
    })
    .join(", ");
}

export function serializeAndRevalidate(doc: Document, previewUrl: string, cfg: AssetInlineConfig): string {
  // The network deadline may expire while optional visual assets are being
  // removed. The credential-safety pass must still finish so the remaining
  // document can render without retaining private resource references.
  const serialized = `<!doctype html>${doc.documentElement.outerHTML}`;
  assertNoParentCredentialInPreparedHtml(serialized, cfg.fetchInit);
  cfg.budget.checkSrcDocBytes(new TextEncoder().encode(serialized).byteLength);
  const reparsed = new DOMParser().parseFromString(serialized, "text/html");
  sanitizeNetworkUrlAttributes(reparsed, previewUrl);
  const finalHtml = `<!doctype html>${reparsed.documentElement.outerHTML}`;
  assertNoParentCredentialInPreparedHtml(finalHtml, cfg.fetchInit);
  assertNoSameSessionReferences(reparsed, previewUrl);
  cfg.budget.checkSrcDocBytes(new TextEncoder().encode(finalHtml).byteLength);
  return finalHtml;
}

export function finalizePreparedHtml(html: string, previewUrl: string, cfg: AssetInlineConfig): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return serializeAndRevalidate(doc, previewUrl, cfg);
}

function assertNoSameSessionReferences(doc: Document, previewUrl: string): void {
  for (const element of Array.from(
    doc.querySelectorAll<HTMLElement>(
      "img[src], source[src], video[src], audio[src], track[src], input[type='image'][src], video[poster], svg image, svg feImage, svg use",
    ),
  )) {
    for (const attribute of loaderAttributesFor(element)) {
      const reference = element.getAttribute(attribute);
      if (element.tagName.toLowerCase() === "use" && reference?.trim().startsWith("#")) continue;
      if (resolvePreviewAssetUrl(reference, previewUrl))
        throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
    }
  }
}

export function assertNoParentCredentialInPreparedHtml(html: string, fetchInit: RequestInit | undefined): void {
  const headers = new Headers(fetchInit?.headers);
  const authorization = headers.get("Authorization");
  const credentials = [authorization, authorization?.replace(/^Bearer\s+/i, ""), headers.get("Cookie")].filter(
    (value): value is string => Boolean(value),
  );
  if (credentials.some((credential) => html.includes(credential)))
    throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
}

async function fetchPreviewAssetWithTimeout<T>(
  url: string,
  cfg: AssetInlineConfig,
  read: (response: Response) => Promise<T>,
  preclaimed = false,
): Promise<T> {
  const requestUrl = sanitizePreviewRequestUrl(url, url);
  if (!preclaimed) cfg.budget.claimAsset();
  return cfg.budget.withFetchSlot(async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), Math.min(cfg.timeoutMs, cfg.budget.remainingMs()));
    const signals = [cfg.fetchInit?.signal, cfg.budget.controller.signal];
    const abort = () => controller.abort();
    signals.forEach((signal) => {
      signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      const response = await cfg.fetcher(requestUrl, { ...cfg.fetchInit, signal: controller.signal });
      cfg.budget.checkDeadline();
      if (!response.ok) throw responseFailure(response);
      return await read(response);
    } catch (error) {
      if (error instanceof AgentPreviewAssetUnavailableError) throw error;
      if (controller.signal.aborted) throw new AgentPreviewAssetUnavailableError("timeout");
      throw new AgentPreviewAssetUnavailableError("network");
    } finally {
      clearTimeout(timeoutId);
      signals.forEach((signal) => {
        signal?.removeEventListener("abort", abort);
      });
    }
  });
}

function responseFailure(response: Response): AgentPreviewAssetUnavailableError {
  if (response.status === 401 || response.status === 403) return new AgentPreviewAssetUnavailableError("access_lost");
  if (response.status === 404) return new AgentPreviewAssetUnavailableError("not_found");
  if (response.status === 413) return new AgentPreviewAssetUnavailableError("oversized");
  return new AgentPreviewAssetUnavailableError("network");
}

async function readBoundedBytes(response: Response, cfg: AssetInlineConfig, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) cfg.budget.fail("oversized");
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      cfg.budget.checkDeadline();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) cfg.budget.fail("oversized");
      cfg.budget.consume(value.byteLength);
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export async function fetchRequiredPreviewAssetDataUrl(
  url: string,
  cfg: AssetInlineConfig,
  preclaimed = false,
): Promise<string> {
  const resource = await fetchPreviewResource(url, cfg, cfg.maxInlineBytes, preclaimed);
  // The cache is shared with text reads, which allow more: a file first read as
  // text (an SVG sprite) must still not become an oversized data URL.
  if (resource.bytes.byteLength > cfg.maxInlineBytes) throw new AgentPreviewAssetUnavailableError("oversized");
  return blobToDataUrl(new Blob([Uint8Array.from(resource.bytes)], { type: resource.contentType }));
}

export async function fetchOptionalPreviewAssetDataUrl(url: string, cfg: AssetInlineConfig): Promise<string | null> {
  const key = sanitizePreviewRequestUrl(url, url);
  if (cfg.resources.has(key)) return fetchRequiredPreviewAssetDataUrl(key, cfg);
  if (!cfg.budget.reserveOptionalAsset()) return null;
  return fetchRequiredPreviewAssetDataUrl(key, cfg, true);
}

/**
 * `asset` text is inlined as-is, so only the page budget bounds it. `data-url`
 * text (a module dependency) is base64-encoded into its importer and keeps the
 * data-URL cap. The bound is rechecked after the shared cache, which may hold
 * bytes read under a larger limit.
 */
export async function fetchPreviewAssetText(
  url: string,
  cfg: AssetInlineConfig,
  kind: "html" | "asset" | "data-url",
): Promise<string> {
  const limit =
    kind === "html"
      ? cfg.budget.limits.maxOriginalHtmlBytes
      : kind === "asset"
        ? cfg.budget.limits.maxFetchedBytes
        : cfg.maxInlineBytes;
  const resource = await fetchPreviewResource(url, cfg, limit);
  if (resource.bytes.byteLength > limit) cfg.budget.fail("oversized");
  return new TextDecoder().decode(resource.bytes);
}

/**
 * Second attempt for an asset whose first fetch failed transiently.
 *
 * Only this caller may replace a failed cache entry. Every other reader keeps
 * the cached rejection, so a later reference to the same URL (an `<img>` the
 * srcset pass meets again) costs nothing instead of reserving another shared
 * `assetCount` slot. The retry reuses the slot the first attempt claimed:
 * a fresh claim at the cap would fail the SHARED budget and abort every asset
 * still in flight. Concurrent retries of one URL coalesce onto one request.
 */
export async function retryPreviewAssetText(url: string, cfg: AssetInlineConfig): Promise<string> {
  const key = sanitizePreviewRequestUrl(url, url);
  const cached = cfg.resources.get(key);
  if (cached && transientlyFailedResources.has(cached)) cfg.resources.delete(key);
  // The retry itself is never replaceable: if it also fails transiently, later
  // references keep its rejection, so a flaky sheet costs one retry per URL.
  const resource = await fetchPreviewResource(key, cfg, cfg.budget.limits.maxFetchedBytes, true, false);
  return new TextDecoder().decode(resource.bytes);
}

/** Cached fetches that settled with a transient failure — the only ones a retry may replace. */
const transientlyFailedResources = new WeakSet<Promise<PreviewFetchedResource>>();

async function fetchPreviewResource(
  url: string,
  cfg: AssetInlineConfig,
  maxBytes: number,
  preclaimed = false,
  replaceable = true,
): Promise<PreviewFetchedResource> {
  const key = sanitizePreviewRequestUrl(url, url);
  const existing = cfg.resources.get(key);
  if (existing) return existing;
  const pending = fetchPreviewAssetWithTimeout(
    key,
    cfg,
    async (response) => ({
      bytes: await readBoundedBytes(response, cfg, maxBytes),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
    }),
    preclaimed,
  );
  // Cache the in-flight promise so concurrent callers share one request. A
  // rejection stays cached too: repeat references to a failed URL must not
  // refetch it or claim another asset slot. `retryPreviewAssetText` is the one
  // deliberate exception, and it may replace only a transient failure.
  cfg.resources.set(key, pending);
  void pending.catch((error: unknown) => {
    if (replaceable && isTransientAssetFailure(error)) transientlyFailedResources.add(pending);
  });
  return pending;
}

/**
 * Ask whether a file exists without reading it. The probe claims no asset and
 * reads no bytes, so a missing or oversized file can never fail the page's
 * shared budget; the inliner that later needs the file fetches it as usual.
 */
export async function probePreviewResource(url: string, cfg: AssetInlineConfig): Promise<void> {
  await fetchPreviewAssetWithTimeout(url, cfg, async (response) => response.body?.cancel(), true);
}

function agentSessionFilesRoot(pathname: string): string | null {
  return pathname.match(/^\/api\/agent\/sessions\/[^/]+\/files\//)?.[0] ?? null;
}

function legacyArtifactRoot(pathname: string): string | null {
  return pathname.match(/^\/api\/artifacts\/[^/]+\/[^/]+\//)?.[0] ?? null;
}

function stripStudioCredentialParams(url: URL): void {
  for (const key of [...url.searchParams.keys()]) if (isStudioCredentialParameter(key)) url.searchParams.delete(key);
}

export function isStudioCredentialParameter(key: string): boolean {
  const normalized = key
    .normalize("NFKC")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
  return STUDIO_CREDENTIAL_PARAMETER_ALIASES.has(normalized);
}

function hasSafePreviewPath(pathname: string): boolean {
  let current = pathname;
  for (let pass = 0; pass < 2; pass += 1) {
    if (/%(?:2f|5c)/i.test(current)) return false;
    try {
      current = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (hasPathControl(current) || current.includes("\\")) return false;
    if (current.split("/").some((segment) => segment === "." || segment === "..")) return false;
  }
  return true;
}

function hasPathControl(value: string): boolean {
  return Array.from(value).some((char) => {
    const codePoint = char.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function hasAsciiControl(value: string): boolean {
  return Array.from(value).some((char) => {
    const codePoint = char.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

export function escapeScriptRawText(value: string): string {
  return value.replaceAll(/<\/script/gi, "\\x3C/script");
}

export function escapeStyleRawText(value: string): string {
  return value.replaceAll(/<\/style/gi, "\\3C /style");
}

export function asPreviewError(error: unknown): AgentPreviewAssetUnavailableError {
  return error instanceof AgentPreviewAssetUnavailableError
    ? error
    : new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
}

/**
 * Reasons a second attempt could plausibly answer differently: a slow or failing
 * transport, including a 5xx that maps to `network`. Everything else returns the
 * same answer however often it is asked.
 */
const TRANSIENT_ASSET_FAILURE_REASONS = new Set<AgentPreviewAssetUnavailableReason>(["timeout", "network"]);

export function isTransientAssetFailure(error: unknown): boolean {
  return error instanceof AgentPreviewAssetUnavailableError && TRANSIENT_ASSET_FAILURE_REASONS.has(error.reason);
}

export function isOptionalAssetUnavailable(error: unknown): boolean {
  return (
    error instanceof AgentPreviewAssetUnavailableError &&
    ["access_lost", "not_found", "timeout", "oversized", "network"].includes(error.reason)
  );
}

export function markDegradedPreview(doc: Document, reason: string): void {
  const root = doc.documentElement;
  if (!root) return;
  root.setAttribute("data-somic-preview-degraded", "true");
  const current = root.getAttribute("data-somic-preview-diagnostics")?.split(",").filter(Boolean) ?? [];
  if (!current.includes(reason)) current.push(reason);
  root.setAttribute("data-somic-preview-diagnostics", current.join(","));
}

/**
 * Take one element out of the prepared document.
 *
 * A generated page can be a bare fragment, and a fragment parses its first
 * element as the document element itself. Removing that element would leave
 * `serializeAndRevalidate` without a root, so it is stripped in place instead —
 * inert either way, and the document still serializes.
 */
export function dropPreviewElement(doc: Document, element: Element): void {
  if (element !== doc.documentElement && element.parentNode) {
    element.remove();
    return;
  }
  for (const attribute of Array.from(element.attributes)) element.removeAttribute(attribute.name);
  element.textContent = "";
}

/** Stamp every degradation that was recorded without a document in scope. */
export function applyBudgetDegradations(doc: Document, budget: PreviewBudgetState): void {
  for (const reason of budget.degradations) markDegradedPreview(doc, reason);
}

export function loaderAttributesFor(element: Element): string[] {
  const tag = element.tagName.toLowerCase();
  if (tag === "video") return ["src", "poster"];
  if (tag === "image" || tag === "feimage" || tag === "use")
    return element.hasAttribute("href") ? ["href"] : ["xlink:href"];
  return ["src"];
}

export function parseSrcSet(value: string | null): Array<{ reference: string; descriptor: string }> {
  if (!value) return [];
  const candidates: Array<{ reference: string; descriptor: string }> = [];
  let index = 0;
  while (index < value.length) {
    while (index < value.length && /[\s,]/.test(value[index] ?? "")) index += 1;
    const start = index;
    while (index < value.length && !/\s/.test(value[index] ?? "")) index += 1;
    let reference = value.slice(start, index);
    let descriptorlessSeparator = false;
    while (reference.endsWith(",")) {
      reference = reference.slice(0, -1);
      descriptorlessSeparator = true;
    }
    while (index < value.length && /\s/.test(value[index] ?? "")) index += 1;
    const descriptorStart = index;
    if (!descriptorlessSeparator) while (index < value.length && value[index] !== ",") index += 1;
    const descriptor = descriptorlessSeparator ? "" : value.slice(descriptorStart, index).trim();
    if (reference) candidates.push({ reference, descriptor });
    if (value[index] === ",") index += 1;
  }
  return candidates;
}
